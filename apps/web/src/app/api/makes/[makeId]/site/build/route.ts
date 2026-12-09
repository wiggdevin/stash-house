import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST SiteBuildRequest: builds static HTML + compiled Tailwind into a new rev (one make_versions row).
 * `source: "spec"` builds the given sections; `source: "canvas"` reads the make's site frames from the canvas, in the
 * mode the make's site plan asks for (static or scroll).
 * Answers SiteWriteResponse; 409 { rev } when `expectRev` is stale; 422 when the site cannot be built.
 * Owner: Maker-D.
 */
import { specMediaRefs } from "@stash/maker/site";
import { SiteBuildRequestSchema, type SiteSpec } from "@stash/schema";
import { badInput, readJson } from "@/library/server/http";
import { readSiteFrames } from "@/maker/site/canvas-read";
import { siteSpecFromFrames, SiteFromCanvasError } from "@/maker/site/from-canvas";
import { readSitePlan } from "@/maker/site/plan-store";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { buildSiteRev, siteMake, SiteHttpError } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteBuildRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const body = parsed.data;
  const make = siteMake(makeId, scopedStore(requestStoreScope(req)));
  let spec: SiteSpec;
  if (body.source === "spec") spec = body.spec;
  else {
    const frames = await readSiteFrames(make);
    try {
      spec = siteSpecFromFrames({ title: body.title ?? make.title, frames, palette: [], mode: readSitePlan(makeId).mode });
    } catch (e) {
      if (e instanceof SiteFromCanvasError) throw new SiteHttpError(422, e.message);
      throw e;
    }
  }
  await checkSiteRunItems(req, [...specMediaRefs(spec).map((r) => r.itemId), ...spec.fontItemIds]);
  return Response.json(await buildSiteRev(requestStoreScope(req), makeId, spec, { expectRev: body.expectRev, source: body.source }));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/build", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/build");
