"use client";
import { FRAME_SETTLING_MESSAGE } from "../frame-settling";
import { readEntry, writeEntry } from "./generation-history";
import { appPath } from "@stash/schema";
/**
 * Agent UI stores (owner: Agent-B). Module level, like library/stores.ts, so a chat outlives the dock that shows it
 * (close and reopen keeps the thread) and so "Ask" buttons anywhere can open the library dock with context.
 * - chat sessions: one per scope key (`canvas:<id>` or `library`), port of Morphic's CopilotChat + copilotFor.
 *   A send never asks for image generation: the agent only estimates, and the estimate card's Run makes the image.
 * - threads (W1-C): the scope's conversation list, and on a canvas the thread last opened there (remembered in this
 *   browser, checked against the server list, else the newest by activity). Fix batch 2: one operation at a time per
 *   scope (restore, open, delete, rename, or a list read), held as an owner token in the session; while a thread
 *   operation is pending Send (dock and direct callers alike) and the history actions wait, and only its owner writes
 *   its answer. A dock send is aimed at the thread shown when it was pressed.
 * - library dock: open flag, the context an Ask button pinned, and the item page that is open now.
 */
import { AGENT_DEFAULT_MODEL, StoredAgentModelSchema, scopeKey, type AgentContext, type AgentModel, type AgentScope, type ChatRequest, type Conversation } from "@stash/schema";
import { useSyncExternalStore } from "react";
import { cleanTitle } from "@stash/data/title";
import { AgentHttpError, deleteConversation, getConversation, listConversations, renameConversation, streamChat } from "./client";
import { forgetCollection } from "./thread/canvas-history";
import { referenceIndex } from "./thread/references";
import { notifyMotionRender } from "@/maker/motion/render-request";
import { applyEvent, finishTurn, newAssistantTurn, turnsFromMessages, type AssistantTurn, type Turn, type UserTurn } from "./thread";

function createStore<T>(initial: T) {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next: T | ((prev: T) => T)) {
      const v = typeof next === "function" ? (next as (p: T) => T)(value) : next;
      if (Object.is(v, value)) return;
      value = v;
      for (const s of subs) s();
    },
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
  };
}

// ---------------------------------------------------------------------------
// Chat sessions
// ---------------------------------------------------------------------------

/** A registry model id (Claude Opus 5.5 by default). Kept per scope in localStorage; the server checks it again. */
export type ModelChoice = AgentModel;

const MODEL_KEY = (key: string) => `stash.agent.model.${key}`;
/** The model stored for a scope, or the default (storage can be blocked: private window, tests). */
function storedModel(key: string): ModelChoice {
  if (appPath("/") !== "/") return AGENT_DEFAULT_MODEL;
  try {
    const raw = globalThis.localStorage?.getItem(MODEL_KEY(key));
    const parsed = StoredAgentModelSchema.safeParse(raw);
    return parsed.success ? parsed.data : AGENT_DEFAULT_MODEL;
  } catch {
    return AGENT_DEFAULT_MODEL;
  }
}
function storeModel(key: string, model: ModelChoice) {
  if (appPath("/") !== "/") return;
  try {
    globalThis.localStorage?.setItem(MODEL_KEY(key), model);
  } catch {
    /* storage blocked: the choice lasts for this page only */
  }
}

/**
 * The last thread opened on each canvas, per workspace path. Only a hint: restore checks it against the server. The
 * storage key is taken when a request starts, so an answer after a workspace change never writes the new key.
 */
const THREAD_KEY = (scope: AgentScope) =>
  scope.type !== "canvas" ? null : appPath("/") === "/" ? `stash.agent.thread.${scopeKey(scope)}` : `stash.agent.thread.${appPath("/")}${scopeKey(scope)}`;
function rememberedThread(storageKey: string | null): string | null {
  try {
    return storageKey ? (globalThis.localStorage?.getItem(storageKey) ?? null) : null;
  } catch {
    return null;
  }
}
function rememberThread(storageKey: string | null, id: string | null) {
  if (!storageKey) return;
  try {
    if (id) globalThis.localStorage?.setItem(storageKey, id);
    else globalThis.localStorage?.removeItem(storageKey);
  } catch {
    /* storage blocked: the newest thread is restored instead */
  }
}

/**
 * Which thread the session shows, kept apart (W1-C): `idle` nothing asked yet, `loading` a restore runs on a blank
 * session, `ready` a stored or started thread, `empty` nothing to restore, `new` New chat on purpose (or the open
 * thread was deleted), `failed` the list or the thread could not be loaded (Retry).
 */
export type ThreadState = "idle" | "loading" | "ready" | "empty" | "new" | "failed";

/** A thread operation (fix batch 2): one at a time per scope; while one is pending Send and the history actions wait. */
export type ThreadOpKind = "restore" | "open" | "delete" | "rename";
/** The scope's one operation slot. The object is the owner token: only its owner writes its answer and frees the slot. */
export interface ThreadOp {
  readonly kind: ThreadOpKind | "list";
}

type UnsentTurn = { conversationId: string | null; user: UserTurn; reply: AssistantTurn };

function withoutUnsent(turns: Turn[], drafts: UnsentTurn[]): Turn[] {
  return turns.filter((t) => !drafts.some((d) => d.user.id === t.id || d.reply.id === t.id));
}

function withUnsent(s: ChatSession, id: string, turns: Turn[]): Turn[] {
  return [...turns, ...s.unsent.filter((t) => t.conversationId === id).flatMap((t) => [t.user, t.reply])];
}

export interface ChatSession {
  key: string;
  scope: AgentScope;
  turns: Turn[];
  references?: ReturnType<typeof referenceIndex>;
  busy: boolean;
  frames: FrameRun[];
  conversationId: string | null;
  model: ModelChoice;
  thread: ThreadState;
  /** The scope's conversations, newest activity first; null until the first list answers. */
  threads: Conversation[] | null;
  threadsNote: string | null;
  /** Why the last list read failed, or null when it answered (W2-4a fix 2, W3): kept apart from an action's note. */
  listNote: string | null;
  /** The operation on its way (restore, open, delete, rename, or a list read), or null. */
  op: ThreadOp | null;
  /** The last send met "busy": the thread is read again before the next send. */
  stale: boolean;
  unsent: UnsentTurn[];
}

const sessions = createStore<ReadonlyMap<string, ChatSession>>(new Map());
const controllers = new Map<string, AbortController>();
let seq = 0;
const nextId = () => `t${++seq}`;

const blank = (scope: AgentScope): ChatSession => ({
  key: scopeKey(scope),
  scope,
  turns: [],
  busy: false,
  frames: [],
  conversationId: null,
  model: storedModel(scopeKey(scope)),
  thread: "idle",
  threads: null,
  threadsNote: null,
  listNote: null,
  op: null,
  stale: false,
  unsent: [],
});

function update(scope: AgentScope, fn: (s: ChatSession) => ChatSession) {
  const key = scopeKey(scope);
  sessions.set((m) => {
    const next = new Map(m);
    next.set(key, fn(m.get(key) ?? blank(scope)));
    return next;
  });
}
function updateRunning(scope: AgentScope, turnId: string, fn: (t: AssistantTurn) => AssistantTurn) {
  update(scope, (s) => ({ ...s, turns: s.turns.map((t) => (t.id === turnId && t.role === "assistant" ? fn(t) : t)) }));
}

export function getSession(scope: AgentScope): ChatSession {
  return sessions.get().get(scopeKey(scope)) ?? blank(scope);
}

// Keep the live cards (and their job subscriptions) mounted. A newer read or a thread change wins.
const reads = new Map<string, symbol>();
export async function refreshReferences(scope: AgentScope, id: string) {
  const before = getSession(scope);
  if (before.conversationId !== id) return;
  const token = Symbol();
  reads.set(before.key, token);
  try {
    const detail = await getConversation(id, before.key);
    const current = getSession(scope);
    if (reads.get(before.key) === token && current.conversationId === id && current.references === before.references) {
      update(scope, s => ({ ...s, references: referenceIndex(detail) }));
    }
  } catch { /* Keep the last server snapshot until the next read. */ }
  finally { if (reads.get(before.key) === token) reads.delete(before.key); }
}

export function clearUnsent(scope: AgentScope, id: string) {
  update(scope, (s) => {
    const draft = s.unsent.find((t) => t.user.id === id);
    return draft ? { ...s, turns: withoutUnsent(s.turns, [draft]), unsent: s.unsent.filter((t) => t !== draft) } : s;
  });
}

const blanks = new Map<string, ChatSession>();
export function useChatSession(scope: AgentScope): ChatSession {
  const key = scopeKey(scope);
  const read = () => sessions.get().get(key) ?? blanks.get(key) ?? (blanks.set(key, blank(scope)), blanks.get(key)!);
  return useSyncExternalStore(sessions.subscribe, read, read);
}

export function setModel(scope: AgentScope, model: ModelChoice) {
  storeModel(scopeKey(scope), model);
  update(scope, (s) => ({ ...s, model }));
}

/** Show a stored conversation (history list). Refused while a run streams. */
export function loadConversation(scope: AgentScope, conversationId: string, turns: Turn[]) {
  if (getSession(scope).busy) return;
  update(scope, (s) => ({ ...s, conversationId, references: undefined, turns: withUnsent(s, conversationId, turns), thread: "ready" }));
}

/**
 * New chat stops an ordinary run. Frame requests keep their own rows and Stop buttons. A restore or open still on its way loses its token and
 * no longer applies; a delete or rename on its way keeps it (the server change still lands in the list).
 */
export function resetSession(scope: AgentScope) {
  if (controllers.has(scopeKey(scope))) stopChat(scope);
  for (const r of getSession(scope).frames) if (!r.conversationId) r.controller.abort();
  const s = getSession(scope);
  update(scope, (x) => ({ ...blank(scope), frames: x.frames, busy: x.busy, model: x.model, threads: x.threads, threadsNote: x.threadsNote, listNote: x.listNote, unsent: x.unsent.filter((t) => t.conversationId !== null), thread: "new", op: x.op?.kind === "delete" || x.op?.kind === "rename" ? x.op : null }));
  // New chat drops a pending restore or open; a restore dropped before its list answered leaves the list to a new read.
  if (s.op?.kind === "restore" && s.threads === null) void refreshThreads(scope);
}

// ---------------------------------------------------------------------------
// Threads (W1-C)
// ---------------------------------------------------------------------------

/** Bumped when the actor or workspace changes: a dock send taken before never starts after. */
let epoch = 0;

/** A scaffold 501 on the LIST: this server has no chat history yet, so there is nothing to restore (not a failure). */
const unbuilt = (e: unknown) => e instanceof AgentHttpError && e.status === 501;
const LIST_NOTES = ["Chat history is not available yet.", "Chat history could not be loaded."] as const;
const listNoteOf = (e: unknown) => (unbuilt(e) ? LIST_NOTES[0] : LIST_NOTES[1]);
/** A list answer clears only a list note: the note of a failed open, delete or rename stays (W2-4a fix 1, W3). */
const listOk = (note: string | null) => ((LIST_NOTES as readonly string[]).includes(note ?? "") ? null : note);
/** The newest list read in flight per scope: an implicit read (ensure, restore) joins it (W2-4a fix 1, W3). */
const listReads = new Map<string, Promise<Conversation[]>>();
function readList(key: string): Promise<Conversation[]> {
  const p = listConversations(key);
  listReads.set(key, p);
  const clear = () => void (listReads.get(key) === p && listReads.delete(key));
  p.then(clear, clear);
  return p;
}
const OPEN_FAILED = "That chat could not be opened. Try again.";
/** The session shows a thread (or a new chat's turns) that a failed open must leave in place. */
const shows = (s: ChatSession) => s.thread === "ready" || s.turns.length > 0;

/**
 * Take the scope's one operation slot (fix batch 2). A thread operation is refused while another one is pending or a
 * run streams; a list read is skipped while a thread operation is pending. A thread operation takes the slot from a
 * list read on its way (that answer is dropped) and reads the list once more when it ends.
 */
function take(scope: AgentScope, kind: ThreadOpKind | "list", adopt = false) {
  const s = getSession(scope);
  if (pendingOp(s) || (kind !== "list" && s.busy)) return null;
  const token: ThreadOp = { kind };
  // A restore that adopts the list read on its way writes that answer itself: no read once more (W3).
  const relist = kind !== "list" && !adopt && s.op?.kind === "list";
  const loading = kind === "restore" || (kind === "open" && !shows(s));
  update(scope, (x) => ({ ...x, op: token, ...(loading ? { thread: "loading" as const, threadsNote: null } : {}) }));
  const owns = () => getSession(scope).op === token;
  /** Only the owner writes its answer and frees the slot; an answer that lost the slot writes nothing. */
  const end = (patch: Partial<ChatSession> | ((s: ChatSession) => Partial<ChatSession>) = {}) => {
    if (!owns()) return false;
    update(scope, (x) => ({ ...x, ...(typeof patch === "function" ? patch(x) : patch), op: null }));
    if (relist) void refreshThreads(scope);
    return true;
  };
  return { owns, end };
}

/** Reload the scope's conversation list (it never changes which thread shows). An explicit read: always a new one. */
export async function refreshThreads(scope: AgentScope): Promise<void> {
  const op = take(scope, "list");
  if (!op) return;
  try {
    const threads = await readList(scopeKey(scope));
    op.end((s) => ({ threads, threadsNote: listOk(s.threadsNote), listNote: null }));
  } catch (e) {
    // A failed read shows its note unless an action's note is up (that one stays: fix 2, W3).
    const note = listNoteOf(e);
    op.end((s) => ({ threads: s.threads ?? [], threadsNote: listOk(s.threadsNote) ?? note, listNote: note }));
  }
}

/**
 * The list, read only when none has loaded yet (W3): a read in flight is joined, a loaded list is kept. The sidebar's
 * Chats tab and the dock's first open share one read; an explicit refresh still reads anew.
 */
export async function ensureThreads(scope: AgentScope): Promise<void> {
  const s = getSession(scope);
  const pending = s.op?.kind === "list" ? listReads.get(scopeKey(scope)) : undefined;
  if (pending) return void (await pending.catch(() => undefined));
  // Loaded: a list is there and its last read did not fail (an action's note is not a list failure).
  if (s.threads !== null && s.listNote === null) return;
  return refreshThreads(scope);
}

/** The thread operation pending in this scope, or null (a list read is not one: it never blocks). */
export function pendingOp(s: ChatSession): ThreadOpKind | null {
  return s.op && s.op.kind !== "list" ? s.op.kind : null;
}

/** Why Send waits now, or null: the thread failed to load, or a thread operation is pending (fix batch 2). */
export function sendBlocked(s: ChatSession): ThreadOpKind | "failed" | null {
  return pendingOp(s) ?? (s.thread === "failed" ? "failed" : null);
}

/**
 * First open of the dock: load the list and, on a canvas with a blank session, show the remembered thread (or the
 * newest when it is gone), as one operation. Any other session only refreshes the list.
 * Only a list that answered (even empty, or the scaffold 501) can mean `empty`. A thread read that fails is `failed`
 * with Retry, the thread kept as the session's id so Retry reads it again. A remembered thread missing from the list
 * (older than the 200 it holds) is asked for by id; one that answers 404 makes the list be read once more.
 */
export async function restoreThread(scope: AgentScope): Promise<void> {
  const s = getSession(scope);
  if (scope.type !== "canvas" || s.busy || s.conversationId || s.turns.length) return ensureThreads(scope);
  const key = scopeKey(scope);
  // A list read on its way (the sidebar's, or a newer refresh) is joined; else a list already loaded is used (W3).
  const joined = s.op?.kind === "list" ? listReads.get(key) : undefined;
  const loaded = s.threads !== null && s.listNote === null ? s.threads : null;
  const op = take(scope, "restore", !!joined);
  if (!op) return;
  const storageKey = THREAD_KEY(scope);
  const failList = (e: unknown) => op.end((x) => ({ threads: x.threads ?? [], threadsNote: listNoteOf(e), listNote: listNoteOf(e), thread: unbuilt(e) ? "empty" : "failed" }));
  let list: Conversation[];
  try {
    list = joined ? await joined : (loaded ?? (await readList(key)));
  } catch (e) {
    return void failList(e);
  }
  if (!op.owns()) return;
  update(scope, (x) => ({ ...x, threads: list, threadsNote: null, listNote: null }));
  const remembered = rememberedThread(storageKey);
  let pick = remembered ?? list[0]?.id;
  let relisted = false;
  while (pick) {
    const id = pick;
    try {
      const r = await getConversation(id, key);
      if (!op.owns()) return;
      rememberThread(storageKey, id);
      return void op.end((x) => ({ conversationId: id, references: referenceIndex(r), turns: withUnsent(x, id, turnsFromMessages(r.messages)), thread: "ready", stale: false }));
    } catch (e) {
      if (!op.owns()) return;
      if (!(e instanceof AgentHttpError && e.status === 404) || relisted) {
        return void op.end({ conversationId: e instanceof AgentHttpError && e.status === 404 ? null : id, thread: "failed", threadsNote: OPEN_FAILED });
      }
      if (id === remembered) rememberThread(storageKey, null);
      relisted = true;
      try {
        list = await listConversations(key);
      } catch (e2) {
        return void failList(e2);
      }
      if (!op.owns()) return;
      update(scope, (x) => ({ ...x, threads: list }));
      pick = list.find((c) => c.id !== id)?.id;
    }
  }
  op.end({ thread: "empty" });
}

/**
 * Open a thread by hand (history list) or read it again (Retry). `opened` when it shows; `failed` says why in the note:
 * from a shown thread that thread stays; other failures offer Retry or return to New chat if the thread is gone.
 * `stale` when refused (an operation is pending, a run streams) or replaced.
 */
export async function openThread(scope: AgentScope, id: string): Promise<"opened" | "failed" | "stale"> {
  const session = getSession(scope);
  const cached = session.frames.find(r => r.conversationId === id);
  if (cached && !pendingOp(session) && !controllers.has(session.key)) {
    openFrameRun(scope, cached);
    return "opened";
  }
  const op = take(scope, "open");
  if (!op) return "stale";
  const storageKey = THREAD_KEY(scope);
  try {
    const r = await getConversation(id, scopeKey(scope));
    if (!op.owns()) return "stale";
    rememberThread(storageKey, id);
    op.end((x) => ({ conversationId: id, references: referenceIndex(r), turns: withUnsent(x, id, turnsFromMessages(r.messages)), thread: "ready", stale: false, threadsNote: null }));
    return "opened";
  } catch (e) {
    if (!op.owns()) return "stale";
    if (e instanceof AgentHttpError && e.status === 404) {
      if (rememberedThread(storageKey) === id) rememberThread(storageKey, null);
      op.end((x) => ({
        threads: x.threads?.filter((c) => c.id !== id) ?? null,
        threadsNote: "That chat no longer exists.",
        ...(x.conversationId === id || x.thread === "loading" ? { conversationId: null, references: undefined, turns: [], thread: "new" as const, stale: false } : {}),
      }));
      return "failed";
    }
    op.end((x) => (shows(x) ? { threadsNote: OPEN_FAILED } : { conversationId: id, turns: [], thread: "failed", threadsNote: OPEN_FAILED }));
    return "failed";
  }
}

/** Rename a thread; the list shows the server's cleaned title. A title blank once cleaned is ignored. */
export async function renameThread(scope: AgentScope, id: string, title: string): Promise<void> {
  const clean = cleanTitle(title);
  if (!clean) return;
  const op = take(scope, "rename");
  if (!op) return;
  try {
    const c = await renameConversation(id, scopeKey(scope), clean);
    op.end((s) => ({ threads: s.threads?.map((x) => (x.id === id ? c : x)) ?? null, threadsNote: null }));
  } catch (e) {
    op.end({ threadsNote: e instanceof AgentHttpError ? e.message : "That chat could not be renamed." });
  }
}

/**
 * A thread that no longer exists (deleted here or in another tab) leaves the list and browser storage; when it is the
 * open one the session turns into a new chat (never another thread), keeping only the turns named in `keep`.
 */
function forgetThread(scope: AgentScope, id: string, storageKey: string | null, keep: readonly string[] = []): (s: ChatSession) => Partial<ChatSession> {
  if (rememberedThread(storageKey) === id) rememberThread(storageKey, null);
  forgetCollection(scopeKey(scope), id);
  return (x) => ({
    threads: x.threads?.filter((c) => c.id !== id) ?? null,
    frames: x.frames.filter(r => r.conversationId !== id),
    ...(x.conversationId === id ? { conversationId: null, references: undefined, turns: x.turns.filter((t) => keep.includes(t.id)), thread: "new" as const, stale: false } : {}),
  });
}

/**
 * Delete a thread. Refused (false, nothing sent) while another operation is pending or a run streams, so a thread is
 * never deleted under its own send. Resolves true when the server removed it (or it was already gone).
 */
export async function deleteThread(scope: AgentScope, id: string): Promise<boolean> {
  const op = take(scope, "delete");
  if (!op) return false;
  const storageKey = THREAD_KEY(scope);
  try {
    await deleteConversation(id, scopeKey(scope));
  } catch (e) {
    op.end({ threadsNote: e instanceof AgentHttpError ? e.message : "That chat could not be deleted." });
    return false;
  }
  if (!op.owns()) return false;
  const forget = forgetThread(scope, id, storageKey);
  return op.end((s) => ({ ...forget(s), threadsNote: null }));
}

/** When each scope last stopped a run: the server keeps it busy until the agent process exits (up to about 2 s). */
const stoppedAt = new Map<string, number>();
export const STOP_GRACE_MS = 3000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
}

/** streamChat, but a send right after Stop that meets "busy" waits out the stopping run and tries once more. */
async function* streamAfterStop(key: string, req: ChatRequest, signal: AbortSignal, onAccepted: (id: string) => void, point?: SendTarget["point"]) {
  function checkPoint() {
    const problem = point?.check();
    if (problem) throw new AgentHttpError(400, problem);
  }
  checkPoint();
  try {
    yield* streamChat(req, signal, onAccepted);
  } catch (e) {
    const since = Date.now() - (stoppedAt.get(key) ?? Number.NEGATIVE_INFINITY);
    const busyAfterStop = e instanceof AgentHttpError && e.status === 409 && e.code === "busy" && since < STOP_GRACE_MS;
    if (!busyAfterStop || signal.aborted) throw e;
    stoppedAt.delete(key);
    await sleep(STOP_GRACE_MS - since, signal);
    if (signal.aborted) return;
    checkPoint();
    yield* streamChat(req, signal, onAccepted);
  }
}

/** A selected frame takes priority in the dock. Otherwise only stop the open chat or a sole run. */
export function frameToStop(active: FrameRun[], conversationId: string | null) {
  return active.find(r => conversationId && r.conversationId === conversationId) ?? (active.length === 1 ? active[0] : undefined);
}

export function stopChat(scope: AgentScope, frameRun?: FrameRun) {
  const s = getSession(scope);
  const active = s.frames.filter(r => r.live);
  const row = frameRun ?? frameToStop(active, s.conversationId);
  if (row) {
    if (active.some(r => r.controller === row.controller)) {
      if (active.length === 1) stoppedAt.set(s.key, Date.now());
      row.controller.abort();
    }
    return;
  }
  const key = scopeKey(scope);
  const ctl = controllers.get(key);
  if (!ctl) return;
  ctl.abort();
  controllers.delete(key);
  stoppedAt.set(key, Date.now());
  update(scope, (s) => ({
    ...s,
    busy: false,
    turns: s.turns.map((t) => (t.role === "assistant" && t.status === "running" ? finishTurn(t, "stopped") : t)),
  }));
}

/** The thread a dock send is aimed at, taken when the person presses Send (fix batch 1, BLOCK 1). */
export interface SendTarget {
  frame?: FrameRun["frame"];
  newFrameThread?: boolean;
  checkFrame?: () => string | null;
  accepted?: () => void;
  point?: { mark: NonNullable<ChatRequest["mark"]>; check: () => string | null; accepted: () => void };
  conversationId: string | null;
  epoch: number;
}
export function sendTarget(scope: AgentScope): SendTarget {
  return { conversationId: getSession(scope).conversationId, epoch };
}
/**
 * How a started send ended. `busy` (another tab runs here) and `gone` (the thread was deleted elsewhere) leave the
 * person's turn and its error in the thread; `withdraw` removes them again (the dock, once the text is back in an
 * empty composer).
 */
export interface SendResult {
  end: "ended" | "busy" | "gone" | "invalid";
  notice?: string;
  completed?: boolean;
  /** True when the server refused the send or could not be reached (non-aborted HTTP/stream error). */
  refused?: boolean;
  withdraw: () => void;
}

/**
 * Start one message in `scope`. Only an explicit second frame request can start while another frame streams. Refused while
 * a thread operation is pending or the thread failed to load, and, with a `target` (the dock), when the authority or the
 * open thread changed since Send. Else the run starts now and the promise resolves when it ends.
 */
export function startChat(scope: AgentScope, message: string, context: AgentContext, target?: SendTarget, pickedRefs?: number[]): Promise<SendResult> | null {
  const text = message.trim();
  const key = scopeKey(scope);
  const s = getSession(scope);
  if (!text || sendBlocked(s)) return null;
  const frame = target?.frame;
  if (frame && (scope.type !== "canvas" || context.selectedNodeIds.length !== 1 || context.selectedNodeIds[0] !== frame.id)) return null;
  const live = s.frames.filter(r => r.live);
  if (s.busy) {
    if (!frame || live.length !== 1 || !live[0]!.conversationId || live[0]!.frame.id === frame.id) return null;
  }
  if (target && (target.epoch !== epoch || target.conversationId !== s.conversationId)) return null;
  const userTurn: UserTurn = { id: nextId(), role: "user", text, context };
  const reply = newAssistantTurn(nextId());
  const req: ChatRequest = {
    scope,
    message: text,
    context,
    ...(s.conversationId && !target?.newFrameThread && !live.some(r => r.conversationId === s.conversationId) ? { conversationId: s.conversationId } : {}),
    model: s.model,
    ...(frame && { parallel: true }),
    ...(target?.point && { mark: target.point.mark }),
    ...(s.conversationId && pickedRefs?.length ? { pickedRefs } : {}),
  };
  if (target?.frame) return sendFrame(scope, req, target, userTurn, reply);
  const ctl = new AbortController();
  controllers.set(key, ctl);
  update(scope, (x) => {
    const last = x.turns.at(-1);
    // If Stop beat even the response headers, its optimistic pair has no known server thread. The next send starts fresh.
    const turns = !x.conversationId && last?.role === "assistant" && last.status === "stopped" ? x.turns.slice(0, -2) : x.turns;
    return { ...x, busy: true, thread: "ready", turns: [...turns, userTurn, reply] };
  });
  return runChat(scope, req, s.stale, s.thread, userTurn, reply, ctl, target?.point);
}

/**
 * Send from outside the dock (site start, SitePlanner) through the dock's guard: `refused` at once (nothing added)
 * while a run streams, a thread operation is pending or the thread failed to load; it never waits and re-targets.
 * Else the turns are added before this returns, and it resolves with how the run ended.
 */
export function sendChat(scope: AgentScope, message: string, context: AgentContext): Promise<SendResult["end"] | "refused"> {
  const run = startChat(scope, message, context);
  return run ? run.then((r) => r.end) : Promise.resolve("refused");
}

async function runChat(scope: AgentScope, req: ChatRequest, stale: boolean, was: ThreadState, userTurn: UserTurn, reply: AssistantTurn, ctl: AbortController, point?: SendTarget["point"]): Promise<SendResult> {
  const key = scopeKey(scope);
  const storageKey = THREAD_KEY(scope);
  const mine = () => controllers.get(key) === ctl;
  const result = (end: SendResult["end"]): SendResult => ({
    end,
    withdraw: () => update(scope, (x) => ({ ...x, turns: x.turns.filter((t) => t.id !== userTurn.id && t.id !== reply.id), unsent: x.unsent.filter((t) => t.user.id !== userTurn.id) })),
  });
  /** The thread this run writes to; its events are dropped once another thread shows. */
  let thread = req.conversationId ?? null;
  let accepted = false;
  const acceptThread = (id: string) => {
    if (accepted || !mine() || (thread && thread !== id)) return;
    accepted = true;
    point?.accepted();
    if (!thread) rememberThread(storageKey, id);
    const prior = thread;
    thread = id;
    update(scope, (x) => {
      const sent = x.unsent.filter((t) => t.conversationId === prior && t.user.text === userTurn.text);
      // A draft refused in New chat belongs to no thread: it is not carried into the thread this send creates.
      const unsent = x.unsent.filter((t) => !sent.includes(t) && (prior !== null || t.conversationId !== null)).map((t) => t.conversationId === prior ? { ...t, conversationId: id } : t);
      return { ...x, conversationId: id, turns: withoutUnsent(x.turns, sent), unsent };
    });
  };
  const runEpoch = epoch;
  try {
    // The last send here met "busy": read the thread again first, so the other tab's turns show and nothing stays doubled.
    if (stale && req.conversationId) {
      const fresh = await getConversation(req.conversationId, key).catch(() => null);
      if (!mine()) return result("ended");
      if (fresh) update(scope, (x) => ({ ...x, stale: false, references: referenceIndex(fresh), turns: [...withUnsent(x, fresh.conversation.id, turnsFromMessages(fresh.messages)), userTurn, reply] }));
    }
    let done = false;
    for await (const e of streamAfterStop(key, req, ctl.signal, acceptThread, point)) {
      if (!mine()) return result("ended");
      if (e.type === "start") acceptThread(e.conversationId);
      if (scope.type === "canvas" && e.type === "tool_result" && e.name === "render_motion" && e.ok && e.motionRender)
        notifyMotionRender(scope.canvasId, e.motionRender.makeId);
      if (getSession(scope).conversationId !== thread) continue;
      if (e.type === "done") done = true;
      updateRunning(scope, reply.id, (t) => applyEvent(t, e));
    }
    if (mine()) updateRunning(scope, reply.id, (t) => finishTurn(t, ctl.signal.aborted ? "stopped" : "ended"));
    return { ...result("ended"), completed: accepted && done && mine() && !ctl.signal.aborted };
  } catch (err) {
    const msg = ctl.signal.aborted
      ? null
      : err instanceof AgentHttpError
        ? err.status === 501
          ? "The agent is not available yet."
          : err.message
        : "The agent could not be reached.";
    if (!mine()) return result("ended");
    const how = msg === null ? "stopped" : { error: msg };
    updateRunning(scope, reply.id, (t) => finishTurn(t, how));
    const refused = !ctl.signal.aborted;
    if (refused && err instanceof AgentHttpError) {
      if (err.status === 400 && req.pickedRefs) return { ...result("invalid"), notice: err.message, refused };
      // This canvas runs in another tab: the thread (and its id) stays, read again before the next send.
      if (err.status === 409 && err.code === "busy") {
        update(scope, (x) => ({ ...x, thread: was, stale: !!req.conversationId, unsent: [...x.unsent, { conversationId: thread, user: userTurn, reply: finishTurn(reply, how) }] }));
        return { ...result("busy"), refused };
      }
      // The thread was deleted in another tab (the runner's `not_found`, not a missing route): forget it; this send's
      // turns stay in the new chat until the dock takes them back.
      if (err.status === 404 && err.code === "not_found" && req.conversationId) {
        const forget = forgetThread(scope, req.conversationId, storageKey, [userTurn.id, reply.id]);
        update(scope, (x) => ({ ...x, ...forget(x) }));
        return { ...result("gone"), refused };
      }
    }
    if (point && !accepted && refused) return { ...result("invalid"), notice: msg ?? "Point not sent.", refused };
    return { ...result("ended"), refused };
  } finally {
    if (mine()) {
      controllers.delete(key);
      update(scope, (x) => ({ ...x, busy: false }));
    }
    // The run made or wrote to a thread (done, error or stop): its row in the list changed, so the scope's list is read
    // again here, whether or not a dock ever opened, once per run (W2-4a fix 2, R4). Not after the actor changed.
    if (accepted && thread && runEpoch === epoch) void refreshReferences(scope, thread);
    if ((thread || ctl.signal.aborted) && runEpoch === epoch) void refreshThreads(scope);
  }
}

/** A frame request owns its stream from Send, even before the server assigns a conversation. */
export interface FrameRun {
  frame: { id: string; name: string };
  controller: AbortController;
  conversationId: string | null;
  turns: Turn[];
  references?: ChatSession["references"];
  live: boolean;
  settling: boolean;
}

export function useFrameWorking(canvasId: string | undefined, frameId: string) {
  const read = () => !!canvasId && !!sessions.get().get("canvas:" + canvasId)?.frames.some(r => r.live && r.frame.id === frameId);
  return useSyncExternalStore(sessions.subscribe, read, read);
}

/** Opens a frame run's thread. False when it was refused (no thread yet, a pending thread operation, a running chat). */
export function openFrameRun(scope: AgentScope, run: FrameRun): boolean {
  const s = getSession(scope);
  const row = s.frames.find((r) => r.controller === run.controller);
  if (!row?.conversationId || pendingOp(s) || controllers.has(s.key)) return false;
  rememberThread(THREAD_KEY(scope), row.conversationId);
  update(scope, (x) => ({
    ...x,
    conversationId: row.conversationId,
    turns: row.turns,
    references: row.references,
    thread: "ready",
    stale: false,
    threadsNote: null,
    frames: x.frames.filter((r) => r !== row || r.live),
  }));
  if (!row.live) void refreshReferences(scope, row.conversationId);
  return true;
}

/** A timeout can be continued in the same frame. This hint only matches the exact replayed run. */
const CUT_OFF = "stash.agent.frame-timeout";
export function interruptedFrame(turn: Turn | undefined) {
  if (turn?.role !== "assistant" || !turn.cutOff || !turn.runId) return null;
  const id = turn.interruptedFrameId ?? readEntry(CUT_OFF, turn.runId);
  return typeof id === "string" ? id : null;
}

async function sendFrame(scope: AgentScope, req: ChatRequest, target: SendTarget, user: UserTurn, reply: AssistantTurn): Promise<SendResult> {
  const before = getSession(scope);
  const frame = target.frame!;
  const controller = new AbortController();
  const { signal } = controller;
  const storage = THREAD_KEY(scope);
  const row: FrameRun = { frame, controller, conversationId: null, turns: [], live: true, settling: false };
  update(scope, (s) => ({ ...s, busy: true, frames: [...s.frames, row] }));
  let thread: string | null = null;
  let turns = req.conversationId ? before.turns : [];
  let references = req.conversationId ? before.references : undefined;
  const current = () => target.epoch === epoch;
  const publish = (open = false) => {
    if (!current() || !thread) return;
    const next = [...turns, user, reply];
    update(scope, (s) => ({
      ...s,
      frames: s.frames.map((r) => (r.controller === controller ? { ...r, conversationId: thread, turns: next, references, settling: false } : r)),
      ...(open || s.conversationId === thread ? { conversationId: thread, turns: next, references, thread: "ready" as const, stale: false } : {}),
    }));
  };
  const accept = (id: string) => {
    if (signal.aborted || !current() || thread || (req.conversationId && id !== req.conversationId)) return;
    thread = id;
    rememberThread(storage, id);
    publish(true);
    target.point?.accepted();
    target.accepted?.();
  };
  const ended: SendResult = { end: "ended", withdraw: () => {} };
  try {
    if (before.stale && req.conversationId) {
      const fresh = await getConversation(req.conversationId, before.key).catch(() => null);
      if (fresh) {
        turns = withUnsent(before, req.conversationId, turnsFromMessages(fresh.messages));
        references = referenceIndex(fresh);
      }
    }
    for (let attempt = 0; !signal.aborted; attempt++) {
      const problem = target.checkFrame?.() ?? target.point?.check();
      if (problem) throw new AgentHttpError(400, problem);
      try {
        for await (const event of streamChat(req, signal, accept)) {
          if (!current() || signal.aborted) break;
          if (event.type === "start") accept(event.conversationId);
          if (!thread) continue;
          reply = applyEvent(reply, event);
          if (reply.cutOff && reply.runId) {
            writeEntry(CUT_OFF, reply.runId, frame.id);
            reply = { ...reply, interruptedFrameId: frame.id };
          }
          publish();
        }
        break;
      } catch (e) {
        const settling = e instanceof AgentHttpError && e.status === 409 && e.code === "busy" && e.message === FRAME_SETTLING_MESSAGE;
        if (!settling || !current() || signal.aborted || thread || attempt >= 4) throw e;
        update(scope, (s) => ({ ...s, frames: s.frames.map((r) => (r.controller === controller ? { ...r, settling: true } : r)) }));
        await sleep(1000, signal);
      }
    }
    if (!thread && !signal.aborted) throw new Error("Missing conversation");
    reply = finishTurn(reply, signal.aborted ? "stopped" : "ended");
    return { ...ended, completed: reply.status === "done" };
  } catch (error) {
    const notice = error instanceof AgentHttpError ? error.message : "The agent could not be reached.";
    if (!current() || signal.aborted) {
      reply = finishTurn(reply, "stopped");
      return ended;
    }
    if (!thread) {
      if (req.conversationId && getSession(scope).conversationId === req.conversationId && error instanceof AgentHttpError) {
        if (error.status === 409) update(scope, (s) => ({ ...s, stale: true }));
        if (error.status === 404 && error.code === "not_found") {
          const forget = forgetThread(scope, req.conversationId, storage);
          update(scope, (s) => ({ ...s, ...forget(s) }));
        }
      }
      return { ...ended, end: "invalid", refused: true, notice };
    }
    reply = finishTurn(reply, { error: notice });
    return ended;
  } finally {
    if (current()) {
      publish();
      update(scope, (s) => {
        const frames = s.frames.flatMap((r) => (r.controller !== controller ? [r] : thread && thread !== s.conversationId ? [{ ...r, live: false }] : []));
        return { ...s, frames, busy: frames.some((r) => r.live) };
      });
      if (thread) {
        void refreshReferences(scope, thread);
        // The server creates a conversation from its first message and refuses PATCH until its run ends.
        if (!req.conversationId && (before.busy || target.newFrameThread)) await nameFrameChat(thread, before.key, frame.name, target.epoch);
      }
      if ((thread || signal.aborted) && current()) void refreshThreads(scope);
    }
  }
}

async function nameFrameChat(id: string, key: string, name: string, owner: number) {
  for (let i = 0; i < 5 && owner === epoch; i++) {
    try {
      await renameConversation(id, key, name);
      return;
    } catch (e) {
      if (!(e instanceof AgentHttpError && e.status === 409)) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/** Actor/workspace changes invalidate every prior chat, selection and in-flight request. */
export function resetAgentAuthority() {
  reads.clear();
  for (const c of controllers.values()) c.abort();
  for (const s of sessions.get().values()) for (const r of s.frames) if (r.live) r.controller.abort();
  controllers.clear();
  stoppedAt.clear();
  epoch++;
  sessions.set(new Map());
  blanks.clear();
  listReads.clear();
  libraryDock.set(DOCK_CLOSED);
  openItem.set(null);
}

export const __resetAgentStores=resetAgentAuthority;

// ---------------------------------------------------------------------------
// Library dock
// ---------------------------------------------------------------------------

export interface PinnedContext {
  surface: "library" | "item";
  itemIds: readonly string[];
}
export interface LibraryDockState {
  open: boolean;
  /** Context an "Ask" button pinned; null means "whatever is selected or open now". */
  pinned: PinnedContext | null;
}
const DOCK_CLOSED: LibraryDockState = { open: false, pinned: null };
export const libraryDock = createStore<LibraryDockState>(DOCK_CLOSED);
export const useLibraryDock = () => useSyncExternalStore(libraryDock.subscribe, libraryDock.get, () => DOCK_CLOSED);

export function openLibraryDock(pinned: PinnedContext | null = null) {
  libraryDock.set({ open: true, pinned });
}
export function closeLibraryDock() {
  libraryDock.set((s) => ({ ...s, open: false }));
}
export function clearPinnedContext() {
  libraryDock.set((s) => ({ ...s, pinned: null }));
}

/** The item page or modal open now (ItemAgentActions registers it), so the dock can use it as context. */
export const openItem = createStore<string | null>(null);
export const useOpenItem = () => useSyncExternalStore(openItem.subscribe, openItem.get, () => null);
