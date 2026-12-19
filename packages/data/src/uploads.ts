import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { UPLOAD_MAX_BYTES, UPLOAD_PATH_PATTERN, StashItemSchema, GenJobSchema, AGENT_TOOL_NAMES, ChatEventSchema, AgentContextSchema, type StashItem } from "@stash/schema";
import { runInTransaction, type Store, type IdentityStore } from "./store";
import { workspaceMediaPath, uploadsHome } from "./config";
import { hex32, nowIso } from "./util";

type UploadExt = "jpg" | "png" | "webp" | "gif" | "avif" | "mp4" | "webm" | "mov";
const ascii = (b: Uint8Array, s: number, e: number) => String.fromCharCode(...b.subarray(s, e));
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "M4VP", "dash", "mmp4"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
const NOT_VIDEO_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "jp2 ", "jpx ", "M4A ", "M4B ", "M4P ", "F4A ", "F4B ", "crx "]);
const u32 = (b: Uint8Array, at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
const trimZeros = (b: Uint8Array) => { let e = b.length; while (e > 0 && b[e - 1] === 0) e--; return b.subarray(0, e); };

function isoBoxes(b: Uint8Array): string[] | null {
  const types: string[] = [];
  for (let at = 0; at < b.length;) {
    if (b.length - at < 8) return null;
    let size = u32(b, at);
    if (size === 1) { if (b.length - at < 16) return null; size = u32(b, at + 8) * 2 ** 32 + u32(b, at + 12); if (size < 16) return null; }
    else if (size === 0) size = b.length - at;
    else if (size < 8) return null;
    if (at + size > b.length) return null;
    types.push(ascii(b, at + 4, at + 8));
    at += size;
  }
  return types;
}

function ebmlDocType(b: Uint8Array): string | null {
  for (let i = 4; i < Math.min(b.length - 3, 64); i++) {
    if (b[i] !== 0x42 || b[i + 1] !== 0x82) continue;
    const v = b[i + 2]!, len = v & 0x7f;
    return v & 0x80 && i + 3 + len <= b.length ? ascii(b, i + 3, i + 3 + len) : null;
  }
  return null;
}

export function sniffUpload(b: Uint8Array): { ext: UploadExt; kind: "image" | "video"; mime: string } | null {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && ascii(b, 1, 4) === "PNG")
    return [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82].every((x, i) => b[b.length - 8 + i] === x) ? { ext: "png", kind: "image", mime: "image/png" } : null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    const tail = trimZeros(b), from = Math.max(2, tail.length - 64 * 1024);
    for (let i = tail.length - 2; i >= from; i--) if (tail[i] === 0xff && tail[i + 1] === 0xd9) return { ext: "jpg", kind: "image", mime: "image/jpeg" };
    return null;
  }
  if (ascii(b, 0, 4) === "GIF8") return trimZeros(b).at(-1) === 0x3b ? { ext: "gif", kind: "image", mime: "image/gif" } : null;
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") {
    const riff = b[4]! + (b[5]! << 8) + (b[6]! << 16) + b[7]! * 2 ** 24;
    return riff + 8 === b.length || riff + 9 === b.length ? { ext: "webp", kind: "image", mime: "image/webp" } : null;
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)
    return ebmlDocType(b) === "webm" ? { ext: "webm", kind: "video", mime: "video/webm" } : null;
  if (ascii(b, 4, 8) === "ftyp") {
    const ftypSize = u32(b, 0);
    if (ftypSize < 16 || ftypSize > b.length || (ftypSize - 16) % 4 !== 0) return null;
    const major = ascii(b, 8, 12), brands = [major], boxes = isoBoxes(b);
    for (let at = 16; at + 4 <= ftypSize; at += 4) brands.push(ascii(b, at, at + 4));
    if (!boxes) return null;
    if (AVIF_BRANDS.has(major)) return { ext: "avif", kind: "image", mime: "image/avif" };
    if (NOT_VIDEO_BRANDS.has(major) || !boxes.includes("moov")) return null;
    if (major === "qt  ") return { ext: "mov", kind: "video", mime: "video/quicktime" };
    if (brands.some((x) => MP4_BRANDS.has(x))) return { ext: "mp4", kind: "video", mime: "video/mp4" };
  }
  return null;
}

export class UploadError extends Error { constructor(message: string, readonly status: 400 | 413 | 415) { super(message); } }

export function saveUpload(bytes: Uint8Array, store: Store): { path: string; kind: "image" | "video"; mime: string; bytes: number } {
  if (!bytes.length) throw new UploadError("empty file", 400);
  if (bytes.length > UPLOAD_MAX_BYTES) throw new UploadError("file too large", 413);
  const type = sniffUpload(bytes);
  if (!type) throw new UploadError("only jpg, png, webp, gif, avif, mp4, webm and mov files", 415);
  const name = `u_${hex32()}.${type.ext}`, path = `uploads/${name}`;
  let abs: string | undefined, written = false;
  try {
    return store.transaction(() => {
      abs = workspaceMediaPath(store.scope, path);
      mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
      const fd = openSync(abs, "wx", 0o600); written = true;
      try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
      store.prepare("INSERT INTO uploads (workspace_id,id,path,uploader_id,kind,bytes,created_at,status) VALUES (:workspace,?,?,:actor,?,?,?,'ready')").run(name, path, type.kind, bytes.length, nowIso());
      return { path, kind: type.kind, mime: type.mime, bytes: bytes.length };
    });
  } catch (error) { if (written && abs) rmSync(abs, { force: true }); throw error; }
}

export const registeredUpload = (store: Store, path: string): boolean =>
  UPLOAD_PATH_PATTERN.test(path) && !!store.prepare("SELECT 1 FROM uploads WHERE workspace_id=:workspace AND path=? AND status='ready'").get(path);
export function uploadExists(path: string, store: Store): boolean {
  if (!registeredUpload(store, path)) return false;
  try { return lstatSync(workspaceMediaPath(store.scope, path)).isFile(); } catch { return false; }
}

function collectUploads(v: unknown, out: Set<string>, strict: boolean): void {
  if (Array.isArray(v)) { v.forEach((x) => collectUploads(x, out, strict)); return; }
  if (strict && typeof v === "string") { const p = /^(?:\/w\/[A-Za-z0-9_-]+)?\/media\/store\/(uploads\/[^?#]+)$/.exec(v)?.[1]; if (p && UPLOAD_PATH_PATTERN.test(p)) out.add(p); return; }
  if (!v || typeof v !== "object") return;
  const o = v as Record<string, unknown>;
  if (o.root === "store") {
    if (strict && typeof o.path !== "string") throw new Error("invalid media reference");
    if (typeof o.path === "string" && UPLOAD_PATH_PATTERN.test(o.path)) out.add(o.path);
  }
  Object.values(o).forEach((x) => collectUploads(x, out, strict));
}
export const uploadPathsOf = (item: StashItem): string[] => { const out = new Set<string>(); collectUploads(item, out, false); return [...out]; };

function references(query: (sql: string) => Record<string, unknown>[]): Set<string> {
  const used = new Set<string>(), walk = (v: unknown) => collectUploads(v, used, true);
  for (const r of query("SELECT json FROM items")) walk(StashItemSchema.parse(JSON.parse(String(r.json))));
  for (const t of ["makes", "make_versions"]) for (const r of query(`SELECT json FROM ${t}`)) {
    const v = JSON.parse(String(r.json));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("invalid make reference row");
    walk(v);
  }
  for (const r of query("SELECT json FROM generation_jobs")) walk(GenJobSchema.parse(JSON.parse(String(r.json))));
  const uploads = query("SELECT id,path FROM uploads").map((r) => { const path = String(r.path); return { path, marks: [String(r.id), path, path.replace(/^.*\//, "").replace(/\.[^.]*$/, "")] }; });
  for (const r of query("SELECT events,context FROM agent_messages")) {
    const events = JSON.parse(String(r.events));
    if (!Array.isArray(events)) throw new Error("invalid agent events row");
    for (const e of events) {
      const o = e && typeof e === "object" ? (e as Record<string, unknown>) : null;
      if (o && (o.type === "tool_call" || o.type === "tool_result") && typeof o.name === "string" && !(AGENT_TOOL_NAMES as readonly string[]).includes(o.name)) {
        const text = JSON.stringify(e);
        for (const u of uploads) if (u.marks.some((m) => text.includes(m))) used.add(u.path);
      } else walk(ChatEventSchema.parse(e));
    }
    if (r.context !== null) walk(AgentContextSchema.parse(JSON.parse(String(r.context))));
  }
  try {
    for (const r of query("SELECT payload_json, restored_at FROM trash_entries")) {
      if (r.restored_at == null && typeof r.payload_json === "string") {
        collectUploads(JSON.parse(r.payload_json), used, false);
      }
    }
  } catch { /* trash_entries table created lazily by ensureAgentFirstTables */ }
  try {
    for (const r of query("SELECT changes_json, undone_at FROM agent_receipts")) {
      if (r.undone_at == null && typeof r.changes_json === "string") {
        collectUploads(JSON.parse(r.changes_json), used, false);
      }
    }
  } catch { /* agent_receipts table created lazily by ensureAgentFirstTables */ }
  return used;
}

export function deleteUploads(paths: string[], store: Store): number {
  return store.transaction(() => {
    const used = references((sql) => store.prepare(`${sql} WHERE workspace_id=:workspace`).all());
    const files = paths.filter((p) => !used.has(p) && registeredUpload(store, p)).map((p) => ({ p, abs: workspaceMediaPath(store.scope, p) }));
    let n = 0;
    for (const { p, abs } of files) { if (existsSync(abs)) { rmSync(abs); n++; } store.prepare("DELETE FROM uploads WHERE workspace_id=:workspace AND path=?").run(p); }
    return n;
  });
}

export function sweepWorkspaceUploads(identity: IdentityStore, now = Date.now()): string[] {
  const db = identity.db, gone: string[] = [];
  for (const { id } of db.prepare("SELECT id FROM workspaces").all()) {
    const scope = { workspaceId: String(id) };
    try {
      runInTransaction(db, () => {
        const used = references((sql) => db.prepare(`${sql} WHERE workspace_id=?`).all(scope.workspaceId)), ws = workspaceMediaPath(scope), root = uploadsHome(scope);
        if (existsSync(ws)) for (const name of readdirSync(ws)) if (!["uploads", "makes", "web-refs"].includes(name) || !lstatSync(workspaceMediaPath(scope, name)).isDirectory()) throw new Error("unknown workspace media layout");
        if (!existsSync(root)) return;
        const rows = db.prepare("SELECT path,created_at,status FROM uploads WHERE workspace_id=?").all(scope.workspaceId);
        for (const r of rows) if (!UPLOAD_PATH_PATTERN.test(String(r.path)) || !Number.isFinite(Date.parse(String(r.created_at)))) throw new Error("invalid upload row");
        const reg = new Set(rows.map((r) => String(r.path)));
        for (const name of readdirSync(root)) {
          const path = `uploads/${name}`;
          if (!UPLOAD_PATH_PATTERN.test(path) || !reg.has(path) || !lstatSync(workspaceMediaPath(scope, path)).isFile()) throw new Error("unknown uploads layout");
        }
        for (const { path, abs } of rows.filter((r) => r.status === "ready" && !used.has(String(r.path)) && now - Date.parse(String(r.created_at)) >= 86_400_000).map((r) => ({ path: String(r.path), abs: workspaceMediaPath(scope, String(r.path)) }))) {
          if (existsSync(abs)) rmSync(abs);
          db.prepare("DELETE FROM uploads WHERE workspace_id=? AND path=?").run(scope.workspaceId, path);
          gone.push(`${scope.workspaceId}/${path}`);
        }
      });
    } catch (e) { console.warn("upload sweep skipped workspace", scope.workspaceId, e instanceof Error ? e.message : e); }
  }
  return gone;
}
