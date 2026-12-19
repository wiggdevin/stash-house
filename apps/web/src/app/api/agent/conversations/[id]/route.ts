import { z } from "zod";
import { ReceiptStore } from "@stash/data";
import { ChatEventSchema, parseScopeKey, scopeKey } from "@stash/schema";
import { cleanTitle } from "@stash/data/title";
import { conversationRefMap } from "@/agent-server/refs";
import { agentGlobals, agentStore } from "@/agent-server/state";
import { record } from "@/agent-server/telemetry";
import { apiRoute, notFound, parseJson, requestStoreScope, scopedOptions, storeOf } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/conversations/[id]", ID_RE = /^c_[0-9a-f]{32}$/;
type Ctx = { params: Promise<{ id: string }> };
const RenameSchema = z.object({ title: z.string().max(500).refine((t) => cleanTitle(t) !== "", "title is blank") }).strict();
const missing = () => notFound("conversation not found");
const badScope = () => Response.json({ error: "scope is required. Use ?scope=library or ?scope=canvas:<id>" }, { status: 400 });
const busy = (id: string) => [...agentGlobals().runs.values()].some((r) => r.conversationId === id)
  ? Response.json({ error: "the agent is still working in this conversation", code: "busy" }, { status: 409 }) : null;
const expectedScope = (req: Request) => { const s = parseScopeKey(new URL(req.url).searchParams.get("scope") ?? ""); return s ? scopeKey(s) : null; };
const ownRow = (req: Request, id: string, scope: string) => {
  const store = agentStore(requestStoreScope(req)), conversation = ID_RE.test(id) ? store.getConversation(id) : null;
  return conversation?.scope === scope ? { store, conversation } : null;
};

export const GET = apiRoute(path, "GET", async (req, { params }: Ctx) => {
  const { id } = await params, scope = expectedScope(req);
  if (!scope) return badScope();
  const row = ownRow(req, id, scope);
  if (!row) return missing();
  const live = [...agentGlobals().runs.values()].find((r) => r.conversationId === id && !r.closed);
  const owner = requestStoreScope(req);
  let receipts: ReceiptStore | null = null;
  const receiptStore = () => (receipts ??= new ReceiptStore(storeOf(req)));
  const messages = row.store.listMessages(id).filter((m) => m.id !== live?.replyId).map((m) =>
    m.events?.length
      ? {
          ...m,
          events: m.events.map((e) => {
            if (e.type === "generation") return { ...e, job: row.store.getJob(e.job.id) ?? e.job };
            if (e.type === "receipt") {
              const rec = receiptStore().get(e.receiptId);
              if (rec?.undoneAt) {
                const candidate = { ...e, undoable: false, undone: true };
                const parsed = ChatEventSchema.safeParse(candidate);
                return parsed.success ? parsed.data : { ...e, undoable: false };
              }
            }
            return e;
          }),
        }
      : m,
  );
  return Response.json({ conversation: row.conversation, run: record((log) => log.latest(id), owner.workspaceId), messages, refs: conversationRefMap(owner, messages) });
});
export const PATCH = apiRoute(path, "PATCH", async (req, { params }: Ctx) => {
  const { id } = await params, scope = expectedScope(req);
  if (!scope) return badScope();
  if (!ID_RE.test(id)) return missing();
  const body = await parseJson(req, RenameSchema);
  if (!body.ok) return body.res;
  const row = ownRow(req, id, scope);
  if (!row) return missing();
  return busy(id) ?? (row.store.renameConversation(id, body.data.title) ? Response.json({ conversation: row.store.getConversation(id) }) : missing());
});
export const DELETE = apiRoute(path, "DELETE", async (req, { params }: Ctx) => {
  const { id } = await params, scope = expectedScope(req);
  if (!scope) return badScope();
  const row = ownRow(req, id, scope);
  if (!row) return missing();
  return busy(id) ?? (row.store.deleteConversation(id) ? new Response(null, { status: 204 }) : missing());
});
export const OPTIONS = scopedOptions(path);
