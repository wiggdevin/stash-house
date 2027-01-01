import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  AgentContextSchema, ChatEventSchema, GenJobSchema, GenerationProvenanceSchema, RightsSchema,
  isFinalGenStatus, readStoredEvents, type AgentContext, type ChatEvent, type ChatMessage,
  type Conversation, type GenJob, type GenerationProvenance, type GenProvider, type StoreScope,
} from "@stash/schema";
import { GENERATION_APPROVAL_KEY_SQL } from "./generation-approval";
import { runInTransaction, type IdentityStore, type Store } from "./store";
import { randomAuthToken, SESSION_IDLE_MS, isBoundOperator } from "./auth";
import { cleanTitle } from "./title";
import { nowIso, sha256, uid } from "./util";

type Row = Record<string, unknown>;
const storedTitle = (title: string) => cleanTitle(title) || "Conversation";
const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_SESSION_RE = /^([a-z0-9][a-z0-9.-]{0,39})\|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const EventsSchema = z.array(ChatEventSchema).refine((es) => es.every((e) => e.type !== "tool_other"), "tool_other is read-only");
const FollowContextSchema = z.object({ boardId: z.string().nullable(), state: z.string().nullable(), origin: z.union([z.literal("server"), z.templateLiteral(["agent:", z.string()])]), sourceRights: z.array(RightsSchema) });
export type GenerationFollowContext = z.infer<typeof FollowContextSchema>;
const toConv = (r: Row): Conversation => ({ id: r.id as string, scope: r.scope as string, title: r.title as string, createdAt: r.created_at as string, updatedAt: r.updated_at as string });
const OWN_CONV = "agent_conversations WHERE workspace_id = :workspace AND user_id = :actor";
const OWN_JOB = "generation_jobs WHERE workspace_id = :workspace AND requester_id = :actor";
const OWN_W = "workspace_id = :workspace AND user_id = :actor";
const REQ_W = "workspace_id = :workspace AND requester_id = :actor";

export class AgentStore {
  constructor(readonly store: Store) {}
  createConversation(scope: string, title: string): Conversation {
    const now = nowIso(), id = uid("c"), clean = storedTitle(title);
    this.store.prepare("INSERT INTO agent_conversations (workspace_id, user_id, id, scope, title, claude_session, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, ?, NULL, ?, ?)").run(id, scope, clean, now, now);
    return { id, scope, title: clean, createdAt: now, updatedAt: now };
  }
  getConversation(id: string): Conversation | null { const r = this.store.prepare(`SELECT * FROM ${OWN_CONV} AND id = ?`).get(id) as Row | undefined; return r ? toConv(r) : null; }
  listConversations(scope: string, limit = 50): Conversation[] {
    return (this.store.prepare(`SELECT * FROM ${OWN_CONV} AND scope = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(scope, Math.max(1, Math.min(200, Math.floor(limit)))) as Row[]).map(toConv);
  }
  renameConversation(id: string, title: string): Conversation | null {
    this.store.prepare(`UPDATE agent_conversations SET title = ? WHERE ${OWN_W} AND id = ?`).run(storedTitle(title), id);
    return this.getConversation(id);
  }
  deleteConversation(id: string): boolean { return Number(this.store.prepare(`DELETE FROM ${OWN_CONV} AND id = ?`).run(id).changes) > 0; }
  private rawSession(id: string): unknown { return (this.store.prepare(`SELECT claude_session FROM ${OWN_CONV} AND id = ?`).get(id) as Row | undefined)?.claude_session; }
  private writeSession(id: string, value: string | null): void { this.store.prepare(`UPDATE agent_conversations SET claude_session = ? WHERE ${OWN_W} AND id = ?`).run(value, id); }
  claudeSession(id: string): string | null { const s = this.rawSession(id); return typeof s === "string" && SESSION_RE.test(s) ? s : null; }
  setClaudeSession(id: string, sid: string | null): void { if (sid !== null && !SESSION_RE.test(sid)) throw new Error("invalid claude session id"); this.writeSession(id, sid); }
  agentSession(id: string): { model: string | null; sessionId: string } | null {
    const s = this.rawSession(id);
    if (typeof s !== "string") return null;
    if (SESSION_RE.test(s)) return { model: null, sessionId: s };
    const m = AGENT_SESSION_RE.exec(s);
    return m ? { model: m[1]!, sessionId: m[2]! } : null;
  }
  setAgentSession(id: string, model: string, sid: string | null): void {
    if (sid === null) return this.writeSession(id, null);
    const value = `${model}|${sid}`;
    if (!AGENT_SESSION_RE.test(value)) throw new Error("invalid agent session");
    this.writeSession(id, value);
  }
  appendMessage(m: { conversationId: string; role: "user" | "assistant"; text: string; events?: ChatEvent[]; context?: AgentContext | null }): ChatMessage {
    const events = EventsSchema.parse(m.events ?? []), parsed = m.context == null ? null : AgentContextSchema.parse(m.context);
    const context = parsed && "visible" in parsed ? (({ visible: _v, ...rest }) => rest)(parsed) : parsed;
    const id = uid("m"), now = nowIso();
    this.store.transaction(() => {
      if (Number(this.store.prepare("INSERT INTO agent_messages (workspace_id, user_id, id, conversation_id, role, text, events, context, created_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, m.conversationId, m.role, m.text, JSON.stringify(events), context ? JSON.stringify(context) : null, now).changes) !== 1) throw new Error("message not stored");
      this.store.prepare(`UPDATE agent_conversations SET updated_at = ? WHERE ${OWN_W} AND id = ?`).run(now, m.conversationId);
    });
    return { id, conversationId: m.conversationId, role: m.role, text: m.text, events, context, createdAt: now };
  }
  updateReply(conversationId: string, id: string, text: string, events: ChatEvent[]): void {
    if (Number(this.store.prepare(`UPDATE agent_messages SET text = ?, events = ? WHERE ${OWN_W} AND conversation_id = ? AND id = ? AND role = 'assistant'`).run(text, JSON.stringify(EventsSchema.parse(events)), conversationId, id).changes) !== 1)
      throw new Error("reply not stored");
  }
  listMessages(conversationId: string): ChatMessage[] {
    return (this.store.prepare(`SELECT * FROM agent_messages WHERE ${OWN_W} AND conversation_id = ? ORDER BY created_at ASC, rowid ASC`).all(conversationId) as Row[]).map((r) => ({
      id: r.id as string, conversationId: r.conversation_id as string, role: r.role as "user" | "assistant", text: r.text as string,
      events: readStoredEvents(JSON.parse(r.events as string)), context: r.context == null ? null : AgentContextSchema.parse(JSON.parse(r.context as string)), createdAt: r.created_at as string,
    }));
  }
  putJob(job: GenJob): GenJob {
    const j = GenJobSchema.parse(job);
    if (this.store.prepare("SELECT 1 FROM generation_spend WHERE workspace_id=:workspace AND job_id=? AND requester_id<>:actor").get(j.id)) throw new Error("job belongs to another actor");
    const existing = this.store.prepare("SELECT requester_id, canvas_id, json FROM generation_jobs WHERE workspace_id=:workspace AND id=?").get(j.id) as Row | undefined;
    if (existing && existing.requester_id !== this.store.scope.userId) throw new Error("job belongs to another actor");
    const prev = existing ? (() => { try { return GenJobSchema.safeParse(JSON.parse(String(existing.json))); } catch { return null; } })() : null;
    if (j.canvasId && (!existing || existing.canvas_id !== j.canvasId)) this.store.assertCanvasReference(j.canvasId);
    const existingSources = new Set(prev?.success ? prev.data.sources.map((s) => s.itemId) : []);
    for (const s of j.sources) if (!existing || !existingSources.has(s.itemId)) this.store.assertItemReference(s.itemId);
    if (!this.store.prepare(`INSERT INTO generation_jobs (workspace_id, requester_id, id, status, item_id, canvas_id, json, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, id) DO UPDATE SET status = excluded.status, item_id = excluded.item_id, canvas_id = excluded.canvas_id, json = excluded.json, updated_at = excluded.updated_at WHERE requester_id = :actor`)
      .run(j.id, j.status, j.itemId, j.canvasId ?? null, JSON.stringify(j), j.createdAt, j.updatedAt).changes) throw new Error("job belongs to another actor");
    return j;
  }
  requireGenerationFollow(): void { this.store.prepare(`SELECT 1 FROM generation_follow WHERE ${REQ_W} LIMIT 1`).get(); }
  putFollowContext(id: string, ctx: GenerationFollowContext): void { this.store.prepare("INSERT INTO generation_follow (workspace_id,requester_id,job_id,context_json) VALUES (:workspace,:actor,?,?)").run(id, JSON.stringify(FollowContextSchema.parse(ctx))); }
  getFollowContext(id: string): GenerationFollowContext | null {
    const r = this.store.prepare(`SELECT context_json FROM generation_follow WHERE ${REQ_W} AND job_id=?`).get(id);
    return r ? FollowContextSchema.parse(JSON.parse(String(r.context_json))) : null;
  }
  getJob(id: string): GenJob | null { const r = this.store.prepare(`SELECT json FROM ${OWN_JOB} AND id = ?`).get(id) as Row | undefined; return r ? GenJobSchema.parse(JSON.parse(r.json as string)) : null; }
  findJobByApprovalKey(key: string): GenJob | null {
    const r = this.store.prepare(`SELECT json FROM ${OWN_JOB} AND ${GENERATION_APPROVAL_KEY_SQL} IS NOT NULL AND ${GENERATION_APPROVAL_KEY_SQL} = ? ORDER BY created_at ASC LIMIT 1`).get(key) as Row | undefined;
    return r ? GenJobSchema.parse(JSON.parse(r.json as string)) : null;
  }
  listGeneratedItemsSince(since: string): { itemId: string; createdAt: string; generation: GenerationProvenance }[] {
    return (this.store.prepare("SELECT id, json, created_at FROM items WHERE workspace_id = :workspace AND created_at >= ? ORDER BY created_at ASC, id ASC").all(since) as Row[]).flatMap((r) => {
      try { const g = GenerationProvenanceSchema.safeParse((JSON.parse(r.json as string) as { provenance?: { generation?: unknown } } | null)?.provenance?.generation); return g.success ? [{ itemId: r.id as string, createdAt: r.created_at as string, generation: g.data }] : []; }
      catch { return []; }
    });
  }
  approvalKeyInOtherConversation(conversationId: string, keys: readonly string[]): boolean {
    const q = this.store.prepare(`SELECT 1 FROM agent_messages WHERE ${OWN_W} AND conversation_id <> ? AND instr(events, ?) > 0 LIMIT 1`);
    return keys.some((k) => !!q.get(conversationId, JSON.stringify(k)));
  }
  listOpenJobs(): GenJob[] {
    return (this.store.prepare(`SELECT json FROM ${OWN_JOB} AND status IN ('initiated', 'in_progress') ORDER BY created_at ASC`).all() as Row[]).flatMap((r) => {
      try { const j = GenJobSchema.safeParse(JSON.parse(r.json as string)); return j.success && !isFinalGenStatus(j.data.status) ? [j.data] : []; }
      catch { return []; }
    });
  }
  recordSpend(jobId: string, provider: GenProvider, credits: number, day: string): void {
    if (this.store.prepare("SELECT 1 FROM generation_jobs WHERE workspace_id=:workspace AND id=? AND requester_id<>:actor").get(jobId)) throw new Error("job belongs to another actor");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("day must be YYYY-MM-DD");
    if (!Number.isFinite(credits) || credits < 0) throw new Error("credits must be a finite number >= 0");
    this.store.prepare("INSERT INTO generation_spend (workspace_id, requester_id, job_id, day, provider, credits, created_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?)").run(jobId, day, provider, credits, nowIso());
  }
  reserveSpend(jobId: string, provider: GenProvider, credits: number, day: string, cap: number): boolean {
    return this.store.transaction(() => { if (!this.store.instanceCapAllows(day, credits, cap)) return false; this.recordSpend(jobId, provider, credits, day); return true; });
  }
  setSpend(jobId: string, credits: number): void {
    if (!Number.isFinite(credits) || credits < 0) throw new Error("credits must be a finite number >= 0");
    this.store.prepare(`UPDATE generation_spend SET credits = ? WHERE ${REQ_W} AND job_id = ?`).run(credits, jobId);
  }
  /** Credits still counted for one job: 0 once refunded. */
  spendOf(jobId: string): number {
    return Number(this.store.prepare(`SELECT COALESCE(SUM(credits), 0) AS n FROM generation_spend WHERE ${REQ_W} AND job_id = ?`).get(jobId)!.n);
  }
  refundSpend(jobId: string): void { this.store.prepare(`DELETE FROM generation_spend WHERE ${REQ_W} AND job_id = ?`).run(jobId); }
  spentOn(day: string, provider?: GenProvider): number {
    const r = (provider ? this.store.prepare("SELECT COALESCE(SUM(credits), 0) AS n FROM generation_spend WHERE workspace_id = :workspace AND day = ? AND provider = ?").get(day, provider)
      : this.store.prepare("SELECT COALESCE(SUM(credits), 0) AS n FROM generation_spend WHERE workspace_id = :workspace AND day = ?").get(day)) as { n: number };
    return Number(r.n);
  }
}

type RunActor = StoreScope & { runId: string; sessionId: string | null; canvasId: string | null; tools: readonly string[]; deadlineAt: number };
export function liveAgentRun(store: IdentityStore, runId: string, now = Date.now()): RunActor | null {
  try {
    const row = store.db.prepare(`SELECT r.id runId,r.workspace_id workspaceId,r.user_id userId,r.session_id sessionId,r.canvas_id canvasId,r.tools,r.deadline_at deadlineAt
      FROM agent_runs r JOIN sessions s ON s.id=r.session_id AND s.user_id=r.user_id
      WHERE r.id=? AND r.ended_at IS NULL AND r.deadline_at>? AND r.workspace_id='personal' AND s.revoked_at IS NULL AND s.expires_at>? AND s.last_seen_at>?
        AND (r.canvas_id IS NULL OR EXISTS(SELECT 1 FROM canvases c WHERE c.workspace_id=r.workspace_id AND c.id=r.canvas_id AND c.deleted_at IS NULL))`)
      .get(runId, now, now, now - SESSION_IDLE_MS) as (Omit<RunActor, "tools"> & { tools: string }) | undefined;
    if (!row || !isBoundOperator(store, row.userId)) return null;
    const tools: unknown = JSON.parse(row.tools);
    return Array.isArray(tools) && tools.every((t) => typeof t === "string") ? { ...row, tools } : null;
  } catch { return null; }
}
export function startAgentRun(store: IdentityStore, actor: Omit<RunActor, "deadlineAt">, maxMs: number, now = Date.now()) {
  return runInTransaction(store.db, () => {
    const token = randomAuthToken(), session = actor.sessionId && store.db.prepare("SELECT expires_at FROM sessions WHERE id=? AND user_id=?").get(actor.sessionId, actor.userId);
    const deadlineAt = actor.sessionId ? Math.min(now + Math.min(maxMs, 300_000), Number(session && session.expires_at)) : now + maxMs;
    store.db.prepare("INSERT INTO agent_runs(id,workspace_id,user_id,session_id,scope_kind,canvas_id,credential_hash,tools,created_at,deadline_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(actor.runId, actor.workspaceId, actor.userId, actor.sessionId, actor.canvasId === null ? "library" : "canvas", actor.canvasId, sha256(token), JSON.stringify(actor.tools), now, deadlineAt);
    if (actor.sessionId && !liveAgentRun(store, actor.runId, now)) throw new Error("run authority refused");
    return { token, deadlineAt };
  });
}
export function verifyAgentRun(store: IdentityStore, runId: string, token: string, now = Date.now()): RunActor | null {
  try {
    if (!/^r_[a-f0-9]{32}$/.test(runId) || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = store.db.prepare("SELECT credential_hash FROM agent_runs WHERE id=?").get(runId);
    if (typeof row?.credential_hash !== "string" || !/^[a-f0-9]{64}$/.test(row.credential_hash) ||
      !timingSafeEqual(Buffer.from(row.credential_hash, "hex"), Buffer.from(sha256(token), "hex"))) return null;
    return liveAgentRun(store, runId, now);
  } catch { return null; }
}
export const endAgentRun = (store: IdentityStore, runId: string, now = Date.now()) => { store.db.prepare("UPDATE agent_runs SET ended_at=?,web_searches=0 WHERE id=? AND ended_at IS NULL").run(now, runId); };
export const endAbandonedAgentRuns = (store: IdentityStore, now = Date.now()) => { store.db.prepare("UPDATE agent_runs SET ended_at=?,web_searches=0 WHERE ended_at IS NULL").run(now); };
export const takeAgentRunSearch = (store: IdentityStore, runId: string, max: number, now = Date.now()): boolean =>
  runInTransaction(store.db, () => !!liveAgentRun(store, runId, now) && store.db.prepare("UPDATE agent_runs SET web_searches=web_searches+1 WHERE id=? AND ended_at IS NULL AND web_searches<?").run(runId, max).changes === 1);
