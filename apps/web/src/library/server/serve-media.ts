import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { MediaPathError, parseRange, resolveMediaPath } from "@stash/data/media";
import { isMediaPreviewWidth, MEDIA_PREVIEW_FORMAT } from "@stash/schema";
import { mediaPreview, readPreview } from "./media-preview";
import { rejectForeignCaller } from "./http";

const CACHE = "private, max-age=3600";
/** A write-once upload's preview at the current output version: its bytes never change, so repeat visits send no request. */
const PINNED = "private, max-age=31536000, immutable";
/** Errors and originals standing in for a preview for now: never kept, so the next visit can get the real answer. */
const NO_STORE = "private, no-store";
/** The caller has gone: nothing is opened for a response nobody reads (client closed request, as nginx logs it). */
const gone = () => new Response(null, { status: 499, headers: { "cache-control": NO_STORE } });
/** A strong validator for one exact original: full-precision times, so two writes in one millisecond differ. */
export const originalEtag = (f: { size: number; mtimeMs: number; ctimeMs: number; ino: number }) =>
  `"o${f.size.toString(36)}-${f.mtimeMs.toString(36)}-${f.ctimeMs.toString(36)}-${f.ino.toString(36)}"`;

/** Which root a file comes from, for the preview cache key (a preview is reached only through its own original's checks). */
export interface MediaOrigin {
  readonly root: "library" | "store"; readonly workspaceId: string;
  /** True when the file is written once and never changes (a stored upload). */
  readonly writeOnce?: boolean;
}

/** `If-None-Match` lists `etag` (or `*`). Weak comparison, as RFC 9110 asks for GET and HEAD. */
const notModified = (req: Request, etag: string): boolean => {
  const h = req.headers.get("if-none-match");
  if (!h) return false;
  const bare = etag.replace(/^W\//, "");
  return h.split(",").some((t) => { const v = t.trim(); return v === "*" || v.replace(/^W\//, "") === bare; });
};
/**
 * `If-Range` still names the current file (strong comparison, RFC 9110). We send no Last-Modified, so a date or any other
 * value is stale: the browser gets the whole file instead of a slice of a replaced one stitched onto its old bytes.
 */
const rangeStillValid = (req: Request, etag: string | null): boolean => {
  const h = req.headers.get("if-range");
  return h === null || (etag !== null && !h.startsWith("W/") && h.trim() === etag);
};

/**
 * Serves one file under `root`. The caller has already run its own access checks (scope, authorizedStoreMedia); here
 * the foreign-caller check and path resolution run next, exactly as for the original, and only then is the query read.
 * `?w=` must be one of MEDIA_PREVIEW_WIDTHS (anything else, or more than one, is a 400); `&still=1` asks for a GIF's
 * first frame (any other `still` is a 400). A preview is a WebP no wider than asked; GIFs without `still`, SVG renders
 * that are not stills, video, small files and anything the converter refuses come as the original. Ranges apply to
 * originals only; a preview is always sent whole. Only a successful preview of a write-once file asked for at the
 * current output version (`&v=`) is immutable; errors and stand-ins are not stored.
 */
export async function serveMedia(root: string, segments: string[], req: Request, origin?: MediaOrigin): Promise<Response> {
  return rejectForeignCaller(req) ?? sendMedia(root, segments, req, origin);
}
/** `serveMedia` without its foreign-caller check, for the one route whose signed address replaces it (lib/auth/signed-media.ts). */
export async function sendMedia(root: string, segments: string[], req: Request, origin?: MediaOrigin): Promise<Response> {
  const resolve = () => {
    try { return resolveMediaPath(root, segments.join("/")); }
    catch (e) { return new Response(null, { status: e instanceof MediaPathError ? e.status : 500, headers: { "cache-control": NO_STORE } }); }
  };
  let file = resolve();
  if (file instanceof Response) return file;

  const params = new URL(req.url).searchParams, widths = params.getAll("w"), stills = params.getAll("still");
  let transient = false;
  if (widths.length || stills.length) {
    const w = widths.length === 1 && /^\d{1,5}$/.test(widths[0]!) ? Number(widths[0]) : NaN;
    const stillOk = !stills.length || (stills.length === 1 && stills[0] === "1");
    if (!isMediaPreviewWidth(w) || !stillOk) return new Response(null, { status: 400, headers: { "cache-control": NO_STORE, "x-content-type-options": "nosniff" } });
    if (origin) {
      const versions = params.getAll("v");
      const pinned = !!origin.writeOnce && versions.length === 1 && versions[0] === String(MEDIA_PREVIEW_FORMAT);
      const preview = await mediaPreview({ root: origin.root, workspaceId: origin.workspaceId, path: file.path, mime: file.mime, size: file.size, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs, ino: file.ino, still: stills.length === 1 }, w, req.signal);
      if (preview.kind === "preview") {
        const headers = new Headers({ "content-type": "image/webp", "cache-control": pinned ? PINNED : CACHE, etag: preview.etag, "x-content-type-options": "nosniff" });
        if (notModified(req, preview.etag)) return new Response(null, { status: 304, headers });
        if (req.method === "HEAD") { headers.set("content-length", String(preview.bytes)); return new Response(null, { status: 200, headers }); }
        const body = await readPreview(preview.file);
        if (body) { headers.set("content-length", String(body.length)); return new Response(new Uint8Array(body), { status: 200, headers }); }
        transient = true;
      } else transient = preview.transient;
      // The original stands in. The wait may have been long: look again, so a file replaced meanwhile is sent whole.
      if (req.signal.aborted) return gone();
      file = resolve();
      if (file instanceof Response) return file;
    }
  }
  if (req.signal.aborted) return gone();

  // The original, with the same caching as without `?w=`. A stand-in for a preview that failed for now is not kept, so
  // the next visit can get the preview.
  const etag = originalEtag(file);
  const headers = new Headers({ "content-type": file.mime, "accept-ranges": "bytes", "cache-control": transient ? NO_STORE : CACHE, "x-content-type-options": "nosniff" });
  if (!transient) headers.set("etag", etag);
  // Conditions before ranges (RFC 9110 13.2.2): a matching If-None-Match is a 304 whatever the Range says, and HEAD
  // ignores Range.
  if (!transient && notModified(req, etag)) return new Response(null, { status: 304, headers });
  if (req.method === "HEAD") { headers.set("content-length", String(file.size)); return new Response(null, { status: 200, headers }); }
  const rangeHeader = req.headers.get("range");
  const range = rangeStillValid(req, transient ? null : etag) ? parseRange(rangeHeader, file.size) : null;
  if (range === "invalid") { headers.set("cache-control", NO_STORE); headers.delete("etag"); headers.set("content-range", `bytes */${file.size}`); return new Response(null, { status: 416, headers }); }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  headers.set("content-length", String(end - start + 1));
  if (range) headers.set("content-range", `bytes ${start}-${end}/${file.size}`);
  const status = range ? 206 : 200;
  if (file.size === 0) return new Response(null, { status, headers });
  // Tied to the request: when the caller leaves before or while the body is read, the stream is destroyed and its
  // descriptor closed (a response nobody pipes would otherwise hold it open). The abort error ends the web stream only.
  const stream = createReadStream(file.path, { start, end, signal: req.signal });
  stream.on("error", () => {});
  return new Response(Readable.toWeb(stream) as ReadableStream, { status, headers });
}
