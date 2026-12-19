import { listFavoriteIds } from "@stash/data";
import type { FavoritesList } from "@stash/schema";
import { apiRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { findSummary } from "@/library/server/catalog";

const path = "/api/favorites";
export const GET = apiRoute(path, "GET", (req) => {
  const store = storeOf(req);
  return Response.json({ itemIds: listFavoriteIds(store).filter((id) => findSummary(id, store) !== null) } satisfies FavoritesList);
});
export const OPTIONS = scopedOptions(path);
