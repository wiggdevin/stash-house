import { SitePlanSchema } from "@stash/schema";
import { agentRunOf } from "@/agent-server/errors";
import { badInput, parseJson, scopedOptions, scopedRoute, storeOf } from "@/lib/api-kit";
import { readSitePlan, sitePlanTag, writeSitePlan } from "@/maker/site/plan-store";
import { siteRoute } from "@/maker/site/route-kit";
import { siteMake, SiteHttpError } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/plan";
export const GET = scopedRoute(path, "GET", siteRoute(async (req, makeId) => {
  siteMake(makeId, storeOf(req));
  const plan = readSitePlan(makeId);
  return Response.json({ plan }, { headers: { etag: sitePlanTag(plan) } });
}));
export const PUT = scopedRoute(path, "PUT", siteRoute(async (req, makeId) => {
  if (agentRunOf(req)) throw new SiteHttpError(403, "the site plan is the user's; agents build from it");
  const store = storeOf(req);
  siteMake(makeId, store);
  const body = await parseJson(req, SitePlanSchema);
  if (!body.ok) return body.res;
  if (new Set(body.data.sections.map((s) => s.key)).size !== body.data.sections.length) return badInput("two sections share one key");
  return store.transaction(() => {
    siteMake(makeId, store);
    if (req.headers.get("if-match") !== sitePlanTag(readSitePlan(makeId))) throw new SiteHttpError(409, "The plan changed in another tab. Copy your edits before reloading.");
    const plan = writeSitePlan(makeId, body.data);
    return Response.json({ plan }, { headers: { etag: sitePlanTag(plan) } });
  });
}));
export const OPTIONS = scopedOptions(path);
