import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope, requestContext,operatorAllowed, isRequestScopeError, requestScopeMessage, RequestScopeError } from "@/lib/auth/context";
/**
 * POST /api/agent/chat: ChatRequest in, NDJSON stream of ChatEvent out (application/x-ndjson). Owner: Agent-A.
 * Refusals before the run starts (bad input 400, unknown conversation 404, busy scope 409) answer with that status and
 * one NDJSON error event. A client disconnect (request.signal) or a cancelled stream kills the run.
 */
import { isStoreAccessError, storeAccessMessage } from "@stash/data";
import {privateRequestOrigin,readAuthConfig} from "@/lib/auth/config";
import { AGENT_MESSAGE_MAX, ChatRequestSchema, type ChatEvent } from "@stash/schema";
import { checkPoint } from "@/agent-server/point-mark";
import { assertOpenCanvas, ChatRefused, runChat } from "@/agent-server/runner";
import { FenceRefused, resolveFence } from "@/agent-server/fence";
import { isJsonRequest, readCapped, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

/** 4 bytes per UTF-8 character of the largest allowed message plus 64 KiB for the rest of the body. */
const MAX_BODY = AGENT_MESSAGE_MAX * 4 + 64 * 1024;
const HEADERS = {
  "content-type": "application/x-ndjson; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-accel-buffering": "no",
};
const line = (e: ChatEvent) => `${JSON.stringify(e)}\n`;
const refused = (status: number, message: string, code: Extract<ChatEvent, { type: "error" }>["code"]) =>
  new Response(line({ type: "error", message, code }), { status, headers: HEADERS });

async function POST(req: Request) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  if (!isJsonRequest(req)) return refused(415, "send the chat request as application/json", "bad_input");
  const raw = await readCapped(req, MAX_BODY);
  if (!raw) {
    return refused(
      413,
      `Message is too long (maximum ${AGENT_MESSAGE_MAX.toLocaleString("en-US")} characters; body at most ${MAX_BODY.toLocaleString("en-US")} bytes).`,
      "bad_input",
    );
  }
  let body: unknown = null;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    /* handled below */
  }
  const parsed = ChatRequestSchema.safeParse(body);
  if (!parsed.success) {
    if (parsed.error.issues.some(i => i.path[0] === "mark"))
      return refused(400, "Invalid point or box. Remove the mark and try again.", "bad_input");
    const tooLong = parsed.error.issues.some((i) => i.path[0] === "message" && i.code === "too_big");
    return refused(
      400,
      tooLong ? `Message must be at most ${AGENT_MESSAGE_MAX.toLocaleString("en-US")} characters.` : "bad chat request",
      "bad_input",
    );
  }

  // 1E: in open mode a canvas that is not registered is refused first, before the frame and mark checks below.
  if (readAuthConfig().mode !== "google") {
    try {
      assertOpenCanvas(requestStoreScope(req), parsed.data);
    } catch (e) {
      if (e instanceof ChatRefused) return new Response(line(e.event), { status: e.status, headers: HEADERS });
      if (isRequestScopeError(e)) return Response.json({ error: requestScopeMessage(e.status) }, { status: e.status });
      if (isStoreAccessError(e)) return Response.json({ error: storeAccessMessage(e.status) }, { status: e.status });
      throw e;
    }
  }

  // M17: a request with `parallel` gets its one frame checked on the canvas before admission; refused, nothing starts.
  let fenceFrameId: string | undefined;
  if (parsed.data.parallel) {
    try {
      fenceFrameId = await resolveFence(parsed.data);
    } catch (e) {
      if (e instanceof FenceRefused) return refused(e.status, e.message, e.status === 503 ? "agent_error" : "bad_input");
      throw e;
    }
  }

  const stop = new AbortController();
  const onAbort = () => stop.abort();
  // The client may already be gone (it disconnected while the body was read): no run then.
  if (req.signal.aborted) return refused(499, "the client went away", "stopped");
  req.signal.addEventListener("abort", onAbort, { once: true });
  let events: ReturnType<typeof runChat>;
  try {
    const cfg=readAuthConfig();
    const scope=requestStoreScope(req);
    const actor=cfg.mode==="google"?requestContext(req):null;
    if(actor&&(actor.credentialKind!=="session"||!operatorAllowed(scope)))throw new RequestScopeError(403);
    if (parsed.data.mark) {
      const problem = await checkPoint(scope, parsed.data, actor?.sessionId ?? null);
      if (problem || stop.signal.aborted) {
        req.signal.removeEventListener("abort", onAbort);
        return problem ? refused(400, problem, "bad_input") : refused(499, "the client went away", "stopped");
      }
    }
    events = runChat(scope, parsed.data, { apiBase:privateRequestOrigin(req), signal: stop.signal,sessionId:actor?.sessionId,fenceFrameId });
  } catch (e) {
    req.signal.removeEventListener("abort", onAbort);
    if (isRequestScopeError(e)) return Response.json({ error: requestScopeMessage(e.status) }, { status: e.status });
    if (isStoreAccessError(e)) return Response.json({ error: storeAccessMessage(e.status) }, { status: e.status });
    if (e instanceof ChatRefused) return new Response(line(e.event), { status: e.status, headers: HEADERS });
    console.warn("[agent] chat failed", e instanceof Error ? e.name : "");
    return refused(500, "the agent could not start", "agent_error");
  }
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Next flushes the headers with the first bytes. Leading JSON whitespace starts the first record.
      controller.enqueue(enc.encode(" "));
    },
    async pull(controller) {
      const r = await events.next();
      if (r.done) {
        req.signal.removeEventListener("abort", onAbort);
        controller.close();
      } else controller.enqueue(enc.encode(line(r.value)));
    },
    async cancel() {
      stop.abort();
      await events.return?.();
    },
  });
  return new Response(stream, { status: 200, headers: { ...HEADERS, "x-stash-conversation-id": events.conversationId } });
}

const scopedPOST = scopedRoute("/api/agent/chat", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/agent/chat");
