import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import type { StoreScope } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * Recent searches, newest first, at most RECENT_SEARCHES_MAX: GET lists, POST {q} records, DELETE clears all or,
 * with ?q=, one. Owner: Maker-B.
 */
import { AddRecentSearchInputSchema, RecentSearchesResponseSchema } from "@stash/schema";
import { addRecentSearch, clearRecentSearches, getStore, listRecentSearches } from "@stash/data";
import { badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";

const respond = (storeScope: StoreScope) => Response.json(RecentSearchesResponseSchema.parse({ searches: listRecentSearches(getStore(storeScope)) }));

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  return respond(requestStoreScope(req));
}

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = AddRecentSearchInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  addRecentSearch(getStore(requestStoreScope(req)), parsed.data.q);
  return respond(requestStoreScope(req));
}

async function handleDELETE(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const q = new URL(req.url).searchParams.get("q");
  if (q !== null && (q.trim() === "" || q.length > 200)) return badInput("q must be 1..200 characters");
  clearRecentSearches(getStore(requestStoreScope(req)), q ?? undefined);
  return respond(requestStoreScope(req));
}

const GET = guarded(handleGET);
const POST = guarded(handlePOST);
const DELETE = guarded(handleDELETE);

const scopedGET = scopedRoute("/api/searches/recent", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/searches/recent", "POST", POST);
export { scopedPOST as POST };

const scopedDELETE = scopedRoute("/api/searches/recent", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/searches/recent");
