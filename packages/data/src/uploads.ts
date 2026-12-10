/**
 * User uploads for image and video items. Files go to `<store media>/uploads/` (gitignored, served by
 * /media/store/...). The type comes from the file's magic bytes, never from the client's name or mime,
 * and the server picks the file name. Nothing here touches the read-only data home.
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { UPLOAD_MAX_BYTES, UPLOAD_PATH_PATTERN, StashItemSchema, GenJobSchema, AGENT_TOOL_NAMES, ChatEventSchema, AgentContextSchema, type StashItem } from "@stash/schema";
import { runInTransaction, type Store, type IdentityStore } from "./store";
import { workspaceMediaPath, uploadsHome } from "./config";

export type UploadExt = "jpg" | "png" | "webp" | "gif" | "avif" | "mp4" | "webm" | "mov";

const ascii = (b: Uint8Array, start: number, end: number) => String.fromCharCode(...b.subarray(start, end));

/** ISO-BMFF brands we serve as video/mp4. Anything else (heic, mif1, M4A, jp2, 3gp, ...) is refused. */
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "M4VP", "dash", "mmp4"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
/** Major brands that are never a video or avif, even when a compatible brand says isom. */
const NOT_VIDEO_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "jp2 ", "jpx ", "M4A ", "M4B ", "M4P ", "F4A ", "F4B ", "crx "]);

const u32 = (b: Uint8Array, at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;

/** Top-level ISO-BMFF boxes must tile the file exactly (a cut-off file ends inside a box). Returns the box types. */
function isoBoxes(b: Uint8Array): string[] | null {
  const types: string[] = [];
  let at = 0;
  while (at < b.length) {
    if (b.length - at < 8) return null;
    let size = u32(b, at);
    const type = ascii(b, at + 4, at + 8);
    if (size === 1) {
      if (b.length - at < 16) return null;
      size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12);
      if (size < 16) return null;
    } else if (size === 0) {
      size = b.length - at; // last box runs to the end
    } else if (size < 8) {
      return null;
    }
    if (at + size > b.length) return null;
    types.push(type);
    at += size;
  }
  return types;
}

/** EBML DocType (element 0x4282) from the header: "webm" or "matroska". */
function ebmlDocType(b: Uint8Array): string | null {
  for (let i = 4; i < Math.min(b.length - 3, 64); i++) {
    if (b[i] !== 0x42 || b[i + 1] !== 0x82) continue;
    const v = b[i + 2]!;
    if (!(v & 0x80)) return null;
    const len = v & 0x7f;
    return i + 3 + len <= b.length ? ascii(b, i + 3, i + 3 + len) : null;
  }
  return null;
}

const endsWith = (b: Uint8Array, tail: number[]) => tail.every((x, i) => b[b.length - tail.length + i] === x);
const trimZeros = (b: Uint8Array) => {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return b.subarray(0, end);
};

/**
 * Detect an allowed image or video type from the bytes. Null = not allowed (svg, html, pdf, heic, mkv, ...) or cut
 * off. Truncation checks: png ends with IEND, webp's RIFF size matches, gif ends with its trailer, jpeg has an end
 * marker near the end (lenient: cameras append data after it), mp4/mov/avif boxes tile the file and video has moov.
 * WebM is not checked for truncation (EBML streams have no fixed end).
 */
export function sniffUpload(b: Uint8Array): { ext: UploadExt; kind: "image" | "video"; mime: string } | null {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && ascii(b, 1, 4) === "PNG") {
    return endsWith(b, [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]) ? { ext: "png", kind: "image", mime: "image/png" } : null;
  }
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    const tail = trimZeros(b);
    const from = Math.max(2, tail.length - 64 * 1024);
    for (let i = tail.length - 2; i >= from; i--) if (tail[i] === 0xff && tail[i + 1] === 0xd9) return { ext: "jpg", kind: "image", mime: "image/jpeg" };
    return null;
  }
  if (ascii(b, 0, 4) === "GIF8") return trimZeros(b).at(-1) === 0x3b ? { ext: "gif", kind: "image", mime: "image/gif" } : null;
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") {
    const riff = b[4]! + (b[5]! << 8) + (b[6]! << 16) + b[7]! * 2 ** 24;
    return riff + 8 === b.length || riff + 9 === b.length ? { ext: "webp", kind: "image", mime: "image/webp" } : null;
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return ebmlDocType(b) === "webm" ? { ext: "webm", kind: "video", mime: "video/webm" } : null;
  }
  if (ascii(b, 4, 8) === "ftyp") {
    const ftypSize = u32(b, 0);
    if (ftypSize < 16 || ftypSize > b.length || (ftypSize - 16) % 4 !== 0) return null;
    const major = ascii(b, 8, 12);
    const brands = [major];
    for (let at = 16; at + 4 <= ftypSize; at += 4) brands.push(ascii(b, at, at + 4));
    const boxes = isoBoxes(b);
    if (!boxes) return null;
    if (AVIF_BRANDS.has(major)) return { ext: "avif", kind: "image", mime: "image/avif" };
    if (NOT_VIDEO_BRANDS.has(major) || !boxes.includes("moov")) return null;
    if (major === "qt  ") return { ext: "mov", kind: "video", mime: "video/quicktime" };
    if (brands.some((x) => MP4_BRANDS.has(x))) return { ext: "mp4", kind: "video", mime: "video/mp4" };
    return null;
  }
  return null;
}

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 | 415,
  ) {
    super(message);
  }
}

/** Write one upload. Returns the store-relative path ("uploads/u_<hex>.<ext>"). */
export function saveUpload(bytes: Uint8Array, store: Store): { path: string; kind: "image" | "video"; mime: string; bytes: number } {
  if (bytes.length === 0) throw new UploadError("empty file", 400);
  if (bytes.length > UPLOAD_MAX_BYTES) throw new UploadError("file too large", 413);
  const type = sniffUpload(bytes);
  if (!type) throw new UploadError("only jpg, png, webp, gif, avif, mp4, webm and mov files", 415);
  const name = `u_${crypto.randomUUID().replaceAll("-", "")}.${type.ext}`;
  const path = `uploads/${name}`;
  let abs:string|undefined;
  // Check membership before disk, then register the staged file. Any insert/commit failure removes it.
  let written = false;
  try {
    return store.transaction(() => {
      abs=workspaceMediaPath(store.scope,path);
      mkdirSync(dirname(abs), {recursive:true,mode:0o700});
      const fd=openSync(abs,"wx",0o600);
      written=true;
      try {writeFileSync(fd,bytes);} finally {closeSync(fd);}
      store.prepare("INSERT INTO uploads (workspace_id,id,path,uploader_id,kind,bytes,created_at,status) VALUES (:workspace,?,? ,:actor,?,?,?,'ready')")
        .run(name,path,type.kind,bytes.length,new Date().toISOString());
      return {path,kind:type.kind,mime:type.mime,bytes:bytes.length};
    });
  } catch (error) {
    if (written && abs) rmSync(abs,{force:true});
    throw error;
  }
}

export function registeredUpload(store: Store,path:string): boolean {
  return UPLOAD_PATH_PATTERN.test(path) &&
    !!store.prepare("SELECT 1 FROM uploads WHERE workspace_id=:workspace AND path=? AND status='ready'").get(path);
}
export function uploadExists(path: string,store:Store): boolean {
  if (!registeredUpload(store,path)) return false;
  try { return lstatSync(workspaceMediaPath(store.scope,path)).isFile(); } catch { return false; }
}

/** Every uploads/ path an item points at (payload, cover, assets), found by walking its JSON. */
export function uploadPathsOf(item: StashItem): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (o.root === "store" && typeof o.path === "string" && UPLOAD_PATH_PATTERN.test(o.path)) out.add(o.path);
    for (const x of Object.values(o)) walk(x);
  };
  walk(item);
  return [...out];
}

/** A tool_call or tool_result whose name is not a tool of this release (readStoredEvents reads it as tool_other). */
function unknownToolEvent(e:unknown):boolean {
  const o=typeof e==="object" && e!==null ? e as Record<string,unknown> : null;
  return !!o && (o.type==="tool_call" || o.type==="tool_result") && typeof o.name==="string" && !(AGENT_TOOL_NAMES as readonly string[]).includes(o.name);
}

/** Read every reference-bearing JSON column; a failed parse prevents all deletion in that workspace. */
function references(query:(sql:string)=>Record<string,unknown>[]):Set<string> {
  const used = new Set<string>();
  const walk = (v:unknown):void => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if(typeof v==="string") {
      const path=/^(?:\/w\/[A-Za-z0-9_-]+)?\/media\/store\/(uploads\/[^?#]+)$/.exec(v)?.[1];
      if(path && UPLOAD_PATH_PATTERN.test(path)) used.add(path);
      return;
    }
    if (!v || typeof v !== "object") return;
    const o=v as Record<string,unknown>;
    if(o.root==="store") {
      if(typeof o.path!=="string") throw new Error("invalid media reference");
      if(UPLOAD_PATH_PATTERN.test(o.path)) used.add(o.path);
    }
    Object.values(o).forEach(walk);
  };
  for(const row of query("SELECT json FROM items")) walk(StashItemSchema.parse(JSON.parse(String(row.json))));
  for(const table of ["makes","make_versions"]) {
    for(const row of query("SELECT json FROM "+table)) {
      const value=JSON.parse(String(row.json));
      if(!value || typeof value!=="object" || Array.isArray(value)) throw new Error("invalid make reference row");
      walk(value);
    }
  }
  for(const row of query("SELECT json FROM generation_jobs")) walk(GenJobSchema.parse(JSON.parse(String(row.json))));
  // An event of a tool this release does not know (S4a-1 review W1, B3) has no shape to walk: every registered upload
  // whose id, file stem or path occurs anywhere in its JSON text is kept. A false keep is fine; a false delete is not.
  const uploads=query("SELECT id,path FROM uploads").map(r=>{
    const path=String(r.path);
    return {path,marks:[String(r.id),path,path.replace(/^.*\//,"").replace(/\.[^.]*$/,"")]};
  });
  for(const row of query("SELECT events,context FROM agent_messages")) {
    const events=JSON.parse(String(row.events));
    if(!Array.isArray(events)) throw new Error("invalid agent events row");
    for(const e of events) {
      if(unknownToolEvent(e)) {
        const text=JSON.stringify(e);
        for(const u of uploads) if(u.marks.some(m=>text.includes(m))) used.add(u.path);
      } else walk(ChatEventSchema.parse(e));
    }
    if(row.context!==null) walk(AgentContextSchema.parse(JSON.parse(String(row.context))));
  }
  return used;
}

/** Recheck references and registry inside a synchronous transaction before removing a file. */
export function deleteUploads(paths: string[],store:Store): number {
  return store.transaction(()=>{
    const used=references(sql=>store.prepare(sql+" WHERE workspace_id=:workspace").all());
    const candidates=paths.filter(p=>!used.has(p) && registeredUpload(store,p));
    // Resolve all candidates before the first destructive operation.
    const files=candidates.map(p=>({p,abs:workspaceMediaPath(store.scope,p)}));
    let n=0;
    for(const {p,abs} of files) {
      if(existsSync(abs)) { rmSync(abs); n++; }
      store.prepare("DELETE FROM uploads WHERE workspace_id=:workspace AND path=?").run(p);
    }
    return n;
  });
}

export const ORPHAN_UPLOAD_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/** Maintenance is workspace-local. Unknown upload folder layout and corrupt reference rows fail closed. */
export function sweepWorkspaceUploads(identity:IdentityStore,now=Date.now()):string[] {
  const db=identity.db, gone:string[]=[];
  for(const {id} of db.prepare("SELECT id FROM workspaces").all()) {
    const scope={workspaceId:String(id)};
    try {
      runInTransaction(db,()=>{
        const used=references(sql=>db.prepare(sql+" WHERE workspace_id=?").all(scope.workspaceId));
        const workspace=workspaceMediaPath(scope);
        if(existsSync(workspace)) for(const name of readdirSync(workspace)) {
          if(!["uploads","makes","web-refs"].includes(name) || !lstatSync(workspaceMediaPath(scope,name)).isDirectory()) throw new Error("unknown workspace media layout");
        }
        const root=uploadsHome(scope);
        if(!existsSync(root)) return;
        const rows=db.prepare("SELECT path,created_at,status FROM uploads WHERE workspace_id=?").all(scope.workspaceId);
        for(const row of rows) {
          if(!UPLOAD_PATH_PATTERN.test(String(row.path)) || !Number.isFinite(Date.parse(String(row.created_at)))) throw new Error("invalid upload row");
        }
        const registered=new Set(rows.map(r=>String(r.path)));
        for(const name of readdirSync(root)) {
          const path="uploads/"+name;
          if(!UPLOAD_PATH_PATTERN.test(path) || !registered.has(path)) throw new Error("unknown uploads layout");
          if(!lstatSync(workspaceMediaPath(scope,path)).isFile()) throw new Error("unknown uploads layout");
        }
        const candidates=rows.filter(r=>r.status==="ready" && !used.has(String(r.path)) && now-Date.parse(String(r.created_at))>=ORPHAN_UPLOAD_MIN_AGE_MS)
          .map(r=>({path:String(r.path),abs:workspaceMediaPath(scope,String(r.path))}));
        for(const {path,abs} of candidates) {
          if(existsSync(abs)) rmSync(abs);
          db.prepare("DELETE FROM uploads WHERE workspace_id=? AND path=?").run(scope.workspaceId,path);
          gone.push(scope.workspaceId+"/"+path);
        }
      });
    } catch(error) { console.warn("upload sweep skipped workspace",scope.workspaceId,error instanceof Error?error.message:error); }
  }
  return gone;
}
