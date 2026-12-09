import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/makes/:makeId/site: SiteState (rev, pages of the current rev, versions newest first, stored spec, newest
 * export). Owner: Maker-D.
 */
import { siteRoute } from "@/maker/site/route-kit";
import { siteState } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const GET = siteRoute(async (_req, makeId) => Response.json(siteState(makeId, scopedStore(requestStoreScope(_req)))));

const scopedGET = scopedRoute("/api/makes/[makeId]/site", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site");
