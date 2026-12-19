import { z } from "zod";
import { agentRunOf, AgentHttpError, errorResponse } from "@/agent-server/errors";
import { agentGlobals, liveRun } from "@/agent-server/state";
import { apiRoute, parseJson, scopedOptions } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/loop/lock";
const BodySchema = z.union([z.strictObject({ action: z.literal("acquire") }), z.strictObject({ action: z.literal("release"), lease: z.string().regex(/^[0-9a-f]{32}$/) })]);

export const POST = apiRoute(path, "POST", async (req) => {
  try {
    if (process.env.STASH_AUTH_MODE === "google") throw new AgentHttpError(403, "a design loop is not available in this mode");
    const runId = agentRunOf(req), run = liveRun(runId), loop = run?.seat ? agentGlobals().loops.get(run.scope) : undefined;
    if (!run || !runId || !run.seat || !loop || loop.loopId !== run.seat.loopId) throw new AgentHttpError(403, "only a live seat of a running design loop may take the write turn");
    const body = await parseJson(req, BodySchema, 1024);
    if (!body.ok) return body.res;
    if (body.data.action === "release") return Response.json({ released: loop.lock.release(runId, body.data.lease) });
    const lease = await loop.lock.acquire(runId);
    if (!lease || !liveRun(runId) || req.signal.aborted) { if (lease) loop.lock.release(runId, lease); throw new AgentHttpError(409, "the canvas write turn did not come in time"); }
    return Response.json({ lease }, { headers: { "cache-control": "no-store" } });
  } catch (e) { return errorResponse(e); }
});
export const OPTIONS = scopedOptions(path);
