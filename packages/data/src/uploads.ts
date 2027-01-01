import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { UPLOAD_MAX_BYTES, UPLOAD_PATH_PATTERN, StashItemSchema, GenJobSchema, AGENT_TOOL_NAMES, ChatEventSchema, AgentContextSchema, type StashItem } from "@stash/schema";
import { onTransactionCommit, runInTransaction, type Store, type IdentityStore } from "./store";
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
  return store.transaction(() => {
    const abs = workspaceMediaPath(store.scope, path);
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    const fd = openSync(abs, "wx", 0o600);
    store.onRollback(() => rmSync(abs, { force: true }));
    try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
    store.prepare("INSERT INTO uploads (workspace_id,id,path,uploader_id,kind,bytes,created_at,status) VALUES (:workspace,?,?,:actor,?,?,?,'ready')").run(name, path, type.kind, bytes.length, nowIso());
    return { path, kind: type.kind, mime: type.mime, bytes: bytes.length };
  });
}

export const registeredUpload = (store: Store, path: string): boolean =>
  UPLOAD_PATH_PATTERN.test(path) && !!store.prepare("SELECT 1 FROM uploads WHERE workspace_id=:workspace AND path=? AND status='ready'").get(path);
export function uploadExists(path: string, store: Store): boolean {
  if (!registeredUpload(store, path)) return false;
  try { return lstatSync(workspaceMediaPath(store.scope, path)).isFile(); } catch { return false; }
}

/**
 * Upload paths referenced in `v`: `{root: "store", path}` media refs, and with `strings` also whole-string media URLs
 * (`/media/store/uploads/…`). `strict` throws on a store ref with no path instead of skipping it. With `nested`, a
 * string holding a JSON object or array (an item row's `json` kept as text) is read and walked too; text that only
 * looks like JSON is skipped. The walk keeps its own stack, so deeply nested user text cannot overflow the call stack.
 */
function collectUploads(root: unknown, out: Set<string>, strict: boolean, strings = strict, nested = false): void {
  const stack: { v: unknown; strict: boolean }[] = [{ v: root, strict }];
  for (let top = stack.pop(); top; top = stack.pop()) {
    const { v } = top;
    if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) stack.push({ v: v[i], strict: top.strict }); continue; }
    if (typeof v === "string") {
      if (strings) { const p = /^(?:\/w\/[A-Za-z0-9_-]+)?\/media\/store\/(uploads\/[^?#]+)$/.exec(v)?.[1]; if (p && UPLOAD_PATH_PATTERN.test(p)) out.add(p); }
      if (nested && /^\s*[[{]/.test(v)) {
        let inner: unknown;
        try { inner = JSON.parse(v); } catch { continue; }
        stack.push({ v: inner, strict: false });
      }
      continue;
    }
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    if (o.root === "store") {
      if (top.strict && typeof o.path !== "string") throw new Error("invalid media reference");
      if (typeof o.path === "string" && UPLOAD_PATH_PATTERN.test(o.path)) out.add(o.path);
    }
    for (const x of Object.values(o)) stack.push({ v: x, strict: top.strict });
  }
}
/** The other items of the workspace whose stored row holds this exact string anywhere. The caller checks where. */
export const otherItemsHolding = (store: Store, id: string, text: string): unknown[] =>
  store.prepare("SELECT json FROM items WHERE workspace_id=:workspace AND id<>? AND instr(json, ?) > 0").all(id, JSON.stringify(text)).map((r) => JSON.parse(String(r.json)) as unknown);
export const uploadPathsOf = (item: StashItem): string[] => { const out = new Set<string>(); collectUploads(item, out, false); return [...out]; };

/** What the library calls the item an upload belongs to; null when it belongs to none, or to one without a name. The first one that was saved wins. */
export function uploadTitle(store: Store, path: string): string | null {
  if (!UPLOAD_PATH_PATTERN.test(path)) return null;
  for (const r of store.prepare("SELECT json FROM items WHERE workspace_id=:workspace AND instr(json, ?) > 0 ORDER BY created_at, id").all(path)) {
    const item = StashItemSchema.safeParse(JSON.parse(String(r.json)));
    if (item.success && item.data.title.trim() && uploadPathsOf(item.data).includes(path)) return item.data.title.trim();
  }
  return null;
}

/**
 * Upload paths in an agent change, or in a list of changes as a receipt or run journal keeps them: media references
 * and media URLs anywhere in it, including inside JSON kept as text (the item JSON and toolbar config of typed store
 * rows, or an item row a legacy change carries). Typed item JSON that cannot be read throws, so a caller that deletes
 * bytes keeps them instead. Toolbar config text holds no media and is stored as given, so text that is not JSON is
 * skipped.
 */
function collectChange(root: unknown, out: Set<string>): void {
  const lists: unknown[] = [root];
  while (lists.length) {
    const v = lists.pop();
    if (Array.isArray(v)) { for (const x of v) lists.push(x); continue; }
    collectChangeEntry(v, out);
  }
}
function collectChangeEntry(v: unknown, out: Set<string>): void {
  collectUploads(v, out, false, true, true);
  if (!v || typeof v !== "object") return;
  const c = v as { v?: unknown; kind?: unknown; rows?: unknown };
  if (c.v !== 2 || c.kind !== "store" || !c.rows || typeof c.rows !== "object") return;
  // The walk above read every item row's JSON that parses; one that does not must throw rather than count as none.
  const diffs = (c.rows as Record<string, unknown>).items;
  if (Array.isArray(diffs)) for (const d of diffs) for (const side of ["before", "after"] as const) {
    const row = d && typeof d === "object" ? (d as Record<string, unknown>)[side] : null;
    const text = row && typeof row === "object" ? (row as Record<string, unknown>).json : undefined;
    if (typeof text === "string") JSON.parse(text);
  }
}
export const uploadPathsOfChange = (change: unknown): string[] => { const out = new Set<string>(); collectChange(change, out); return [...out]; };

/**
 * How long a media hold keeps its uploads when its change never reaches a receipt: a change a run dropped, a journal
 * set aside, or a crash before the change was journaled. Holds of changes that do reach a receipt are released then.
 */
export const MEDIA_HOLD_TTL_MS = 30 * 86_400_000;
const MEDIA_HOLD_ID = /^mh_[0-9a-f]{32}$/;

/**
 * Keeps uploads on disk for a change that is not on a receipt yet. Call it inside the change's own transaction, so
 * the hold commits (or rolls back) with the write that made the bytes unreferenced. Null when there is nothing to hold.
 */
export function holdMedia(store: Store, paths: readonly string[]): string | null {
  const keep = [...new Set(paths)].filter((p) => UPLOAD_PATH_PATTERN.test(p));
  if (!keep.length) return null;
  store.ensureAgentFirstTables();
  const id = `mh_${hex32()}`, at = nowIso(), insert = store.prepare("INSERT INTO media_holds (workspace_id, id, path, created_at) VALUES (:workspace, ?, ?, ?)");
  store.transaction(() => { for (const p of keep) insert.run(id, p, at); });
  return id;
}

/**
 * The change with a media hold on the uploads it references, for a change built outside the typed `*WithChange`
 * functions (a legacy route change). Call it inside the forward write's transaction, before the change is journaled:
 * the hold outlives a restart, so the bytes stay even before the pending changes source is registered again.
 * A change that already names a hold, or references no upload, comes back as it was.
 */
export function holdChangeMedia<T extends object>(store: Store, change: T): T & { mediaHoldId?: string } {
  if (typeof (change as { mediaHoldId?: unknown }).mediaHoldId === "string") return change;
  const hold = holdMedia(store, uploadPathsOfChange(change));
  return hold ? { ...change, mediaHoldId: hold } : change;
}

/** Releases media holds; the uploads stay while anything else (an item, a receipt, another hold) references them. */
export function releaseMediaHolds(store: Store, ids: readonly string[]): number {
  const valid = [...new Set(ids)].filter((id) => MEDIA_HOLD_ID.test(id));
  if (!valid.length) return 0;
  store.ensureAgentFirstTables();
  const del = store.prepare("DELETE FROM media_holds WHERE workspace_id=:workspace AND id=?");
  return store.transaction(() => valid.reduce((n, id) => n + Number(del.run(id).changes), 0));
}

/** The media hold ids that changes carry. */
export const mediaHoldIdsOf = (changes: readonly unknown[]): string[] => [...new Set(changes.flatMap((c) => {
  const id = c && typeof c === "object" ? (c as { mediaHoldId?: unknown }).mediaHoldId : undefined;
  return typeof id === "string" && MEDIA_HOLD_ID.test(id) ? [id] : [];
}))];

/**
 * Changes that live agent runs and run journals hold but no receipt has yet (the web server's agent layer sets this;
 * packages cannot see its journal folder). Every upload they reference is kept. A source that throws keeps every
 * upload: deleteUploads removes nothing and returns 0, and the sweep skips that workspace's pass.
 */
export type PendingAgentChanges = (workspaceId: string) => readonly unknown[];
/** Kept on globalThis, like the shared stores, so a route bundle with its own copy of this module sees the source too. */
export const PENDING_AGENT_CHANGES = Symbol.for("stash.data.pending-agent-changes");
type PendingHolder = typeof globalThis & { [PENDING_AGENT_CHANGES]?: PendingAgentChanges | null };
export function setPendingAgentChanges(source: PendingAgentChanges | null): void { (globalThis as PendingHolder)[PENDING_AGENT_CHANGES] = source; }
const pendingAgentChanges = (): PendingAgentChanges | null => (globalThis as PendingHolder)[PENDING_AGENT_CHANGES] ?? null;

/** The pending changes source threw: what in-flight changes reference is unknown, so no upload may go. */
export class PendingChangesUnavailableError extends Error {
  override readonly name = "PendingChangesUnavailableError";
  constructor(readonly workspaceId: string, readonly reason: unknown) {
    super(`pending agent changes of workspace ${workspaceId} cannot be read: ${reason instanceof Error ? reason.message : String(reason)}`);
  }
}

const holdLive = (createdAt: unknown, now: number): boolean => {
  const t = Date.parse(String(createdAt));
  return !Number.isFinite(t) || now - t < MEDIA_HOLD_TTL_MS;
};

function references(workspaceId: string, query: (sql: string) => Record<string, unknown>[], has: (table: string) => boolean, now: number): Set<string> {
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
  // These tables are created lazily (ensureAgentFirstTables). A row that cannot be read throws, so bytes stay.
  if (has("trash_entries")) for (const r of query("SELECT payload_json, restored_at FROM trash_entries"))
    if (r.restored_at == null) collectUploads(JSON.parse(String(r.payload_json)), used, false, true, true);
  if (has("agent_receipts")) for (const r of query("SELECT changes_json, undone_at FROM agent_receipts"))
    if (r.undone_at == null) collectChange(JSON.parse(String(r.changes_json)), used);
  if (has("media_holds")) for (const r of query("SELECT path, created_at FROM media_holds"))
    if (holdLive(r.created_at, now)) used.add(String(r.path));
  // An undo under way keeps what its rollback state names until the receipt is marked undone or the undo is given up.
  if (has("agent_receipt_undo")) for (const r of query("SELECT pending_json FROM agent_receipt_undo"))
    collectUploads(JSON.parse(String(r.pending_json)), used, false, true, true);
  // A Motion Studio project needs its video, and the still of it, for as long as it exists. A row that cannot be read throws, so bytes stay.
  if (has("motion_projects")) for (const r of query("SELECT source_json FROM motion_projects")) {
    const source = JSON.parse(String(r.source_json)) as { file?: unknown; poster?: unknown } | null;
    for (const file of [source?.file, ...(source?.poster === undefined ? [] : [source.poster])]) { if (typeof file !== "string" || !UPLOAD_PATH_PATTERN.test(file)) throw new Error("invalid motion source row"); used.add(file); }
  }
  // And its pictures, until they are taken away.
  if (has("motion_looks")) for (const r of query("SELECT file FROM motion_looks")) {
    const file = String(r.file);
    if (!UPLOAD_PATH_PATTERN.test(file)) throw new Error("invalid motion picture row");
    used.add(file);
  }
  // So does every version of it, old ones too: any of them can be brought back.
  if (has("motion_versions")) for (const r of query("SELECT uploads_json FROM motion_versions")) {
    const files: unknown = JSON.parse(String(r.uploads_json));
    if (!Array.isArray(files)) throw new Error("invalid motion version row");
    for (const file of files) { if (typeof file !== "string" || !UPLOAD_PATH_PATTERN.test(file)) throw new Error("invalid motion version row"); used.add(file); }
  }
  const pending = pendingAgentChanges();
  if (pending) {
    // Reading what the source returns counts too: a change that cannot be read keeps every upload, like a source that throws.
    try { collectChange(pending(workspaceId), used); } catch (e) { throw new PendingChangesUnavailableError(workspaceId, e); }
  }
  return used;
}

/**
 * Removes uploads nothing references. Callers use it to clean up after a failed save, so when in-flight agent changes
 * cannot be read it keeps every file, warns and returns 0 instead of throwing; the sweep takes them later. A stored
 * row that cannot be read still throws.
 */
export function deleteUploads(paths: string[], store: Store): number {
  store.ensureAgentFirstTables();
  // The motion tables are asked for, not made: a store that never opened the studio does not have them.
  const has = (table: string) => !table.startsWith("motion_") || store.hasTable(table);
  try {
    return store.transaction(() => {
      const used = references(store.scope.workspaceId, (sql) => store.prepare(`${sql} WHERE workspace_id=:workspace`).all(), has, Date.now());
      const files = [...new Set(paths)].filter((p) => !used.has(p) && registeredUpload(store, p)).map((p) => ({ p, abs: workspaceMediaPath(store.scope, p) }));
      const toUnlink: string[] = [];
      for (const { p, abs } of files) {
        store.prepare("DELETE FROM uploads WHERE workspace_id=:workspace AND path=?").run(p);
        if (existsSync(abs)) toUnlink.push(abs);
      }
      if (toUnlink.length) store.onCommit(() => {
        for (const abs of toUnlink) {
          try { rmSync(abs, { force: true }); }
          catch (e) { console.warn("stash: could not remove upload file", abs, e instanceof Error ? e.message : e); }
        }
      });
      return toUnlink.length;
    });
  } catch (e) {
    if (!(e instanceof PendingChangesUnavailableError)) throw e;
    console.warn("stash: kept uploads, in-flight agent changes cannot be read:", e.message);
    return 0;
  }
}

export function sweepWorkspaceUploads(identity: IdentityStore, now = Date.now()): string[] {
  const db = identity.db, gone: string[] = [];
  for (const { id } of db.prepare("SELECT id FROM workspaces").all()) {
    const scope = { workspaceId: String(id) };
    try {
      const swept = runInTransaction(db, () => {
        const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
        const used = references(scope.workspaceId, (sql) => db.prepare(`${sql} WHERE workspace_id=?`).all(scope.workspaceId), has, now), ws = workspaceMediaPath(scope), root = uploadsHome(scope);
        // Holds past MEDIA_HOLD_TTL_MS belong to changes that never reached a receipt; they no longer keep anything.
        if (has("media_holds")) for (const r of db.prepare("SELECT id, path, created_at FROM media_holds WHERE workspace_id=?").all(scope.workspaceId))
          if (!holdLive(r.created_at, now)) db.prepare("DELETE FROM media_holds WHERE workspace_id=? AND id=? AND path=?").run(scope.workspaceId, String(r.id), String(r.path));
        if (existsSync(ws)) for (const name of readdirSync(ws)) if (!["uploads", "makes", "web-refs"].includes(name) || !lstatSync(workspaceMediaPath(scope, name)).isDirectory()) throw new Error("unknown workspace media layout");
        if (!existsSync(root)) return [];
        const rows = db.prepare("SELECT path,created_at,status FROM uploads WHERE workspace_id=?").all(scope.workspaceId);
        for (const r of rows) if (!UPLOAD_PATH_PATTERN.test(String(r.path)) || !Number.isFinite(Date.parse(String(r.created_at)))) throw new Error("invalid upload row");
        const reg = new Set(rows.map((r) => String(r.path)));
        for (const name of readdirSync(root)) {
          const path = `uploads/${name}`;
          if (!UPLOAD_PATH_PATTERN.test(path) || !lstatSync(workspaceMediaPath(scope, path)).isFile()) throw new Error("unknown uploads layout");
          if (!reg.has(path)) console.warn("upload sweep preserved unregistered upload file", scope.workspaceId, path);
        }
        const toUnlink: { key: string; abs: string }[] = [];
        for (const { path, abs } of rows.filter((r) => r.status === "ready" && !used.has(String(r.path)) && now - Date.parse(String(r.created_at)) >= 86_400_000).map((r) => ({ path: String(r.path), abs: workspaceMediaPath(scope, String(r.path)) }))) {
          db.prepare("DELETE FROM uploads WHERE workspace_id=? AND path=?").run(scope.workspaceId, path);
          toUnlink.push({ key: `${scope.workspaceId}/${path}`, abs });
        }
        if (toUnlink.length) {
          onTransactionCommit(db, () => {
            for (const { key, abs } of toUnlink) {
              try { if (existsSync(abs)) rmSync(abs); } catch (e) { console.warn("upload sweep could not remove file", key, e instanceof Error ? e.message : e); }
            }
          });
        }
        return toUnlink.map((x) => x.key);
      });
      gone.push(...swept);
    } catch (e) { console.warn("upload sweep skipped workspace", scope.workspaceId, e instanceof Error ? e.message : e); }
  }
  return gone;
}
