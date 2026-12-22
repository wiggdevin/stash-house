import { AGENT_ATTACHMENTS_MAX, AGENT_MESSAGE_MAX, ChatRequestSchema } from "@stash/schema";
import { checkPoint } from "@/agent-server/point-mark";
import { assertOpenCanvas, ChatRefused, runChat } from "@/agent-server/runner";
import { FenceRefused, resolveFence } from "@/agent-server/fence";
import { privateRequestOrigin, readAuthConfig } from "@/lib/auth/config";
import { operatorAllowed, requestContext, requestStoreScope, RequestScopeError } from "@/lib/auth/context";
import { NDJSON_HEADERS, ndjsonLine, ndjsonRefused, ndjsonStream, scopedOptions, scopedRoute, scopeOrStoreError } from "@/lib/api-kit";
import { isJsonRequest, readCapped, rejectForeignCaller } from "@/library/server/http";

export const dynamic = "force-dynamic";
const path = "/api/agent/chat", MAX_BODY = AGENT_MESSAGE_MAX * 4 + 64 * 1024;
const refusedEvent = (e: ChatRefused) => new Response(ndjsonLine(e.event), { status: e.status, headers: NDJSON_HEADERS });

export const POST = scopedRoute(path, "POST", async (req: Request) => {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  if (!isJsonRequest(req)) return ndjsonRefused(415, "send the chat request as application/json", "bad_input");
  const raw = await readCapped(req, MAX_BODY);
  if (!raw) return ndjsonRefused(413, `Message is too long (maximum ${AGENT_MESSAGE_MAX.toLocaleString("en-US")} characters; body at most ${MAX_BODY.toLocaleString("en-US")} bytes).`, "bad_input");
  let body: unknown = null;
  try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { /* handled below */ }
  const parsed = ChatRequestSchema.safeParse(body);
  if (!parsed.success) {
    if (parsed.error.issues.some((i) => i.path[0] === "mark")) return ndjsonRefused(400, "Invalid point or box. Remove the mark and try again.", "bad_input");
    const tooLong = parsed.error.issues.some((i) => i.path[0] === "message" && i.code === "too_big");
    const attach = parsed.error.issues.find((i) => i.path[0] === "attachments");
    const message = tooLong ? `Message must be at most ${AGENT_MESSAGE_MAX.toLocaleString("en-US")} characters.`
      : attach?.code === "too_big" ? `A message can carry at most ${AGENT_ATTACHMENTS_MAX} images.`
      : attach ? (attach.code === "custom" ? "The same image is attached twice." : "An attached image is not valid. Add it again.")
      : "bad chat request";
    return ndjsonRefused(400, message, "bad_input");
  }
  const isGoogle = readAuthConfig().mode === "google";
  if (!isGoogle) {
    try { assertOpenCanvas(requestStoreScope(req), parsed.data); }
    catch (e) { if (e instanceof ChatRefused) return refusedEvent(e); const err = scopeOrStoreError(e); if (err) return err; throw e; }
  }
  let fenceFrameId: string | undefined;
  if (parsed.data.parallel) {
    try { fenceFrameId = await resolveFence(parsed.data); }
    catch (e) { if (e instanceof FenceRefused) return ndjsonRefused(e.status, e.message, e.status === 503 ? "agent_error" : "bad_input"); throw e; }
  }
  if (req.signal.aborted) return ndjsonRefused(499, "the client went away", "stopped");
  const stop = new AbortController(), onAbort = () => stop.abort();
  req.signal.addEventListener("abort", onAbort, { once: true });
  let events: ReturnType<typeof runChat>;
  try {
    const scope = requestStoreScope(req), actor = isGoogle ? requestContext(req) : null;
    if (actor && (actor.credentialKind !== "session" || !operatorAllowed(scope))) throw new RequestScopeError(403);
    if (parsed.data.mark) {
      const problem = await checkPoint(scope, parsed.data, actor?.sessionId ?? null);
      if (problem || stop.signal.aborted) {
        req.signal.removeEventListener("abort", onAbort);
        return problem ? ndjsonRefused(400, problem, "bad_input") : ndjsonRefused(499, "the client went away", "stopped");
      }
    }
    events = runChat(scope, parsed.data, { apiBase: privateRequestOrigin(req), signal: stop.signal, sessionId: actor?.sessionId, fenceFrameId });
  } catch (e) {
    req.signal.removeEventListener("abort", onAbort);
    const err = scopeOrStoreError(e);
    if (err) return err;
    if (e instanceof ChatRefused) return refusedEvent(e);
    console.warn("[agent] chat failed", e instanceof Error ? e.name : "");
    return ndjsonRefused(500, "the agent could not start", "agent_error");
  }
  req.signal.removeEventListener("abort", onAbort);
  return ndjsonStream(req, events, () => { stop.abort(); void events.return?.(); }, { prime: true, headers: { "x-stash-conversation-id": events.conversationId } });
});
export const OPTIONS = scopedOptions(path);
