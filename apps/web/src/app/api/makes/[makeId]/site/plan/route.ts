import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET: the site plan (sections, references, palette, fonts) of a site make; an empty plan before the first save.
 * PUT SitePlan with If-Match: replace the version this tab read. An agent run header is refused.
 */
import { SitePlanSchema } from "@stash/schema";
import { agentRunOf } from "@/agent-server/errors";
import { badInput, readJson } from "@/library/server/http";
import { readSitePlan, sitePlanTag, writeSitePlan } from "@/maker/site/plan-store";
import { siteRoute } from "@/maker/site/route-kit";
import { siteMake, SiteHttpError } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const GET = siteRoute(async (_req, makeId) => {
  siteMake(makeId, scopedStore(requestStoreScope(_req)));
  const plan = readSitePlan(makeId);
  return Response.json({ plan }, { headers: { etag: sitePlanTag(plan) } });
});

const PUT = siteRoute(async (req, makeId) => {
  if (agentRunOf(req)) throw new SiteHttpError(403, "the site plan is the user's; agents build from it");
  const store = scopedStore(requestStoreScope(req));
  siteMake(makeId, store);
  const parsed = SitePlanSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const keys = parsed.data.sections.map((s) => s.key);
  if (new Set(keys).size !== keys.length) return badInput("two sections share one key");
  return store.transaction(() => {
    siteMake(makeId, store);
    if (req.headers.get("if-match") !== sitePlanTag(readSitePlan(makeId))) {
      throw new SiteHttpError(409, "The plan changed in another tab. Copy your edits before reloading.");
    }
    const plan = writeSitePlan(makeId, parsed.data);
    return Response.json({ plan }, { headers: { etag: sitePlanTag(plan) } });
  });
});

const scopedGET = scopedRoute("/api/makes/[makeId]/site/plan", "GET", GET);
export { scopedGET as GET };

const scopedPUT = scopedRoute("/api/makes/[makeId]/site/plan", "PUT", PUT);
export { scopedPUT as PUT };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/plan");
