import { canvasHistory } from "@/agent-server/awareness";
import { AgentHttpError, errorResponse } from "@/agent-server/errors";
import { apiRoute, assertGoogleRun, badInput, requireLiveRun, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/history";
export const GET = apiRoute(path, "GET", (req) => {
  try {
    const { run, isGoogle } = requireLiveRun(req, "only a live agent run may read chat history");
    if (isGoogle) assertGoogleRun(req, run);
    if (!run.tools?.has("get_canvas_history")) throw new AgentHttpError(403, "this run has no get_canvas_history tool");
    const canvasId = run.scope.startsWith("canvas:") ? run.scope.slice("canvas:".length) : null;
    if (!canvasId) throw new AgentHttpError(403, "get_canvas_history works only in a canvas chat");
    const params = new URL(req.url).searchParams;
    if ([...params.keys()].some((k) => k !== "threadId") || params.getAll("threadId").length > 1) return badInput("only threadId is accepted");
    const threadId = params.get("threadId") ?? undefined;
    if (threadId !== undefined && !/^c_[0-9a-f]{32}$/.test(threadId)) return badInput("threadId must be a chat id");
    return Response.json(canvasHistory(run.storeScope, canvasId, run.conversationId, run.canvasSnap ?? null, threadId), { headers: { "cache-control": "no-store" } });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
