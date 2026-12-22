import { returnQuota, takeQuota } from "@/assistant-server/ledger";
import { ephemeralErrorResponse, holdQueryFor, publicInfo, readImageBody } from "@/ephemeral/http";
import { extRoute } from "@/ext-server/guard";
import { scopedOptions, storeOf } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/ext/image-queries";
/** Per Saver pairing: live query images and image searches a day. */
export const EXT_LIVE_QUERIES = 4, EXT_IMAGE_QUERIES_PER_DAY = 300;

const nextUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

/**
 * "Find similar in Stash House" from the Saver: the image bytes in, a short-lived opaque `imageQueryId` out, which the
 * Saver opens as /search?imageQueryId=. Nothing is added to the library and no address is fetched by the server.
 * Every Saver pairing holds saves:create, a stronger right than this, so existing pairings work without pairing again.
 */
export const POST = extRoute(path, "POST", "saves:create", async (req, credential) => {
  const body = await readImageBody(req);
  if (!body.ok) return body.res;
  const store = storeOf(req), now = new Date();
  if (!takeQuota(store.scope, credential.id, "imageQueries", EXT_IMAGE_QUERIES_PER_DAY, 1, now))
    return Response.json({ error: `limit reached: ${EXT_IMAGE_QUERIES_PER_DAY} image searches a day`, resetAt: nextUtcDay(now) }, { status: 429, headers: { "cache-control": "no-store" } });
  try {
    const held = holdQueryFor(store.scope, credential.id, body.bytes, EXT_LIVE_QUERIES);
    return Response.json({ imageQueryId: held.handle, ...publicInfo(held) }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (e) {
    returnQuota(store.scope, credential.id, "imageQueries", 1);
    return ephemeralErrorResponse(e);
  }
});
export const OPTIONS = scopedOptions(path);
