/**
 * Agent-layer repository (owner: Agent-A): conversations and messages per scope (`canvas:<id>` | `library`),
 * generation jobs and the daily spend ledger. Tables: AGENT_LAYER_SCHEMA in store.ts. Rows are parsed with the
 * @stash/schema shapes on the way out, so a corrupt row fails loudly instead of reaching a client.
 */
import { GENERATION_APPROVAL_KEY_SQL } from "./generation-approval";
import {
  AgentContextSchema,
  ChatEventSchema,
  GenJobSchema,
  GenerationProvenanceSchema,
  RightsSchema,
  isFinalGenStatus,
  readStoredEvents,
  type AgentContext,
  type ChatEvent,
  type ChatMessage,
  type Conversation,
  type GenJob,
  type GenerationProvenance,
  type GenProvider,
} from "@stash/schema";
import { z } from "zod";
import { runInTransaction, type IdentityStore, type Store } from "./store";
import { createHash, timingSafeEqual } from "node:crypto";
import { randomAuthToken, SESSION_IDLE_MS, isBoundOperator } from "./auth";
import type { StoreScope } from "@stash/schema";
import { cleanTitle } from "./title";

type Row = Record<string, unknown>;

const hex32 = () => crypto.randomUUID().replaceAll("-", "");
/** Conversation titles: the shared cleaner (one line, at most 80 characters), never empty here. */
const storedTitle = (title: string) => cleanTitle(title) || "Conversation";
/** Claude session ids are UUIDs; anything else never reaches `--resume`. */
const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const AGENT_SESSION_RE = /^([a-z0-9][a-z0-9.-]{0,39})\|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
/** The write path stays strict: known tool names only, and never the read-only tool_other (S4a-1 decision 7). */
const EventsSchema = z.array(ChatEventSchema).refine((es) => es.every((e) => e.type !== "tool_other"), "tool_other is read-only");

/** Private recovery context, captured at approval time; no source path or provider credential is stored. */
const FollowContextSchema = z.object({
  boardId: z.string().nullable(),
  state: z.string().nullable(),
  origin: z.union([z.literal("server"), z.templateLiteral(["agent:", z.string()])]),
  sourceRights: z.array(RightsSchema),
});
export type GenerationFollowContext = z.infer<typeof FollowContextSchema>;

export class AgentStore {
  constructor(readonly store: Store) {}


  /** Runs `fn` in one write transaction (BEGIN IMMEDIATE: the cap check and the insert see the same ledger). */
  private tx<T>(fn: () => T): T {
    return this.store.transaction(fn);
  }

  private toConversation(r: Row): Conversation {
    return {
      id: r.id as string,
      scope: r.scope as string,
      title: r.title as string,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }

  // --- conversations ---
  createConversation(scope: string, title: string): Conversation {
    const now = new Date().toISOString();
    const id = `c_${hex32()}`;
    const clean = storedTitle(title);
    this.store
      .prepare("INSERT INTO agent_conversations (workspace_id, user_id, id, scope, title, claude_session, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, ?, NULL, ?, ?)")
      .run(id, scope, clean, now, now);
    return { id, scope, title: clean, createdAt: now, updatedAt: now };
  }

  getConversation(id: string): Conversation | null {
    const r = this.store.prepare("SELECT * FROM agent_conversations WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").get(id) as Row | undefined;
    return r ? this.toConversation(r) : null;
  }

  /** Newest first. */
  listConversations(scope: string, limit = 50): Conversation[] {
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.store
      .prepare("SELECT * FROM agent_conversations WHERE workspace_id = :workspace AND user_id = :actor AND scope = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?")
      .all(scope, n) as Row[];
    return rows.map((r) => this.toConversation(r));
  }

  /** Renames with the create rules. Not activity: updated_at (list order) and the stored session stay. */
  renameConversation(id: string, title: string): Conversation | null {
    this.store.prepare("UPDATE agent_conversations SET title = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").run(storedTitle(title), id);
    return this.getConversation(id);
  }

  /** Deletes the conversation and (ON DELETE CASCADE) its messages. */
  deleteConversation(id: string): boolean {
    return Number(this.store.prepare("DELETE FROM agent_conversations WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").run(id).changes) > 0;
  }

  /** The `claude` session id to `--resume`; only ids this server issued. */
  claudeSession(conversationId: string): string | null {
    const r = this.store.prepare("SELECT claude_session FROM agent_conversations WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").get(conversationId) as Row | undefined;
    const s = r?.claude_session;
    return typeof s === "string" && SESSION_RE.test(s) ? s : null;
  }

  /** Stores the session id (a UUID) or clears it with null (a resume that failed before init). */
  setClaudeSession(conversationId: string, sessionId: string | null): void {
    if (sessionId !== null && !SESSION_RE.test(sessionId)) throw new Error("invalid claude session id");
    this.store.prepare("UPDATE agent_conversations SET claude_session = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").run(sessionId, conversationId);
  }

  /**
   * The session to resume and the model it belongs to. Stored as `<model>|<uuid>` in claude_session; a bare UUID from
   * before the model choice is a Claude session (model null). Sessions of GPT (codex thread) and Gemini (agy
   * conversation) are UUIDs too.
   */
  agentSession(conversationId: string): { model: string | null; sessionId: string } | null {
    const r = this.store.prepare("SELECT claude_session FROM agent_conversations WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").get(conversationId) as Row | undefined;
    const s = r?.claude_session;
    if (typeof s !== "string") return null;
    if (SESSION_RE.test(s)) return { model: null, sessionId: s };
    const m = AGENT_SESSION_RE.exec(s);
    return m ? { model: m[1]!, sessionId: m[2]! } : null;
  }

  /** Stores the session of `model`, or clears it with null. */
  setAgentSession(conversationId: string, model: string, sessionId: string | null): void {
    if (sessionId === null) return this.setClaudeSession(conversationId, null);
    const value = `${model}|${sessionId}`;
    if (!AGENT_SESSION_RE.test(value)) throw new Error("invalid agent session");
    this.store.prepare("UPDATE agent_conversations SET claude_session = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").run(value, conversationId);
  }

  // --- messages ---
  appendMessage(m: { conversationId: string; role: "user" | "assistant"; text: string; events?: ChatEvent[]; context?: AgentContext | null }): ChatMessage {
    const events = EventsSchema.parse(m.events ?? []);
    // `visible` is per-request view state; stored history keeps the shape older builds parse (review 2z B6: a build
    // from before slice 2G reads stored context with a strict schema and would answer 500 for the conversation).
    const parsedContext = m.context == null ? null : AgentContextSchema.parse(m.context);
    const context = parsedContext && "visible" in parsedContext ? (({ visible: _visible, ...rest }) => rest)(parsedContext) : parsedContext;
    const id = `m_${hex32()}`;
    const now = new Date().toISOString();
    this.tx(() => {
      const r = this.store
        .prepare("INSERT INTO agent_messages (workspace_id, user_id, id, conversation_id, role, text, events, context, created_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, m.conversationId, m.role, m.text, JSON.stringify(events), context ? JSON.stringify(context) : null, now);
      if (Number(r.changes) !== 1) throw new Error("message not stored");
      this.store.prepare("UPDATE agent_conversations SET updated_at = ? WHERE workspace_id = :workspace AND user_id = :actor AND id = ?").run(now, m.conversationId);
    });
    return { id, conversationId: m.conversationId, role: m.role, text: m.text, events, context, createdAt: now };
  }

  /** Update the same assistant message as its stream makes more text visible. */
  updateReply(conversationId: string, id: string, text: string, events: ChatEvent[]): void {
    const result = this.store.prepare(
      "UPDATE agent_messages SET text = ?, events = ? WHERE workspace_id = :workspace AND user_id = :actor AND conversation_id = ? AND id = ? AND role = 'assistant'",
    ).run(text, JSON.stringify(EventsSchema.parse(events)), conversationId, id);
    if (Number(result.changes) !== 1) throw new Error("reply not stored");
  }

  /** Oldest first. */
  listMessages(conversationId: string): ChatMessage[] {
    const rows = this.store
      .prepare("SELECT * FROM agent_messages WHERE workspace_id = :workspace AND user_id = :actor AND conversation_id = ? ORDER BY created_at ASC, rowid ASC")
      .all(conversationId) as Row[];
    return rows.map((r) => ({
      id: r.id as string,
      conversationId: r.conversation_id as string,
      role: r.role as "user" | "assistant",
      text: r.text as string,
      events: readStoredEvents(JSON.parse(r.events as string)),
      context: r.context == null ? null : AgentContextSchema.parse(JSON.parse(r.context as string)),
      createdAt: r.created_at as string,
    }));
  }

  // --- generation jobs ---
  /** Insert or replace a job (validated). */
  putJob(job: GenJob): GenJob {
    const j = GenJobSchema.parse(job);
    if (this.store.prepare("SELECT 1 FROM generation_spend WHERE workspace_id=:workspace AND job_id=? AND requester_id<>:actor").get(j.id)) throw new Error("job belongs to another actor");
    if (j.canvasId) this.store.assertCanvasReference(j.canvasId);
    for (const source of j.sources) this.store.assertItemReference(source.itemId);
    const result = this.store
      .prepare(
        `INSERT INTO generation_jobs (workspace_id, requester_id, id, status, item_id, canvas_id, json, created_at, updated_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, id) DO UPDATE SET status = excluded.status, item_id = excluded.item_id, canvas_id = excluded.canvas_id,
           json = excluded.json, updated_at = excluded.updated_at WHERE requester_id = :actor`,
      )
      .run(j.id, j.status, j.itemId, j.canvasId ?? null, JSON.stringify(j), j.createdAt, j.updatedAt);
    if (!result.changes) throw new Error("job belongs to another actor");
    return j;
  }

  requireGenerationFollow(): void {
    // Preparing a scoped read proves the additive table exists before we reserve any credits.
    this.store.prepare("SELECT 1 FROM generation_follow WHERE workspace_id=:workspace AND requester_id=:actor LIMIT 1").get();
  }

  putFollowContext(id: string, context: GenerationFollowContext): void {
    this.store.prepare(
      "INSERT INTO generation_follow (workspace_id,requester_id,job_id,context_json) VALUES (:workspace,:actor,?,?)",
    ).run(id, JSON.stringify(FollowContextSchema.parse(context)));
  }

  getFollowContext(id: string): GenerationFollowContext | null {
    const r = this.store.prepare("SELECT context_json FROM generation_follow WHERE workspace_id=:workspace AND requester_id=:actor AND job_id=?").get(id);
    return r ? FollowContextSchema.parse(JSON.parse(String(r.context_json))) : null;
  }

  getJob(id: string): GenJob | null {
    const r = this.store.prepare("SELECT json FROM generation_jobs WHERE workspace_id = :workspace AND requester_id = :actor AND id = ?").get(id) as Row | undefined;
    return r ? GenJobSchema.parse(JSON.parse(r.json as string)) : null;
  }

  /** The job started from one approval in this workspace and actor, or null. */
  findJobByApprovalKey(key: string): GenJob | null {
    const r = this.store
      .prepare(`SELECT json FROM generation_jobs WHERE workspace_id = :workspace AND requester_id = :actor
        AND ${GENERATION_APPROVAL_KEY_SQL} IS NOT NULL AND ${GENERATION_APPROVAL_KEY_SQL} = ?
        ORDER BY created_at ASC LIMIT 1`)
      .get(key) as Row | undefined;
    return r ? GenJobSchema.parse(JSON.parse(r.json as string)) : null;
  }

  /**
   * Read-only, for chat reference numbers: workspace items made at or after `since`, oldest first, with their
   * generation provenance. Only the provenance is checked, row by row: an item without one, or a row that does not
   * parse, is skipped, never fatal.
   */
  listGeneratedItemsSince(since: string): { itemId: string; createdAt: string; generation: GenerationProvenance }[] {
    const rows = this.store
      .prepare("SELECT id, json, created_at FROM items WHERE workspace_id = :workspace AND created_at >= ? ORDER BY created_at ASC, id ASC")
      .all(since) as Row[];
    return rows.flatMap((r) => {
      try {
        const g = GenerationProvenanceSchema.safeParse((JSON.parse(r.json as string) as { provenance?: { generation?: unknown } } | null)?.provenance?.generation);
        return g.success ? [{ itemId: r.id as string, createdAt: r.created_at as string, generation: g.data }] : [];
      } catch {
        return [];
      }
    });
  }

  /** Read-only: whether a stored message of another of this actor's conversations names one of these approval keys. */
  approvalKeyInOtherConversation(conversationId: string, keys: readonly string[]): boolean {
    const q = this.store.prepare(
      "SELECT 1 FROM agent_messages WHERE workspace_id = :workspace AND user_id = :actor AND conversation_id <> ? AND instr(events, ?) > 0 LIMIT 1",
    );
    return keys.some((k) => !!q.get(conversationId, JSON.stringify(k)));
  }

  /** Jobs still initiated or in_progress (status index). A row that no longer parses is skipped, not fatal. */
  listOpenJobs(): GenJob[] {
    const rows = this.store
      .prepare("SELECT json FROM generation_jobs WHERE workspace_id = :workspace AND requester_id = :actor AND status IN ('initiated', 'in_progress') ORDER BY created_at ASC")
      .all() as Row[];
    return rows.flatMap((r) => {
      try {
        const j = GenJobSchema.safeParse(JSON.parse(r.json as string));
        return j.success && !isFinalGenStatus(j.data.status) ? [j.data] : [];
      } catch {
        return [];
      }
    });
  }

  // --- spend ledger (provider credits) ---
  /** Record the credits of a submitted job against `day` (YYYY-MM-DD, local time). */
  recordSpend(jobId: string, provider: GenProvider, credits: number, day: string): void {
    if (this.store.prepare("SELECT 1 FROM generation_jobs WHERE workspace_id=:workspace AND id=? AND requester_id<>:actor").get(jobId)) throw new Error("job belongs to another actor");
    if (!DAY_RE.test(day)) throw new Error("day must be YYYY-MM-DD");
    if (!Number.isFinite(credits) || credits < 0) throw new Error("credits must be a finite number >= 0");
    this.store
      .prepare("INSERT INTO generation_spend (workspace_id, requester_id, job_id, day, provider, credits, created_at) VALUES (:workspace, :actor, ?, ?, ?, ?, ?)")
      .run(jobId, day, provider, credits, new Date().toISOString());
  }

  /**
   * Check the daily cap and record the spend in one transaction. Returns false (and records nothing) when
   * `spentOn(day) + credits` would pass `cap`. The cap counts every provider: it is one budget per day.
   */
  reserveSpend(jobId: string, provider: GenProvider, credits: number, day: string, cap: number): boolean {
    return this.tx(() => {
      if (!this.store.instanceCapAllows(day, credits, cap)) return false;
      this.recordSpend(jobId, provider, credits, day);
      return true;
    });
  }

  /** Set a job's recorded credits to what the provider reports it charged: one statement, so no reader sees a gap. */
  setSpend(jobId: string, credits: number): void {
    if (!Number.isFinite(credits) || credits < 0) throw new Error("credits must be a finite number >= 0");
    this.store.prepare("UPDATE generation_spend SET credits = ? WHERE workspace_id = :workspace AND requester_id = :actor AND job_id = ?").run(credits, jobId);
  }

  /** Remove a job's entry when the provider refused it before charging. */
  refundSpend(jobId: string): void {
    this.store.prepare("DELETE FROM generation_spend WHERE workspace_id = :workspace AND requester_id = :actor AND job_id = ?").run(jobId);
  }

  spentOn(day: string, provider?: GenProvider): number {
    const r = (
      provider
        ? this.store.prepare("SELECT COALESCE(SUM(credits), 0) AS n FROM generation_spend WHERE workspace_id = :workspace AND day = ? AND provider = ?").get(day, provider)
        : this.store.prepare("SELECT COALESCE(SUM(credits), 0) AS n FROM generation_spend WHERE workspace_id = :workspace AND day = ?").get(day)
    ) as { n: number };
    return Number(r.n);
  }
}

export type RunActor = StoreScope & {
  runId: string;
  sessionId: string | null;
  canvasId: string | null;
  tools: readonly string[];
  deadlineAt: number;
};
const tokenShape = /^[A-Za-z0-9_-]{43}$/;
const runShape = /^r_[a-f0-9]{32}$/;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");

/** This never touches the session idle clock. An expired or revoked row is not live. */
export function liveAgentRun(store: IdentityStore, runId: string, now = Date.now()): RunActor | null {
  try {
    const row = store.db.prepare(`SELECT r.id runId,r.workspace_id workspaceId,r.user_id userId,r.session_id sessionId,
      r.canvas_id canvasId,r.tools,r.deadline_at deadlineAt FROM agent_runs r
      JOIN sessions s ON s.id=r.session_id AND s.user_id=r.user_id
      WHERE r.id=? AND r.ended_at IS NULL AND r.deadline_at>? AND r.workspace_id='personal'
        AND s.revoked_at IS NULL AND s.expires_at>? AND s.last_seen_at>?
        AND (r.canvas_id IS NULL OR EXISTS(SELECT 1 FROM canvases c WHERE c.workspace_id=r.workspace_id AND c.id=r.canvas_id AND c.deleted_at IS NULL))`)
      .get(runId,now,now,now-SESSION_IDLE_MS) as (Omit<RunActor,"tools"> & {tools:string}) | undefined;
    if (!row || !isBoundOperator(store,row.userId)) return null;
    const tools:unknown = JSON.parse(row.tools);
    if (!Array.isArray(tools) || !tools.every(t=>typeof t==="string")) return null;
    return {...row,tools};
  } catch { return null; }
}

export function startAgentRun(store: IdentityStore, actor: Omit<RunActor,"deadlineAt">, maxMs: number, now=Date.now()) {
  return runInTransaction(store.db,()=>{
    const token=randomAuthToken();
    const session = actor.sessionId && store.db.prepare("SELECT expires_at FROM sessions WHERE id=? AND user_id=?").get(actor.sessionId,actor.userId);
    const deadlineAt=actor.sessionId ? Math.min(now+Math.min(maxMs,300_000),Number(session && session.expires_at)) : now+maxMs;
    store.db.prepare(`INSERT INTO agent_runs(id,workspace_id,user_id,session_id,scope_kind,canvas_id,credential_hash,tools,created_at,deadline_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(actor.runId,actor.workspaceId,actor.userId,actor.sessionId,actor.canvasId===null?"library":"canvas",
      actor.canvasId,digest(token),JSON.stringify(actor.tools),now,deadlineAt);
    if (actor.sessionId && !liveAgentRun(store,actor.runId,now)) throw new Error("run authority refused");
    return {token,deadlineAt};
  });
}
export function verifyAgentRun(store: IdentityStore, runId: string, token: string, now=Date.now()): RunActor | null {
  try {
    if (!runShape.test(runId) || !tokenShape.test(token)) return null;
    const row=store.db.prepare("SELECT credential_hash FROM agent_runs WHERE id=?").get(runId);
    if (typeof row?.credential_hash!=="string" || !/^[a-f0-9]{64}$/.test(row.credential_hash) ||
      !timingSafeEqual(Buffer.from(row.credential_hash,"hex"),Buffer.from(digest(token),"hex"))) return null;
    return liveAgentRun(store,runId,now);
  } catch { return null; }
}
export function endAgentRun(store: IdentityStore, runId: string, now=Date.now()) {
  store.db.prepare("UPDATE agent_runs SET ended_at=?,web_searches=0 WHERE id=? AND ended_at IS NULL").run(now,runId);
}
export function endAbandonedAgentRuns(store: IdentityStore, now=Date.now()) {
  store.db.prepare("UPDATE agent_runs SET ended_at=?,web_searches=0 WHERE ended_at IS NULL").run(now);
}
export function takeAgentRunSearch(store: IdentityStore, runId: string, max: number, now=Date.now()): boolean {
  return runInTransaction(store.db,()=>!!liveAgentRun(store,runId,now) &&
    store.db.prepare("UPDATE agent_runs SET web_searches=web_searches+1 WHERE id=? AND ended_at IS NULL AND web_searches<?").run(runId,max).changes===1);
}
