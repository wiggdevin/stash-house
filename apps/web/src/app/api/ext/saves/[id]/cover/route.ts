import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { dataHome, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath } from "@stash/data";
import { scopedOptions, storeOf } from "@/lib/api-kit";
import { extRoute } from "@/ext-server/guard";
import { fromToken } from "@/ext-server/saves";

export const dynamic = "force-dynamic";
const path = "/api/ext/saves/[id]/cover";
const miss = () => new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } });

export const GET = extRoute(path, "GET", "saves:read-own", async (req, credential, ctx: { params: Promise<{ id: string }> }) => {
  const store = storeOf(req), item = store.getItem((await ctx.params).id);
  const media = item && fromToken(item, credential.id) ? item.cover?.media : null;
  if (!media || media.root === "remote") return miss();
  let file;
  try { file = media.root === "store" ? resolveAuthorizedStoreMedia(store, media.path) : resolveMediaPath(dataHome(), media.path); }
  catch (e) { if (e instanceof MediaPathError || (e as NodeJS.ErrnoException).code === "ENOENT") return miss(); throw e; }
  if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(file.mime) || file.size === 0 || file.size > 4 * 1024 * 1024) return miss();
  const body = req.method === "HEAD" ? null : Readable.toWeb(createReadStream(file.path, { start: 0, end: file.size - 1 })) as ReadableStream;
  return new Response(body, { headers: { "content-type": file.mime, "content-length": String(file.size), "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
});
export const OPTIONS = scopedOptions(path);
