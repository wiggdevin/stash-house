import { FacetsResponseSchema, ListItemsQuerySchema } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, notFound, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { facets, findBoard } from "@/library/server/catalog";
import { resolveImageQuery } from "@/library/server/image-query";

const path = "/api/facets";
export const GET = apiRoute(path, "GET", (req) => {
  if (new URL(req.url).searchParams.getAll("type").length > 1) return badInput("type must be a single value");
  const q = parseQuery(req, ListItemsQuerySchema);
  if (!q.ok) return q.res;
  const store = storeOf(req);
  if (readAuthConfig().mode === "google" && q.data.board && !findBoard(q.data.board, store)) return notFound();
  // The same candidates as GET /api/items: nearColor and an image query keep only the rows they rank.
  if (q.data.nearColor !== undefined && q.data.imageQueryId !== undefined) return badInput("nearColor and imageQueryId each set the order; use one");
  let image;
  if (q.data.imageQueryId !== undefined) {
    const resolved = resolveImageQuery(store.scope, q.data.imageQueryId);
    if (!resolved.ok) return resolved.res;
    image = resolved.features;
  }
  return Response.json(FacetsResponseSchema.parse(facets(q.data, store, { image })));
});
export const OPTIONS = scopedOptions(path);
