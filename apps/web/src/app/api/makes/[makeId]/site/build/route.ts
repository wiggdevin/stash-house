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
import { specMediaUses } from "@stash/maker/site";
import { SiteBuildRequestSchema, siteBuildInputProblems, type SiteSpec } from "@stash/schema";
import { agentRunOf } from "@/agent-server/errors";
import { badInput, readJson } from "@/library/server/http";
import { readSiteFrames } from "@/maker/site/canvas-read";
import { siteSpecFromFrames, SiteFromCanvasError } from "@/maker/site/from-canvas";
import { readSitePlan } from "@/maker/site/plan-store";
import { checkSiteRunItems, siteRoute } from "@/maker/site/route-kit";
import { buildSiteRev, effectiveSiteSpec, isStoredSiteSpec, itemsToAuthorize, revBindings, siteMake, SiteHttpError } from "@/maker/site/service";

export const dynamic = "force-dynamic";

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteBuildRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const body = parsed.data;
  const agent = !!agentRunOf(req);
  // S3b-1 decision 13: an agent builds from a description only; the canvas build is the person's (fix batch, BLOCK 5).
  if (agent && body.source === "canvas") throw new SiteHttpError(403, "an agent run may not build a site from the canvas; build from a description (build_site) or change sections with rebuild_site_section", { code: "agent_canvas_build" });
  const store = scopedStore(requestStoreScope(req));
  const make = siteMake(makeId, store);
  let spec: SiteSpec;
  let expectRev = body.expectRev;
  let stored = false;
  if (body.source === "spec") {
    spec = body.spec;
    // Authorized as the build the service will draw: the plan's mode applied, canonical (fix batch, BLOCK 3).
    stored = make.rev > 0 && isStoredSiteSpec(make, effectiveSiteSpec(makeId, spec, "spec"));
    // New input has unique paths and site-unique keys; the stored spec sent back unchanged (Build again) is not new
    // input, so a legacy spec with a repeated key still builds. Checked before any media, encoding or file write.
    const problems = siteBuildInputProblems(spec);
    if (problems.length) {
      if (!stored) throw new SiteHttpError(422, problems.join("; "));
      // The exemption holds for the rev it was checked at: a write that lands first makes this build a 409 (BLOCK 4).
      if (expectRev !== undefined && expectRev !== make.rev) throw new SiteHttpError(409, `the site changed (now rev ${make.rev}); reload and try again`, { rev: make.rev });
      expectRev = make.rev;
    }
  } else {
    const frames = await readSiteFrames(make);
    try {
      spec = siteSpecFromFrames({ title: body.title ?? make.title, frames, palette: [], mode: readSitePlan(makeId).mode });
    } catch (e) {
      if (e instanceof SiteFromCanvasError) throw new SiteHttpError(422, e.message);
      throw e;
    }
  }
  // Only refs the current rev has not bound are new; a bound ref is never resolved again unless its file is gone and
  // the caller may use it (decision 5, ruling 4). The run's permission comes before the build rules below.
  const authorized = itemsToAuthorize(makeId, stored ? revBindings(makeId, make.rev) : null, { added: specMediaUses(effectiveSiteSpec(makeId, spec, body.source)), kept: [] }, spec.fontItemIds);
  await checkSiteRunItems(req, authorized);
  // S3b-1 decision 13: every agent build names the rev it read, 0 included, and is held to it (the one it sent, not
  // the exemption above). The targeted-change rule is checked by the service inside the writer guard (BLOCK 5).
  if (agent) {
    if (body.expectRev === undefined) throw new SiteHttpError(409, `send expectRev, the rev you read (now rev ${make.rev}), to build this site`, { rev: make.rev, code: "expect_rev" });
    expectRev = body.expectRev;
  }
  return Response.json(await buildSiteRev(requestStoreScope(req), makeId, spec, { expectRev, source: body.source, deps: { authorized }, agent }));
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/build", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/build");
