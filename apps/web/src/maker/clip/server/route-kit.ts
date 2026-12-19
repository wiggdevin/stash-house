import { MakeRevConflict } from "@stash/data";
import type { ClipTimeline } from "@stash/schema";
import { AgentHttpError, agentRunOf, errorResponse } from "@/agent-server/errors";
import { checkRunSources } from "@/agent-server/jobs";
import { liveRun, type LiveRun } from "@/agent-server/state";
import { guarded, rejectForeignCaller, safeDecode } from "@/library/server/http";

export function agentRun(req: Request): LiveRun | null {
  const id = agentRunOf(req);
  if (!id) return null;
  const run = liveRun(id);
  if (!run) throw new AgentHttpError(403, "this agent run is not live");
  return run;
}

export const timelineItemIds = (t: ClipTimeline) => [
  ...t.segments.map((s) => ({ itemId: s.itemId })),
  ...t.overlays.flatMap((o) => (o.fontItemId ? [{ itemId: o.fontItemId }] : [])),
];

export async function checkAgentSources(run: LiveRun | null, ids: readonly { itemId: string }[]): Promise<void> {
  if (run && ids.length) await checkRunSources(run, ids);
}

export function clipRoute(handler: (req: Request, makeId: string) => Promise<Response>) {
  return guarded(async (req: Request, ctx: { params: Promise<{ makeId: string }> }) => {
    const denied = rejectForeignCaller(req);
    if (denied) return denied;
    try { return await handler(req, safeDecode((await ctx.params).makeId)); }
    catch (e) {
      if (e instanceof MakeRevConflict) return Response.json({ error: "the clip changed since you loaded it; reload to continue", rev: e.current }, { status: 409 });
      return errorResponse(e);
    }
  });
}
