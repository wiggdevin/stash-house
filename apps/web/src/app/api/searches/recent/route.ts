import { AddRecentSearchInputSchema, RecentSearchesResponseSchema } from "@stash/schema";
import { addRecentSearch, clearRecentSearches, listRecentSearches, type Store } from "@stash/data";
import { apiRoute, badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";

const path = "/api/searches/recent";
const respond = (store: Store) => Response.json(RecentSearchesResponseSchema.parse({ searches: listRecentSearches(store) }));

export const GET = apiRoute(path, "GET", (req) => respond(storeOf(req)));
export const POST = jsonRoute(path, "POST", AddRecentSearchInputSchema, ({ q }, req) => { const s = storeOf(req); addRecentSearch(s, q); return respond(s); });
export const DELETE = apiRoute(path, "DELETE", (req) => {
  const q = new URL(req.url).searchParams.get("q");
  if (q !== null && (q.trim() === "" || q.length > 200)) return badInput("q must be 1..200 characters");
  const s = storeOf(req);
  clearRecentSearches(s, q ?? undefined);
  return respond(s);
});
export const OPTIONS = scopedOptions(path);
