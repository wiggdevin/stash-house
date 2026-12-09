import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET /api/agent/conversations/:id: ConversationResponse (messages oldest first).
 * DELETE removes it and its messages: 204 with no body (the brief; schema comment says { deleted: true }). Owner: Agent-A.
 */
import { agentGlobals, agentStore } from "@/agent-server/state";
import { notFound, rejectForeignCaller, guarded } from "@/library/server/http";

export const dynamic = "force-dynamic";

const ID_RE = /^c_[0-9a-f]{32}$/;
type Ctx = { params: Promise<{ id: string }> };

async function handleGET(req: Request, { params }: Ctx) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const { id } = await params;
  const store = agentStore(requestStoreScope(req));
  const conversation = ID_RE.test(id) ? store.getConversation(id) : null;
  if (!conversation) return notFound("conversation not found");
  // A reply is stored when its run ends; jobs often finish later. Replay each generation event with the job's state now.
  const messages = store.listMessages(id).map((m) =>
    m.events?.length
      ? { ...m, events: m.events.map((e) => (e.type === "generation" ? { ...e, job: store.getJob(e.job.id) ?? e.job } : e)) }
      : m,
  );
  return Response.json({ conversation, messages });
}

async function handleDELETE(req: Request, { params }: Ctx) {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const { id } = await params;
  if (!ID_RE.test(id)) return notFound("conversation not found");
  if ([...agentGlobals().runs.values()].some((r) => r.conversationId === id))
    return Response.json({ error: "the agent is still working in this conversation", code: "busy" }, { status: 409 });
  if (!agentStore(requestStoreScope(req)).deleteConversation(id)) return notFound("conversation not found");
  return new Response(null, { status: 204 });
}

const GET = guarded(handleGET);
const DELETE = guarded(handleDELETE);

const scopedGET = scopedRoute("/api/agent/conversations/[id]", "GET", GET);
export { scopedGET as GET };

const scopedDELETE = scopedRoute("/api/agent/conversations/[id]", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/agent/conversations/[id]");
