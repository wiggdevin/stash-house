import { readJson } from "@/library/server/http";
import { requestStoreScope } from "@/lib/auth/context";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { checkSiteRunItems, siteRoute, type SiteCtx } from "@/maker/site/route-kit";
import { changeSiteRev, parseSiteChangeRequest } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const post = siteRoute(async (req, makeId) => {
  const input = parseSiteChangeRequest(await readJson(req));
  await checkSiteRunItems(req, []);
  return Response.json(await changeSiteRev(requestStoreScope(req), makeId, input, {
    authorizeItems: async ids => {
      await checkSiteRunItems(req, ids);
      // Authorization may await a canvas refresh. Do not resolve media for a run that ended in the meantime.
      await checkSiteRunItems(req, []);
    },
  }));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/change", "POST", post);

/** Request-wide boundary refusals also carry a null index, without changing their status or reason. */
export async function POST(req: Request, ctx: SiteCtx): Promise<Response> {
  const res = await scopedPOST(req, ctx);
  if (res.ok) return res;
  return Response.json({ opIndex: null, ...await res.json().catch(() => ({ error: "request failed" })) }, { status: res.status, headers: res.headers });
}

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/change");
