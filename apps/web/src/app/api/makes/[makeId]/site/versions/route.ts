import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET: the site's versions (make_versions rows, newest first) as { versions: SiteVersion[] }.
 * POST SiteRestoreInput: step back by copying an older rev into a new rev (409 { rev } when `rev` is stale).
 * Owner: Maker-D. The POST is not in docs/CONTRACT.md's route table yet (integrator request).
 */
import { SiteRestoreInputSchema } from "@stash/schema";
import { badInput, readJson } from "@/library/server/http";
import { siteRoute } from "@/maker/site/route-kit";
import { restoreSiteRev, siteState } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const GET = siteRoute(async (_req, makeId) => Response.json({ versions: siteState(makeId, scopedStore(requestStoreScope(_req))).versions }));

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteRestoreInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  return Response.json(await restoreSiteRev(requestStoreScope(req), makeId, parsed.data));
});

const scopedGET = scopedRoute("/api/makes/[makeId]/site/versions", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/versions", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/versions");
