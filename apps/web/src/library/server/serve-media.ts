import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { MediaPathError, parseRange, resolveMediaPath } from "@stash/data/media";
import { isMediaPreviewWidth } from "@stash/schema";
import { mediaPreview, readPreview } from "./media-preview";
import { rejectForeignCaller } from "./http";

const CACHE = "private, max-age=3600";
/** A versioned preview URL (see media-version.ts): the bytes behind it never change, so repeat visits send no request. */
const PINNED = "private, max-age=31536000, immutable";

/** Which root a file comes from, for the preview cache key (a preview is reached only through its own original's checks). */
export interface MediaOrigin {
  readonly root: "library" | "store"; readonly workspaceId: string;
  /** True when a preview URL's bytes can never change (its `v` is current, or the file is write-once). */
  readonly pinned?: (v: string | null, file: { readonly mtimeMs: number }) => boolean;
}

/** `If-None-Match` lists `etag` (or `*`). Weak comparison, as RFC 9110 asks for GET and HEAD. */
const notModified = (req: Request, etag: string): boolean => {
  const h = req.headers.get("if-none-match");
  if (!h) return false;
  const bare = etag.replace(/^W\//, "");
  return h.split(",").some((t) => { const v = t.trim(); return v === "*" || v.replace(/^W\//, "") === bare; });
};

/**
 * Serves one file under `root`. The caller has already run its own access checks (scope, authorizedStoreMedia); here
 * the foreign-caller check and path resolution run next, exactly as for the original, and only then is `?w=` read.
 * `?w=` must be one of MEDIA_PREVIEW_WIDTHS (anything else, or more than one, is a 400). A preview is a WebP no wider
 * than asked; GIF, SVG renders that are not stills, video, small files and anything the converter refuses come as the
 * original. Ranges apply to originals only; a preview is always sent whole.
 */
export async function serveMedia(root: string, segments: string[], req: Request, origin?: MediaOrigin): Promise<Response> {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  let file;
  try { file = resolveMediaPath(root, segments.join("/")); }
  catch (e) { return new Response(null, { status: e instanceof MediaPathError ? e.status : 500 }); }

  const params = new URL(req.url).searchParams, widths = params.getAll("w");
  let transient = false, cache = CACHE;
  if (widths.length) {
    const w = widths.length === 1 && /^\d{1,5}$/.test(widths[0]!) ? Number(widths[0]) : NaN;
    if (!isMediaPreviewWidth(w)) return new Response(null, { status: 400, headers: { "x-content-type-options": "nosniff" } });
    if (origin) {
      const versions = params.getAll("v");
      if (origin.pinned?.(versions.length === 1 ? versions[0]! : null, file)) cache = PINNED;
      const preview = await mediaPreview({ ...origin, path: file.path, mime: file.mime, size: file.size, mtimeMs: file.mtimeMs, ino: file.ino }, w);
      if (preview.kind === "preview") {
        const headers = new Headers({ "content-type": "image/webp", "cache-control": cache, etag: preview.etag, "x-content-type-options": "nosniff" });
        if (notModified(req, preview.etag)) return new Response(null, { status: 304, headers });
        if (req.method === "HEAD") { headers.set("content-length", String(preview.bytes)); return new Response(null, { status: 200, headers }); }
        const body = await readPreview(preview.file);
        if (body) { headers.set("content-length", String(body.length)); return new Response(new Uint8Array(body), { status: 200, headers }); }
        transient = true;
      } else transient = preview.transient;
    }
  }

  // The original. A stand-in for a preview that failed for now is not kept, so the next visit can get the preview.
  const etag = `"o${file.size.toString(36)}-${Math.trunc(file.mtimeMs).toString(36)}-${file.ino.toString(36)}"`;
  const headers = new Headers({ "content-type": file.mime, "accept-ranges": "bytes", "cache-control": transient ? "private, no-store" : cache, "x-content-type-options": "nosniff" });
  if (!transient) headers.set("etag", etag);
  const rangeHeader = req.headers.get("range");
  if (!transient && !rangeHeader && notModified(req, etag)) return new Response(null, { status: 304, headers });
  const range = parseRange(rangeHeader, file.size);
  if (range === "invalid") { headers.set("content-range", `bytes */${file.size}`); return new Response(null, { status: 416, headers }); }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  headers.set("content-length", String(end - start + 1));
  if (range) headers.set("content-range", `bytes ${start}-${end}/${file.size}`);
  const status = range ? 206 : 200;
  if (req.method === "HEAD" || file.size === 0) return new Response(null, { status, headers });
  return new Response(Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream, { status, headers });
}
