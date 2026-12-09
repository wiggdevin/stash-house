import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * PUT /api/favorites/:itemId marks an item (library or user) as a favourite; DELETE clears it. Both answer
 * FavoriteResponse; an unknown item is 404. DELETE still clears a flag whose item was deleted since (its row would
 * otherwise stay behind); any other unknown id is 404 there too. Owner: Agent-C.
 */
import { getStore, isFavorite, setFavorite } from "@stash/data";
import type { FavoriteResponse } from "@stash/schema";
import { itemExists } from "@/library/server/catalog";
import { guarded, notFound, rejectForeignCaller, safeDecode } from "@/library/server/http";

type Ctx = { params: Promise<{ itemId: string }> };

async function flag(req: Request, ctx: Ctx, on: boolean): Promise<Response> {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const itemId = safeDecode((await ctx.params).itemId);
  const store = getStore(requestStoreScope(req));
  if (!itemExists(itemId, scopedStore(requestStoreScope(req))) && (on || !isFavorite(store, itemId))) return notFound("unknown item");
  const body: FavoriteResponse = { itemId, favorite: setFavorite(store, itemId, on) };
  return Response.json(body);
}

const PUT = guarded((req: Request, ctx: Ctx) => flag(req, ctx, true));

const DELETE = guarded((req: Request, ctx: Ctx) => flag(req, ctx, false));

const scopedPUT = scopedRoute("/api/favorites/[itemId]", "PUT", PUT);
export { scopedPUT as PUT };

const scopedDELETE = scopedRoute("/api/favorites/[itemId]", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/favorites/[itemId]");
