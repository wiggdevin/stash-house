import { realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { workspaceMediaPath } from "./config";
import { registeredUpload } from "./uploads";
import type { Store } from "./store";

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".pdf": "application/pdf",
  ".ttf": "font/ttf", ".otf": "font/otf", ".woff": "font/woff", ".woff2": "font/woff2",
  ".json": "application/json", ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".css": "text/plain; charset=utf-8",
};
export const mimeFor = (path: string): string | null => MIME[extname(path).toLowerCase()] ?? null;
export class MediaPathError extends Error { constructor(message: string, readonly status: 400 | 403 | 404 | 415) { super(message); } }

/**
 * `mtimeMs`, `ctimeMs` and `ino` let a derived copy (a preview) tell a replaced file from the one it was made from; the
 * change time moves even when a rewrite in place keeps the size and restores the modification time.
 */
export function resolveMediaPath(root: string, relative: string): { path: string; mime: string; size: number; mtimeMs: number; ctimeMs: number; ino: number } {
  if (relative.includes("\0") || relative.startsWith("/") || relative.split(/[\\/]/).includes("..")) throw new MediaPathError("bad path", 400);
  const realRoot = realpathSync(root);
  let real: string;
  try { real = realpathSync(resolve(realRoot, relative)); } catch { throw new MediaPathError("not found", 404); }
  if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new MediaPathError("outside root", 403);
  const mime = mimeFor(real);
  if (!mime) throw new MediaPathError("type not served", 415);
  const st = statSync(real);
  if (!st.isFile()) throw new MediaPathError("not a file", 404);
  return { path: real, mime, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
}
export function parseRange(header: string | null, size: number): { start: number; end: number } | "invalid" | null {
  const m = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!m) return null;
  const [, a, b] = m;
  if (a === "" && b === "") return "invalid";
  const start = a === "" ? Math.max(0, size - Number(b)) : Number(a), end = a === "" || b === "" ? size - 1 : Math.min(Number(b), size - 1);
  return start > end || start >= size ? "invalid" : { start, end };
}
export function authorizedStoreMedia(store: Store, name: string): string {
  let allowed = registeredUpload(store, name);
  const makeId = /^makes\/(m_[0-9a-f]{32})\//.exec(name)?.[1];
  if (makeId) {
    const row = store.prepare("SELECT json,item_id FROM makes WHERE workspace_id=:workspace AND id=?").get(makeId);
    const matches = (v: unknown): boolean => Array.isArray(v) ? v.some(matches)
      : !!v && typeof v === "object" && (((v as Record<string, unknown>).root === "store" && (v as Record<string, unknown>).path === name) || Object.values(v).some(matches));
    if (row) allowed = matches(JSON.parse(String(row.json))) || store.prepare("SELECT json FROM make_versions WHERE workspace_id=:workspace AND make_id=?").all(makeId).some((r) => matches(JSON.parse(String(r.json)))) || (typeof row.item_id === "string" && matches(store.getItem(row.item_id)));
  }
  if (!allowed) throw new MediaPathError("not found", 404);
  try { return workspaceMediaPath(store.scope, name); } catch { throw new MediaPathError("not found", 404); }
}
export const resolveAuthorizedStoreMedia = (store: Store, name: string) => (authorizedStoreMedia(store, name), resolveMediaPath(workspaceMediaPath(store.scope), name));
