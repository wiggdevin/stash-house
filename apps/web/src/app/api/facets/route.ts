import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/facets?<same filter keys as /api/items>: FacetsResponse (kinds, sources, colours, boards, made,
 * favourites) for the pill row, the filters and the tray's Kinds tab. Owner: Maker-B.
 */
import { FacetsResponseSchema, ListItemsQuerySchema } from "@stash/schema";
import { facets, findBoard } from "@/library/server/catalog";
import { notFound, badInput, firstParams, guarded, rejectForeignCaller } from "@/library/server/http";

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const params = new URL(req.url).searchParams;
  if (params.getAll("type").length > 1) return badInput("type must be a single value");
  const parsed = ListItemsQuerySchema.safeParse(firstParams(params));
  if (!parsed.success) return badInput(parsed.error.issues);
  if (readAuthConfig().mode === "google" && parsed.data.board && !findBoard(parsed.data.board,scopedStore(requestStoreScope(req)))) return notFound();
  return Response.json(FacetsResponseSchema.parse(facets(parsed.data, scopedStore(requestStoreScope(req)))));
}

const GET = guarded(handleGET);

const scopedGET = scopedRoute("/api/facets", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/facets");
