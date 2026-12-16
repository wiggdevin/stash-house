import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
/**
 * POST /api/agent/loop/lock (Spec 2B): the canvas write turn of a design loop seat. Only a live seat run of a running
 * loop may call it (x-stash-agent-run). Body { action: "acquire" } answers { lease } once the turn is the seat's (or 409
 * after LOOP_LOCK_WAIT_MS); { action: "release", lease } gives it back. The MCP server takes it around every site write.
 */
import { z } from "zod";
import { agentRunOf, AgentHttpError, errorResponse } from "@/agent-server/errors";
import { agentGlobals, liveRun } from "@/agent-server/state";
import { badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

const BodySchema = z.union([
  z.strictObject({ action: z.literal("acquire") }),
  z.strictObject({ action: z.literal("release"), lease: z.string().regex(/^[0-9a-f]{32}$/) }),
]);

async function handlePOST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  try {
    if (process.env.STASH_AUTH_MODE === "google") throw new AgentHttpError(403, "a design loop is not available in this mode");
    const runId = agentRunOf(req);
    const run = liveRun(runId);
    const loop = run?.seat ? agentGlobals().loops.get(run.scope) : undefined;
    if (!run || !runId || !run.seat || !loop || loop.loopId !== run.seat.loopId) throw new AgentHttpError(403, "only a live seat of a running design loop may take the write turn");
    const parsed = BodySchema.safeParse(await readJson(req, 1024));
    if (!parsed.success) return badInput(parsed.error.issues);
    if (parsed.data.action === "release") return Response.json({ released: loop.lock.release(runId, parsed.data.lease) });
    const lease = await loop.lock.acquire(runId);
    if (!lease || !liveRun(runId) || req.signal.aborted) {
      // A turn granted to a seat run that ended meanwhile (its cleanup drop came first) or to a caller that went away
      // would hold the canvas until the TTL or the run's end: give it back now.
      if (lease) loop.lock.release(runId, lease);
      throw new AgentHttpError(409, "the canvas write turn did not come in time");
    }
    return Response.json({ lease }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return errorResponse(e);
  }
}

const POST = guarded(handlePOST);
const scopedPOST = scopedRoute("/api/agent/loop/lock", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/loop/lock");
