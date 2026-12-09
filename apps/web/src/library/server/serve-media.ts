/** Shared media responder (owner: A). Containment, range requests, no raw svg — see @stash/data/media. */
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { MediaPathError, parseRange, resolveMediaPath } from "@stash/data/media";
import { rejectForeignCaller } from "./http";

export function serveMedia(root: string, segments: string[], req: Request): Response {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  let file;
  try {
    // Next has already decoded each segment; decoding again broke names with a literal '%' (2026-12-07 review).
    file = resolveMediaPath(root, segments.join("/"));
  } catch (e) {
    const status = e instanceof MediaPathError ? e.status : 500;
    return new Response(null, { status });
  }
  const headers = new Headers({
    "content-type": file.mime,
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=3600",
    "x-content-type-options": "nosniff",
  });
  const range = parseRange(req.headers.get("range"), file.size);
  if (range === "invalid") {
    headers.set("content-range", `bytes */${file.size}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  headers.set("content-length", String(end - start + 1));
  if (range) headers.set("content-range", `bytes ${start}-${end}/${file.size}`);
  if (req.method === "HEAD" || file.size === 0) return new Response(null, { status: range ? 206 : 200, headers });
  const body = Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream;
  return new Response(body, { status: range ? 206 : 200, headers });
}
