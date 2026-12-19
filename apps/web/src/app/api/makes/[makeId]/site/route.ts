import { getStore } from "@stash/data";
import { SiteReadQuerySchema } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
import { scopedOptions, scopedRoute } from "@/lib/api-kit";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { readSiteRev, SiteHttpError, siteState } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site";

export const GET = scopedRoute(path, "GET", siteRoute(async (req, makeId) => {
  const params = new URL(req.url).searchParams;
  const store = getStore(requestStoreScope(req));
  if (params.size === 0) return Response.json(siteState(makeId, store));
  const keys = [...params.keys()];
  const query = SiteReadQuerySchema.safeParse(Object.fromEntries(params));
  if (new Set(keys).size !== keys.length || !query.success) throw new SiteHttpError(400, "unknown read filter: use view=read with an exact page path and optionally its section key (@header, @footer) or one element stashId");
  const { page, section, stashId } = query.data;
  if (section !== undefined && page === undefined) throw new SiteHttpError(400, "a section filter needs its page: pass page as well");
  if (stashId !== undefined && page === undefined) throw new SiteHttpError(400, "a stashId filter needs its page: pass page as well");
  if (section !== undefined && stashId !== undefined) throw new SiteHttpError(400, "narrow a read with section or stashId, not both");
  await checkSiteRunItems(req, []);
  return Response.json(await readSiteRev(makeId, store, query.data));
}));
export const OPTIONS = scopedOptions(path);
