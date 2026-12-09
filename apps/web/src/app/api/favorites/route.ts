import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/favorites: FavoritesList (item ids, newest first). Owner: Agent-C.
 * Lists only ids that still resolve (a library summary or a store item): a deleted user item is skipped on read.
 */
import { getStore, listFavoriteIds } from "@stash/data";
import type { FavoritesList } from "@stash/schema";
import { findSummary } from "@/library/server/catalog";
import { rejectForeignCaller, guarded } from "@/library/server/http";

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const store = getStore(requestStoreScope(req));
  const body: FavoritesList = { itemIds: listFavoriteIds(store).filter((id) => findSummary(id, store) !== null) };
  return Response.json(body);
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/favorites", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/favorites");
