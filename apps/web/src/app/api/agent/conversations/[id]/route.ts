import { record } from "@/agent-server/telemetry";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/agent/conversations/:id: ConversationResponse (messages oldest first, `refs` the conversation's numbers).
 * PATCH {title} renames it: { conversation } (W1-C; exactly the checks DELETE has, 409 busy included).
 * DELETE removes it and its messages: 204 with no body (the brief; schema comment says { deleted: true }). Owner: Agent-A.
 * Scope (W1-C fix batches 1 and 2): GET, PATCH and DELETE take `?scope=<scopeKey>` like the list route; a missing or
 * invalid scope is 400. A thread of another scope answers the same 404 as a missing one and stays unchanged. This keeps a history
 * action on the canvas it came from (scope integrity inside one actor); it is not a per-canvas permission.
 */
import { z } from "zod";
import { parseScopeKey, scopeKey } from "@stash/schema";
import { cleanTitle } from "@stash/data/title";
import { agentGlobals, agentStore } from "@/agent-server/state";
import { conversationRefMap } from "@/agent-server/refs";
import { badInput, notFound, readJson, rejectForeignCaller, guarded } from "@/library/server/http";

export const dynamic = "force-dynamic";

const ID_RE = /^c_[0-9a-f]{32}$/;
/** 500 bounds what is read; the shared cleaner makes the title (one line, 80 characters) and a blank one is refused. */
const RenameSchema = z.object({ title: z.string().max(500).refine((t) => cleanTitle(t) !== "", "title is blank") }).strict();
type Ctx = { params: Promise<{ id: string }> };
const missing = () => notFound("conversation not found");
const badScope = () => Response.json({ error: "scope is required. Use ?scope=library or ?scope=canvas:<id>" }, { status: 400 });
/** PATCH and DELETE refuse a thread a run still works in. Asked only for a row the caller may see, right before the write. */
const busy = (id: string) =>
  [...agentGlobals().runs.values()].some((r) => r.conversationId === id)
    ? Response.json({ error: "the agent is still working in this conversation", code: "busy" }, { status: 409 })
    : null;

/** The `scope` query as a scope key, or null when it is missing or invalid. */
function expectedScope(req: Request): string | null {
  const scope = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? "");
  return scope ? scopeKey(scope) : null;
}
/** The caller's row with this id in this scope; anything else is the plain 404. */
function ownRow(req: Request, id: string, scope: string) {
  const store = agentStore(requestStoreScope(req));
  const conversation = ID_RE.test(id) ? store.getConversation(id) : null;
  return conversation && conversation.scope === scope ? { store, conversation } : null;
}

async function handleGET(req: Request, { params }: Ctx) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const { id } = await params;
  const scope = expectedScope(req);
  if (!scope) return badScope();
  const row = ownRow(req, id, scope);
  if (!row) return missing();
  const { store, conversation } = row;
  const live = [...agentGlobals().runs.values()].find((r) => r.conversationId === id && !r.closed);
  // Hide a live checkpoint from history. After a restart it will show as an interrupted reply.
  const messages = store.listMessages(id).filter((m) => m.id !== live?.replyId).map((m) =>
    m.events?.length
      ? { ...m, events: m.events.map((e) => (e.type === "generation" ? { ...e, job: store.getJob(e.job.id) ?? e.job } : e)) }
      : m,
  );
  // The reference numbers the chat shows, from the same job snapshot the runner resolves them with (agent-refs.ts).
  const run = record(log => log.latest(id),requestStoreScope(req).workspaceId);
  return Response.json({ conversation, run, messages, refs: conversationRefMap(requestStoreScope(req), messages) });
}

async function handlePATCH(req: Request, { params }: Ctx) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const { id } = await params;
  const scope = expectedScope(req);
  if (!scope) return badScope();
  if (!ID_RE.test(id)) return missing();
  // Body first: a run can start while it is read, so busy is asked only after the last await.
  const parsed = RenameSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const row = ownRow(req, id, scope);
  if (!row) return missing();
  const running = busy(id);
  if (running) return running;
  const conversation = row.store.renameConversation(id, parsed.data.title);
  if (!conversation) return missing();
  return Response.json({ conversation });
}

async function handleDELETE(req: Request, { params }: Ctx) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const { id } = await params;
  const scope = expectedScope(req);
  if (!scope) return badScope();
  const row = ownRow(req, id, scope);
  if (!row) return missing();
  const running = busy(id);
  if (running) return running;
  if (!row.store.deleteConversation(id)) return missing();
  return new Response(null, { status: 204 });
}

const GET = guarded(handleGET);
const PATCH = guarded(handlePATCH);
const DELETE = guarded(handleDELETE);

const scopedGET = scopedRoute("/api/agent/conversations/[id]", "GET", GET);
export { scopedGET as GET };

const scopedPATCH = scopedRoute("/api/agent/conversations/[id]", "PATCH", PATCH);
export { scopedPATCH as PATCH };

const scopedDELETE = scopedRoute("/api/agent/conversations/[id]", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/agent/conversations/[id]");
