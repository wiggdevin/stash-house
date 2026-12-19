import { readJson } from "@/library/server/http";
import { requestStoreScope, scopedOptions, scopedRoute, siteAuthorizeItems } from "@/lib/api-kit";
import { checkSiteRunItems, siteRoute, type SiteCtx } from "@/maker/site/route-kit";
import { changeSiteRev, parseSiteChangeRequest } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/change";
const scopedPOST = scopedRoute(path, "POST", siteRoute(async (req, makeId) => {
  const input = parseSiteChangeRequest(await readJson(req));
  await checkSiteRunItems(req, []);
  return Response.json(await changeSiteRev(requestStoreScope(req), makeId, input, siteAuthorizeItems(req)));
}));
export async function POST(req: Request, ctx: SiteCtx): Promise<Response> {
  const res = await scopedPOST(req, ctx);
  return res.ok ? res : Response.json({ opIndex: null, ...(await res.json().catch(() => ({ error: "request failed" }))) }, { status: res.status, headers: res.headers });
}
export const OPTIONS = scopedOptions(path);
