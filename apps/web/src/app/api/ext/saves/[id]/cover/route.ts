import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { dataHome, getStore, MediaPathError, resolveAuthorizedStoreMedia, resolveMediaPath } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { guarded } from "@/library/server/http";
import { authenticate } from "@/ext-server/guard";
import { fromToken } from "@/ext-server/saves";

export const dynamic = "force-dynamic";
// Match the Saver's MEDIA_THUMB_MAX_BYTES. Never stream a larger file to the panel.
const COVER_MAX_BYTES = 4 * 1024 * 1024;
const notFound = () => new Response(null, { status: 404, headers: { "cache-control": "private, no-store" } });

async function handleGET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = authenticate(req, "saves:read-own");
  if ("response" in auth) return auth.response;
  const store = getStore(requestStoreScope(req));
  const item = store.getItem((await ctx.params).id);
  // The exact ownership predicate used by recentSaves, before resolving any file.
  if (!item || !fromToken(item, auth.credential.id)) return notFound();
  const media = item.cover?.media;
  if (!media || media.root === "remote") return notFound();

  let file;
  try {
    file = media.root === "store" ? resolveAuthorizedStoreMedia(store, media.path) : resolveMediaPath(dataHome(), media.path);
  } catch (e) {
    if (e instanceof MediaPathError || (e as NodeJS.ErrnoException).code === "ENOENT") return notFound();
    throw e;
  }
  // Only fixed raster MIME types from the media resolver; no video, SVG, other assets or redirects.
  if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(file.mime) || file.size === 0 || file.size > COVER_MAX_BYTES) return notFound();
  const headers = {
    "content-type": file.mime,
    "content-length": String(file.size),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  const body = req.method === "HEAD" ? null : Readable.toWeb(createReadStream(file.path, { start: 0, end: file.size - 1 })) as ReadableStream;
  return new Response(body, { headers });
}

const GET = guarded(handleGET);
const scopedGET = scopedRoute("/api/ext/saves/[id]/cover", "GET", GET);
export { scopedGET as GET };
export const OPTIONS = scopedOptions("/api/ext/saves/[id]/cover");
