import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestContext, RequestScopeError } from "@/lib/auth/context";
/**
 * GET /api/agent/history?threadId=: the stash MCP server's get_canvas_history (Spec 1B). Only a live chat run with the
 * tool may call it. The user, the canvas and the current chat come from the run, never from the request: the answer is
 * the caller's own other chats on the run's canvas, requests clipped to 200 characters, plus build facts
 * (agent-server/awareness.ts). The MCP server marks it untrusted. Owner: Agent-A.
 */
import { agentRunOf, AgentHttpError, errorResponse } from "@/agent-server/errors";
import { canvasHistory } from "@/agent-server/awareness";
import { readAuthConfig } from "@/lib/auth/config";
import { liveRun, liveRunForContext } from "@/agent-server/state";
import { badInput, guarded, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

async function handleGET(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    const run = liveRun(agentRunOf(req));
    if (!run) {
      if (readAuthConfig().mode === "google") throw new RequestScopeError(403);
      throw new AgentHttpError(403, "only a live agent run may read chat history");
    }
    if (readAuthConfig().mode === "google") {
      const actor = requestContext(req);
      if (actor.credentialKind !== "run" || liveRunForContext(actor) !== run) throw new RequestScopeError(403);
    }
    if (!run.tools?.has("get_canvas_history")) throw new AgentHttpError(403, "this run has no get_canvas_history tool");
    const canvasId = run.scope.startsWith("canvas:") ? run.scope.slice("canvas:".length) : null;
    if (!canvasId) throw new AgentHttpError(403, "get_canvas_history works only in a canvas chat");
    const params = new URL(req.url).searchParams;
    if ([...params.keys()].some((k) => k !== "threadId") || params.getAll("threadId").length > 1) return badInput("only threadId is accepted");
    const threadId = params.get("threadId") ?? undefined;
    if (threadId !== undefined && !/^c_[0-9a-f]{32}$/.test(threadId)) return badInput("threadId must be a chat id");
    const out = canvasHistory(run.storeScope, canvasId, run.conversationId, run.canvasSnap ?? null, threadId);
    return Response.json(out, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}

const GET = guarded(handleGET);
const scopedGET = scopedRoute("/api/agent/history", "GET", GET);
export { scopedGET as GET };

export const OPTIONS = scopedOptions("/api/agent/history");
