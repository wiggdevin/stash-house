import { specMediaUses } from "@stash/maker/site";
import { SiteBuildRequestSchema, siteBuildInputProblems, type SiteSpec } from "@stash/schema";
import { agentRunOf } from "@/agent-server/errors";
import { getStore, requestStoreScope, scopedOptions, siteJsonRoute } from "@/lib/api-kit";
import { readSiteFrames } from "@/maker/site/canvas-read";
import { siteSpecFromFrames, SiteFromCanvasError } from "@/maker/site/from-canvas";
import { readSitePlan } from "@/maker/site/plan-store";
import { checkSiteRunItems } from "@/maker/site/route-kit";
import { buildSiteRev, effectiveSiteSpec, isStoredSiteSpec, itemsToAuthorize, revBindings, siteMake, SiteHttpError } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/build";
export const POST = siteJsonRoute(path, SiteBuildRequestSchema, async (req, makeId, body) => {
  const agent = !!agentRunOf(req);
  if (agent && body.source === "canvas") throw new SiteHttpError(403, "an agent run may not build a site from the canvas; build from a description (build_site) or change sections with rebuild_site_section", { code: "agent_canvas_build" });
  const scope = requestStoreScope(req), make = siteMake(makeId, getStore(scope));
  let spec: SiteSpec, expectRev = body.expectRev, stored = false;
  if (body.source === "spec") {
    spec = body.spec;
    stored = make.rev > 0 && isStoredSiteSpec(make, effectiveSiteSpec(makeId, spec, "spec"));
    const problems = siteBuildInputProblems(spec);
    if (problems.length) {
      if (!stored) throw new SiteHttpError(422, problems.join("; "));
      if (expectRev !== undefined && expectRev !== make.rev) throw new SiteHttpError(409, `the site changed (now rev ${make.rev}); reload and try again`, { rev: make.rev });
      expectRev = make.rev;
    }
  } else {
    try { spec = siteSpecFromFrames({ title: body.title ?? make.title, frames: await readSiteFrames(make), palette: [], mode: readSitePlan(makeId).mode }); }
    catch (e) { if (e instanceof SiteFromCanvasError) throw new SiteHttpError(422, e.message); throw e; }
  }
  const authorized = itemsToAuthorize(makeId, stored ? revBindings(makeId, make.rev) : null, { added: specMediaUses(effectiveSiteSpec(makeId, spec, body.source)), kept: [] }, spec.fontItemIds);
  await checkSiteRunItems(req, authorized);
  if (agent) {
    if (body.expectRev === undefined) throw new SiteHttpError(409, `send expectRev, the rev you read (now rev ${make.rev}), to build this site`, { rev: make.rev, code: "expect_rev" });
    expectRev = body.expectRev;
  }
  return Response.json(await buildSiteRev(scope, makeId, spec, { expectRev, source: body.source, deps: { authorized }, agent }));
});
export const OPTIONS = scopedOptions(path);
