/**
 * Shared wrapper for the site API routes (Maker-D): caller check first, make id check, then the handler; refusals
 * (SiteHttpError, AgentHttpError, canvas peer failures) answer JSON with their status.
 */
import { WritePathError } from "@stash/data";
import { MakeIdSchema } from "@stash/schema";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { agentRunOf, AgentHttpError, errorResponse } from "@/agent-server/errors";
import { checkRunSources, refusePlaceholders } from "@/agent-server/jobs";
import { liveRun } from "@/agent-server/state";
import { guarded, notFound, rejectForeignCaller } from "@/library/server/http";
import { siteReviews } from "./review";
import { SiteHttpError } from "./service";

export type SiteCtx = { params: Promise<{ makeId: string }> };

export function siteRoute(handler: (req: Request, makeId: string) => Promise<Response>): (req: Request, ctx: SiteCtx) => Promise<Response> {
  return guarded(async (req: Request, ctx: SiteCtx) => {
    const denied = rejectForeignCaller(req);
    if (denied) return denied;
    const { makeId } = await ctx.params;
    if (!MakeIdSchema.safeParse(makeId).success) return notFound("make not found");
    try {
      const response = await handler(req, makeId);
      if (response.ok && req.method === "POST" && /\/site\/(build|change|section)\/?$/.test(new URL(req.url).pathname)) {
        const run = liveRun(agentRunOf(req));
        if (run) {
          const { state, unchanged } = await response.clone().json();
          if (!unchanged && state.makeId === makeId && run.scope === "canvas:" + state.canvasId)
            siteReviews(run).frames.set(state.frameId, { makeId, rev: state.rev });
        }
      }
      return response;
    } catch (e) {
      if (e instanceof SiteHttpError) return Response.json({ error: e.message, ...e.extra }, { status: e.status });
      if (e instanceof AgentHttpError) return errorResponse(e);
      if (e instanceof CanvasPeerError) return Response.json({ error: `the canvas could not be read: ${e.message}` }, { status: 503 });
      if (e instanceof WritePathError) return notFound("make not found");
      throw e;
    }
  });
}

/**
 * An agent run (x-stash-agent-run) may put only items from its allowed set into a site: the user's selection, the
 * canvas, the context board, its own results, and library items it found with search_library. A header naming a run that is not live is refused.
 */
export async function checkSiteRunItems(req: Request, itemIds: readonly string[]): Promise<void> {
  const runId = agentRunOf(req);
  if (!runId) return;
  const run = liveRun(runId);
  if (!run) throw new AgentHttpError(403, "this agent run is not live");
  refusePlaceholders(run, itemIds);
  // Library items this run found with search_library count too (dock intent decision 6), on a fresh canvas as well.
  const rest = [...new Set(itemIds)].filter((id) => !run.siteSourceItemIds?.has(id));
  if (rest.length) await checkRunSources(run, rest.map((itemId) => ({ itemId })));
}
