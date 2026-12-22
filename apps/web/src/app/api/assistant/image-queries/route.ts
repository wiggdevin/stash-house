import { scopedOptions } from "@/lib/api-kit";
import { ASSISTANT_LIMITS, assistantRoute, takeAssistantQuota } from "@/assistant-server/guard";
import { returnQuota } from "@/assistant-server/ledger";
import { ephemeralErrorResponse, publicInfo, readImageBody } from "@/ephemeral/http";
import { putEphemeral, removeEphemeral } from "@/ephemeral/media";

export const dynamic = "force-dynamic";
const path = "/api/assistant/image-queries";
/** At most this many live query images per connection, so an assistant never fills the owner's own room for them. */
export const ASSISTANT_LIVE_QUERIES = 4;
const KEY = Symbol.for("stash.assistant.queries");
const live = (): Map<string, string[]> => ((globalThis as typeof globalThis & { [KEY]?: Map<string, string[]> })[KEY] ??= new Map());

/**
 * Search by image for an outside assistant: the image bytes in, a short-lived opaque `imageQueryId` out, for
 * /api/assistant/search?imageQueryId=. Read access is enough: nothing is saved and no address is fetched.
 */
export const POST = assistantRoute(path, "POST", "library:read", "search_by_image", async ({ credential, store }, req) => {
  const body = await readImageBody(req);
  if (!body.ok) return body.res;
  const refused = takeAssistantQuota(store, credential, "imageQueries", ASSISTANT_LIMITS.imageQueriesPerDay);
  if (refused) return refused;
  try {
    const mine = live().get(credential.id) ?? [];
    while (mine.length >= ASSISTANT_LIVE_QUERIES) removeEphemeral(store.scope, mine.shift(), "query");
    const held = putEphemeral(store.scope, "query", body.bytes);
    mine.push(held.handle); live().set(credential.id, mine);
    return Response.json({ imageQueryId: held.handle, ...publicInfo(held) }, { status: 201 });
  } catch (e) {
    returnQuota(store.scope, credential.id, "imageQueries", 1);
    return ephemeralErrorResponse(e);
  }
});
export const OPTIONS = scopedOptions(path);
