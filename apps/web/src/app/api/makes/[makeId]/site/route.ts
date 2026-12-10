import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/makes/:makeId/site: SiteState (rev, pages of the current rev, versions newest first, stored spec, newest
 * export). Owner: Maker-D.
 */
import { SiteReadQuerySchema } from "@stash/schema";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { readSiteRev, SiteHttpError, siteState } from "@/maker/site/service";

export const dynamic = "force-dynamic";

/**
 * With a query: only the read projection (S3b-2b decision 7 and S3b-3 decision 9,
 * `?view=read[&page=][&section=|&stashId=]`); anything else refuses.
 */
const GET = siteRoute(async (req, makeId) => {
  const params = new URL(req.url).searchParams;
  if (params.size === 0) return Response.json(siteState(makeId, scopedStore(requestStoreScope(req))));
  const keys = [...params.keys()];
  const query = SiteReadQuerySchema.safeParse(Object.fromEntries(params));
  if (new Set(keys).size !== keys.length || !query.success) throw new SiteHttpError(400, "unknown read filter: use view=read with an exact page path and optionally its section key (@header, @footer) or one element stashId");
  const { page, section, stashId } = query.data;
  if (section !== undefined && page === undefined) throw new SiteHttpError(400, "a section filter needs its page: pass page as well");
  if (stashId !== undefined && page === undefined) throw new SiteHttpError(400, "a stashId filter needs its page: pass page as well");
  if (section !== undefined && stashId !== undefined) throw new SiteHttpError(400, "narrow a read with section or stashId, not both");
  await checkSiteRunItems(req, []);
  return Response.json(await readSiteRev(makeId, scopedStore(requestStoreScope(req)), query.data));
});

const scopedGET = scopedRoute("/api/makes/[makeId]/site", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site");
