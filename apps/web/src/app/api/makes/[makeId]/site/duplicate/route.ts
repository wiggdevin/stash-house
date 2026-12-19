import { SiteDuplicateRequestSchema } from "@stash/schema";
import { agentRunOf, AgentHttpError } from "@/agent-server/errors";
import { liveRun } from "@/agent-server/state";
import { requestStoreScope, scopedOptions, siteJsonRoute } from "@/lib/api-kit";
import { duplicateSiteRev } from "@/maker/site/service";

export const dynamic = "force-dynamic";
const path = "/api/makes/[makeId]/site/duplicate";
function runCanvas(req: Request): { canvasId?: string; live?: () => boolean } {
  const runId = agentRunOf(req);
  if (!runId) return {};
  const run = liveRun(runId);
  if (!run) throw new AgentHttpError(403, "this agent run is not live");
  if (!run.scope.startsWith("canvas:")) throw new AgentHttpError(403, "a site is copied only from a canvas chat");
  const scope = run.scope;
  return { canvasId: scope.slice("canvas:".length), live: () => liveRun(runId)?.scope === scope };
}
export const POST = siteJsonRoute(path, SiteDuplicateRequestSchema, async (req, makeId) =>
  Response.json(await duplicateSiteRev(requestStoreScope(req), makeId, runCanvas(req)), { status: 201 }),
);
export const OPTIONS = scopedOptions(path);
