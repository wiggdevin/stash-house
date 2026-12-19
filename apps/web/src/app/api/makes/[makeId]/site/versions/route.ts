import { SiteRestoreInputSchema } from "@stash/schema";
import { requestStoreScope, scopedOptions, scopedRoute, siteJsonRoute, storeOf } from "@/lib/api-kit";
import { siteRoute } from "@/maker/site/route-kit";
import { restoreSiteRev, siteState } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/versions";
export const GET = scopedRoute(path, "GET", siteRoute(async (req, makeId) => Response.json({ versions: siteState(makeId, storeOf(req)).versions })));
export const POST = siteJsonRoute(path, SiteRestoreInputSchema, async (req, makeId, data) => Response.json(await restoreSiteRev(requestStoreScope(req), makeId, data)));
export const OPTIONS = scopedOptions(path);
