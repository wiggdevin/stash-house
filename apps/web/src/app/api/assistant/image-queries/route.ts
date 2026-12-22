import { scopedOptions } from "@/lib/api-kit";
import { ASSISTANT_LIMITS, assistantRoute, takeAssistantQuota } from "@/assistant-server/guard";
import { returnQuota } from "@/assistant-server/ledger";
import { ephemeralErrorResponse, holdQueryFor, publicInfo, readImageBody } from "@/ephemeral/http";

export const dynamic = "force-dynamic";
const path = "/api/assistant/image-queries";
/** At most this many live query images per connection, so an assistant never fills the owner's own room for them. */
export const ASSISTANT_LIVE_QUERIES = 4;

/**
 * Search by image for an outside assistant: the image bytes in, a short-lived opaque `imageQueryId` out, for
 * /api/assistant/search?imageQueryId=. Read access is enough: nothing is saved and no address is fetched.
 */
export const POST = assistantRoute(path, "POST", "library:read", "search_by_image", async ({ credential, store }, req) => {
  const body = await readImageBody(req);
  if (!body.ok) return body.res;
  const takenAt = new Date(), refused = takeAssistantQuota(store, credential, "imageQueries", ASSISTANT_LIMITS.imageQueriesPerDay, 1, takenAt);
  if (refused) return refused;
  try {
    const held = holdQueryFor(store.scope, credential.id, body.bytes, ASSISTANT_LIVE_QUERIES);
    return Response.json({ imageQueryId: held.handle, ...publicInfo(held) }, { status: 201 });
  } catch (e) {
    returnQuota(store, credential.id, "imageQueries", 1, takenAt);
    return ephemeralErrorResponse(e);
  }
});
export const OPTIONS = scopedOptions(path);
