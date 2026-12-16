import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope, isRequestScopeError, requestScopeMessage } from "@/lib/auth/context";
/**
 * POST /api/agent/loop (Spec 2B): LoopRequest in, NDJSON stream of LoopEvent out. Open mode only. Refusals before the
 * loop starts (bad input 400, more than LOOP_SEATS_MAX seats 400, unknown canvas 404, busy canvas 409, missing model
 * 503) answer with that status and one NDJSON error event. The stream ends with one loop_done after the canvas is free.
 * A client disconnect or a cancelled stream stops the loop; POST /api/agent/loop/:id/stop does too. Owner: Agent-A.
 */
import { isStoreAccessError, storeAccessMessage } from "@stash/data";
import { privateRequestOrigin, readAuthConfig } from "@/lib/auth/config";
import { LoopRequestSchema, type LoopErrorCode, type LoopEvent } from "@stash/schema";
import { LoopRefused, startLoop } from "@/agent-server/loop";
import { isJsonRequest, readCapped, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

const MAX_BODY = 64 * 1024;
const HEADERS = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-accel-buffering": "no",
};
const line = (e: LoopEvent) => `${JSON.stringify(e)}\n`;
const refused = (status: number, message: string, code: LoopErrorCode) =>
  new Response(line({ type: "error", message, code }), { status, headers: HEADERS });

async function POST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  if (readAuthConfig().mode === "google") return refused(400, "a design loop is not available in this mode", "bad_input");
  if (!isJsonRequest(req)) return refused(415, "send the loop request as application/json", "bad_input");
  const raw = await readCapped(req, MAX_BODY);
  if (!raw) return refused(413, "the loop request is too large", "bad_input");
  let body: unknown = null;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    /* handled below */
  }
  const parsed = LoopRequestSchema.safeParse(body);
  if (!parsed.success) return refused(400, `bad loop request: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"} ${i.message}`).join("; ").slice(0, 300)}`, "bad_input");
  if (req.signal.aborted) return refused(499, "the client went away", "stopped");
  let loop: ReturnType<typeof startLoop>;
  try {
    loop = startLoop(requestStoreScope(req), parsed.data, { apiBase: privateRequestOrigin(req) });
  } catch (e) {
    if (e instanceof LoopRefused) return refused(e.status, e.message, e.code);
    if (isRequestScopeError(e)) return Response.json({ error: requestScopeMessage(e.status) }, { status: e.status });
    if (isStoreAccessError(e)) return Response.json({ error: storeAccessMessage(e.status) }, { status: e.status });
    console.warn("[agent] loop failed", e instanceof Error ? e.name : "");
    return refused(500, "the design loop could not start", "agent_error");
  }
  const onAbort = () => loop.stop();
  req.signal.addEventListener("abort", onAbort, { once: true });
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(" "));
    },
    async pull(controller) {
      const r = await loop.events.next();
      if (r.done) {
        req.signal.removeEventListener("abort", onAbort);
        controller.close();
      } else controller.enqueue(enc.encode(line(r.value)));
    },
    cancel() {
      loop.stop();
    },
  });
  return new Response(stream, { status: 200, headers: { ...HEADERS, "x-stash-loop-id": loop.loopId } });
}

const scopedPOST = scopedRoute("/api/agent/loop", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/loop");
