import { realpathSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  // Brand-kit tokens.css: served as text (a file to read or download), never as a live stylesheet.
  ".css": "text/plain; charset=utf-8",
};

/** Raw SVG is never served (script risk); use its `.svg.png` render. */
export function mimeFor(path: string): string | null {
  return MIME[extname(path).toLowerCase()] ?? null;
}

export class MediaPathError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 415,
  ) {
    super(message);
  }
}

/**
 * Resolve a URL-decoded relative path under `root`. Rejects traversal, symlink escape, svg and unknown types.
 * Returns the absolute real path, its mime type and size.
 */
export function resolveMediaPath(root: string, relative: string): { path: string; mime: string; size: number } {
  if (relative.includes("\0") || relative.startsWith("/") || relative.split(/[\\/]/).includes("..")) {
    throw new MediaPathError("bad path", 400);
  }
  const realRoot = realpathSync(root);
  let real: string;
  try {
    real = realpathSync(resolve(realRoot, relative));
  } catch {
    throw new MediaPathError("not found", 404);
  }
  if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new MediaPathError("outside root", 403);
  const mime = mimeFor(real);
  if (!mime) throw new MediaPathError("type not served", 415);
  const st = statSync(real);
  if (!st.isFile()) throw new MediaPathError("not a file", 404);
  return { path: real, mime, size: st.size };
}

/** Parse a single `bytes=a-b` range. Returns null for absent/unsupported ranges (serve whole file). */
export function parseRange(header: string | null, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  let start: number;
  let end: number;
  if (a === "") {
    if (b === "") return "invalid";
    start = Math.max(0, size - Number(b));
    end = size - 1;
  } else {
    start = Number(a);
    end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (start > end || start >= size) return "invalid";
  return { start, end };
}

import { workspaceMediaPath } from "./config";
import { registeredUpload } from "./uploads";
import type { Store } from "./store";

/** Require a registry row or a scoped make record before examining private bytes. */
export function authorizedStoreMedia(store:Store,name:string):string {
  let allowed=registeredUpload(store,name);
  const makeId=/^makes\/(m_[0-9a-f]{32})\//.exec(name)?.[1];
  if(makeId) {
    // The make is shared; serve only explicitly recorded media rather than scratch or arbitrary files.
    const row=store.prepare("SELECT json,item_id FROM makes WHERE workspace_id=:workspace AND id=?").get(makeId);
    const matches=(value:unknown):boolean=>{
      if(Array.isArray(value)) return value.some(matches);
      if(!value || typeof value!=="object") return false;
      const obj=value as Record<string,unknown>;
      return (obj.root==="store" && obj.path===name) || Object.values(obj).some(matches);
    };
    if(row) {
      allowed=matches(JSON.parse(String(row.json))) ||
        store.prepare("SELECT json FROM make_versions WHERE workspace_id=:workspace AND make_id=?").all(makeId)
          .some(r=>matches(JSON.parse(String(r.json)))) ||
        (typeof row.item_id==="string" && matches(store.getItem(row.item_id)));
    }
  }
  if(!allowed) throw new MediaPathError("not found",404);
  try { return workspaceMediaPath(store.scope,name); }
  catch { throw new MediaPathError("not found",404); }
}

export function resolveAuthorizedStoreMedia(store:Store,name:string) {
  authorizedStoreMedia(store,name);
  return resolveMediaPath(workspaceMediaPath(store.scope),name);
}
