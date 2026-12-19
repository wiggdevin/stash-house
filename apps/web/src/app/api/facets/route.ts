import { FacetsResponseSchema, ListItemsQuerySchema } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { apiRoute, badInput, notFound, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";
import { facets, findBoard } from "@/library/server/catalog";

const path = "/api/facets";
export const GET = apiRoute(path, "GET", (req) => {
  if (new URL(req.url).searchParams.getAll("type").length > 1) return badInput("type must be a single value");
  const q = parseQuery(req, ListItemsQuerySchema);
  if (!q.ok) return q.res;
  const store = storeOf(req);
  if (readAuthConfig().mode === "google" && q.data.board && !findBoard(q.data.board, store)) return notFound();
  return Response.json(FacetsResponseSchema.parse(facets(q.data, store)));
});
export const OPTIONS = scopedOptions(path);
