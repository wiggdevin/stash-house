import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope, requestContext,operatorAllowed, isRequestScopeError, requestScopeMessage, RequestScopeError } from "@/lib/auth/context";
/**
 * POST /api/agent/chat: ChatRequest in, NDJSON stream of ChatEvent out (application/x-ndjson). Owner: Agent-A.
 * Refusals before the run starts (bad input 400, unknown conversation 404, busy scope 409) answer with that status and
 * one NDJSON error event. A client disconnect (request.signal) or a cancelled stream kills the run.
 */
import { isStoreAccessError, storeAccessMessage } from "@stash/data";
import {privateRequestOrigin,readAuthConfig} from "@/lib/auth/config";
import { ChatRequestSchema, type ChatEvent } from "@stash/schema";
import { ChatRefused, runChat } from "@/agent-server/runner";
import { isJsonRequest, readCapped, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";

const MAX_BODY = 64 * 1024;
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
  if (!raw) return refused(413, `the body must be at most ${MAX_BODY} bytes`, "bad_input");
  let body: unknown = null;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    /* handled below */
  }
  const parsed = ChatRequestSchema.safeParse(body);
  if (!parsed.success) return refused(400, "bad chat request", "bad_input");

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
    events = runChat(scope, parsed.data, { apiBase:privateRequestOrigin(req), signal: stop.signal,sessionId:actor?.sessionId });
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
