import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET: the site plan (sections, references, palette, fonts) of a site make; an empty plan before the first save.
 * PUT SitePlan: replace it. Only the app itself writes it (an agent run header is refused). Owner: Maker-D.
 */
import { SitePlanSchema } from "@stash/schema";
import { agentRunOf } from "@/agent-server/errors";
import { badInput, readJson } from "@/library/server/http";
import { readSitePlan, writeSitePlan } from "@/maker/site/plan-store";
import { siteRoute } from "@/maker/site/route-kit";
import { siteMake, SiteHttpError } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const GET = siteRoute(async (_req, makeId) => {
  siteMake(makeId, scopedStore(requestStoreScope(_req)));
  return Response.json({ plan: readSitePlan(makeId) });
});

const PUT = siteRoute(async (req, makeId) => {
  if (agentRunOf(req)) throw new SiteHttpError(403, "the site plan is Devin's; agents build from it");
  siteMake(makeId, scopedStore(requestStoreScope(req)));
  const parsed = SitePlanSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const keys = parsed.data.sections.map((s) => s.key);
  if (new Set(keys).size !== keys.length) return badInput("two sections share one key");
  return Response.json({ plan: writeSitePlan(makeId, parsed.data) });
});

const scopedGET = scopedRoute("/api/makes/[makeId]/site/plan", "GET", GET);
export { scopedGET as GET };

const scopedPUT = scopedRoute("/api/makes/[makeId]/site/plan", "PUT", PUT);
export { scopedPUT as PUT };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/plan");
