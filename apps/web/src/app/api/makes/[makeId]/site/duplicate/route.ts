import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST SiteDuplicateRequest `{}` (W2-5b, duplicate_site): copy the make's current rev into a new site make on the same
 * canvas, as that make's rev 1. The server picks the new frame id (state.frameId), so the make never names a frame the
 * caller cannot prove is new. Answers 201 SiteDuplicateResponse; 409 when the site has no built version or a file it
 * needs is missing, linked or over budget. An agent run copies only a make on its own canvas, and only while the run is
 * live: checked here and again once the source lock is held (403). Fenced in Google mode like the other site writes.
 * Owner: Maker-D.
 */
import { SiteDuplicateRequestSchema } from "@stash/schema";
import { agentRunOf, AgentHttpError } from "@/agent-server/errors";
import { liveRun } from "@/agent-server/state";
import { badInput, readJson } from "@/library/server/http";
import { siteRoute } from "@/maker/site/route-kit";
import { duplicateSiteRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";

/** The canvas an agent run may copy on and a check that the run is still live there; {} for a person's request. */
function runCanvas(req: Request): { canvasId?: string; live?: () => boolean } {
  const runId = agentRunOf(req);
  if (!runId) return {};
  const run = liveRun(runId);
  if (!run) throw new AgentHttpError(403, "this agent run is not live");
  if (!run.scope.startsWith("canvas:")) throw new AgentHttpError(403, "a site is copied only from a canvas chat");
  const scope = run.scope;
  return { canvasId: scope.slice("canvas:".length), live: () => liveRun(runId)?.scope === scope };
}

const POST = siteRoute(async (req, makeId) => {
  const parsed = SiteDuplicateRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  return Response.json(await duplicateSiteRev(requestStoreScope(req), makeId, runCanvas(req)), { status: 201 });
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/site/duplicate", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/site/duplicate");
