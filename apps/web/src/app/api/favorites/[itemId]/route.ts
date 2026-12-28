import { isFavorite, keepItem, setFavorite } from "@stash/data";
import type { FavoriteResponse } from "@stash/schema";
import { apiRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { itemExists } from "@/library/server/catalog";

const path = "/api/favorites/[itemId]";
const flag = (on: boolean) => async (req: Request, ctx: { params: Promise<{ itemId: string }> }) => {
  const itemId = safeDecode((await ctx.params).itemId), store = storeOf(req);
  if (!itemExists(itemId, store) && (on || !isFavorite(store, itemId))) return notFound("unknown item");
  const favorite = store.transaction(() => { if (on) keepItem(store, itemId); return setFavorite(store, itemId, on); });
  return Response.json({ itemId, favorite } satisfies FavoriteResponse);
};
export const PUT = apiRoute(path, "PUT", flag(true));
export const DELETE = apiRoute(path, "DELETE", flag(false));
export const OPTIONS = scopedOptions(path);
