"use client";
import { cleanTitle } from "@stash/data/title";
import { AGENT_DEFAULT_MODEL, appPath, itemGridIds, scopeKey, StoredAgentModelSchema, unscopedPath, type AgentContext, type AgentModel, type AgentScope, type AgentToolName, type ChatEvent, type ChatMessage, type ChatRequest, type ClientCommand, type Conversation, type ConversationRef, type GenJob } from "@stash/schema";
import { useSyncExternalStore } from "react";
import { notifyMotionRender } from "@/maker/motion/render-request";
import { FRAME_SETTLING_MESSAGE } from "../frame-settling";
import { AGENT_RUN_EVENT, type AgentRunNotice } from "@/canvas/agent-undo";
import { AgentHttpError, deleteConversation, getConversation, listConversations, renameConversation, streamChat } from "./client";
import { readEntry, writeEntry } from "./generation-history";
import { createStore, lsGet, lsSet, sleep, useStore } from "./shared";
import { resetDrafts } from "./drafts";
import { keptByAssistant } from "./keep-placed";
import { dockThreadActions } from "./thread-actions";
import { applyEvent, finishTurn, newAssistantTurn, turnsFromMessages, type AssistantTurn, type Turn, type TurnPart, type UserTurn } from "./thread";
import { forgetCollection } from "./thread/collection";

function referenceIndex({ refs = [], messages }: { refs?: ConversationRef[]; messages: ChatMessage[] }) {
  const byKey = new Map(refs.map((r) => [r.key, r])), byItem = new Map(refs.flatMap((r) => (r.itemId ? [[r.itemId, r] as const] : [])));
  const approval = new Map<string, ConversationRef>(), estimates = new Map<string, (ConversationRef | undefined)[]>();
  let eventIndex = 0;
  messages.forEach((m, i) => {
    const cards: (ConversationRef | undefined)[] = [];
    estimates.set(m.id, cards);
    for (const e of m.events) {
      if (e.type === "start") estimates.set(e.runId, cards);
      if (e.type === "estimate") { const key = e.estimate.approvalKey, ref = byKey.get(e.callId ? `estimate:${i}:${e.callId}` : key ? `estimate:${key}` : `estimate:#${eventIndex}`); cards.push(ref); if (ref && key) approval.set(key, ref); }
      eventIndex++;
    }
  });
  const job = (j: GenJob) => byKey.get(`job:${j.id}`) ?? (j.approvalKey ? approval.get(j.approvalKey) : undefined) ?? byItem.get(j.itemId);
  const card = (turn: AssistantTurn, part: TurnPart) => part.kind === "generation" ? job(part.job) : part.kind !== "estimate" ? undefined : part.estimate.approvalKey ? approval.get(part.estimate.approvalKey) : estimates.get(turn.runId ?? turn.id)?.[turn.parts.filter((p) => p.kind === "estimate").indexOf(part)];
  const readyIn = (turn: AssistantTurn) => {
    const shown = new Set<ConversationRef | undefined>();
    for (const part of turn.parts) {
      if (part.kind === "tool" && part.status === "ok") part.items?.forEach((it) => shown.add(byItem.get(it.itemId)));
      if (part.kind === "panel" && part.libraryId === "chat") itemGridIds(part.source).forEach((id) => shown.add(byItem.get(id)));
      shown.add(card(turn, part));
    }
    return [...shown].filter((r): r is ConversationRef => r?.status === "ready" && !!r.itemId).sort((a, b) => a.n - b.n);
  };
  return { refs, byItem, card, job, readyIn };
}

type ThreadState = "idle" | "loading" | "ready" | "empty" | "new" | "failed";
export type ThreadOpKind = "restore" | "open" | "delete" | "rename";
type UnsentTurn = { conversationId: string | null; user: UserTurn; reply: AssistantTurn };
export interface ChatSession {
  key: string; scope: AgentScope; turns: Turn[]; references?: ReturnType<typeof referenceIndex>; numbering?: symbol; busy: boolean; frames: FrameRun[];
  conversationId: string | null; model: AgentModel; thread: ThreadState; threads: Conversation[] | null;
  threadsNote: string | null; listNote: string | null; op: { readonly kind: ThreadOpKind | "list" } | null; stale: boolean; unsent: UnsentTurn[];
}
export interface FrameRun { frame: { id: string; name: string }; controller: AbortController; conversationId: string | null; turns: Turn[]; references?: ChatSession["references"]; live: boolean; settling: boolean; }

const MODEL_KEY = (key: string) => `stash.agent.model.${key}`;
const storedModel = (key: string): AgentModel => { const p = appPath("/") === "/" ? StoredAgentModelSchema.safeParse(lsGet(MODEL_KEY(key))) : null; return p?.success ? p.data : AGENT_DEFAULT_MODEL; };
const THREAD_KEY = (scope: AgentScope) => {
  const base = appPath("/");
  if (scope.type === "library") return base === "/" ? "stash:agent-thread:library" : `stash:agent-thread:${base}library`;
  return base === "/" ? `stash.agent.thread.${scopeKey(scope)}` : `stash.agent.thread.${base}${scopeKey(scope)}`;
};

/**
 * Where a live UI command came from and how long it may run. `base` is the address base ("/" or "/w/<id>") of the
 * page that started the run: acknowledgements and paths use it, never the base the tab shows later. `expiresAt` is a
 * Date.now() time from the server's expiresInMs (null when an older server sent none). The workspace and canvas are
 * the server's origin, or what this tab knew of the run when the server sent none.
 */
export interface ClientCommandMeta {
  readonly base: string;
  readonly expiresAt: number | null;
  readonly workspaceId: string | null;
  readonly canvasId: string | null;
  /**
   * Aborted the moment the run's stream is stopped or ends: the server has then settled its commands, so a command
   * must not act, or be acknowledged, from then on, and one that has pushed a navigation discards it at once. Absent:
   * never.
   */
  readonly signal?: AbortSignal;
  /**
   * Called once the server has confirmed the acknowledgement of a command that asked for a new chat (NEW_CHAT_ACTION),
   * and never on a guess: the run starts the new chat when it has finished and this has been called, in either order.
   * Absent: this command came from no chat run that can do so.
   */
  readonly newChatConfirmed?: () => void;
}
/** The activate_action id that starts a new chat once the reply that asked for it has finished. */
export const NEW_CHAT_ACTION = "chat:new";
export const isNewChatCommand = (command: ClientCommand): boolean => command.type === "activate_action" && command.actionId === NEW_CHAT_ACTION;
export type ClientCommandRefusalReason = "expired" | "displaced" | "workspace_mismatch" | "unavailable";
export interface ClientCommandRefusal { readonly reason: ClientCommandRefusalReason; readonly error: string }
export type ClientCommandExecutor = (commandId: string, command: ClientCommand, meta: ClientCommandMeta) => void | Promise<unknown>;
/** Acknowledges a command the tab refused before running it. Nothing of the command has run. */
export type ClientCommandRefuser = (commandId: string, command: ClientCommand, refusal: ClientCommandRefusal, meta: ClientCommandMeta) => void;

/**
 * The chat stream that delivered a command. A stopped or finished stream's commands are dead: the server settled them.
 * `ended` aborts when the run is stopped (its controller's signal) or its stream ends, whichever comes first.
 * `offset` is the smallest (receipt - issuedAt) seen on it: transit and delay plus the difference between the clocks.
 * `kept`: a tool on it may have saved drafts to the library. Read again once, at its end: a run can place many pictures.
 */
interface CommandStream { readonly base: string; readonly scope: AgentScope; readonly ended: AbortController; readonly newChatConfirmed?: () => void; offset: number | null; kept?: boolean }
/** `refusal`: refused on receipt (the tab is keeping as many command ids as it can; see receiveClientCommand). */
interface QueuedCommand { readonly commandId: string; readonly command: ClientCommand; readonly meta: ClientCommandMeta; readonly stream: CommandStream; readonly displaced?: boolean; readonly refusal?: ClientCommandRefusal }
function commandStream(scope: AgentScope, signal: AbortSignal, newChatConfirmed?: () => void): CommandStream {
  const ended = new AbortController();
  // A stop reaches the commands in the same call: abort listeners run synchronously.
  if (signal.aborted) ended.abort();
  else signal.addEventListener("abort", () => ended.abort(), { once: true });
  return { base: appPath("/"), scope, ended, newChatConfirmed, offset: null };
}
const endCommandStream = (stream: CommandStream) => { stream.ended.abort(); if (stream.kept) void keptByAssistant(); };

const MAX_PENDING_CLIENT_COMMANDS = 16;
/**
 * The most command ids kept at once, of commands let run and, apart, of commands refused for want of room. None is
 * forgotten to make room: past this, new commands are refused instead.
 */
const MAX_LIVE_COMMAND_IDS = 4096;
/** How long after its deadline an id is still remembered, for a replay on a stream whose clock offset differs. */
const REMEMBER_PAST_DEADLINE_MS = 60_000;
/** How long an id without a deadline (an older server) is remembered. */
const REMEMBER_WITHOUT_DEADLINE_MS = 30 * 60_000;
const CANVAS_COMMANDS: ReadonlySet<ClientCommand["type"]> = new Set(["focus_nodes", "set_viewport", "open_inspector", "activate_action", "interact_preview"]);
let clientCommandExecutor: ClientCommandExecutor | null = null;
let clientCommandRefuser: ClientCommandRefuser | null = null;
const pendingClientCommands: QueuedCommand[] = [];
/** Commands pushed out of the full queue by newer ones; refused as displaced when a bridge mounts. */
const displacedClientCommands: QueuedCommand[] = [];
/** Command ids this tab has run or queued, each with the time after which it may be forgotten. */
const seenCommandIds = new Map<string, number>();
/** Command ids refused because seenCommandIds was full, kept the same way, so a replay of one is refused again. */
const refusedCommandIds = new Map<string, number>();
/** The ids of both by that time, soonest first (a binary heap), so forgetting costs O(log n) per id, never a scan. */
const seenCommandExpiry: { readonly id: string; readonly until: number }[] = [];
/**
 * Only once refusedCommandIds is full too: until the last command refused without its id kept could no longer run,
 * new commands are refused, since a replay of that one must not run either.
 */
let refuseNewCommandsUntil = -Infinity;

const workspaceOfBase = (base: string) => /^\/w\/([A-Za-z0-9_-]+)$/.exec(base)?.[1] ?? null;
function canvasOfPath(pathname: string): string | null {
  const raw = /^\/canvas\/([^/?#]+)/.exec(unscopedPath(pathname))?.[1];
  if (raw === undefined) return null;
  try { return decodeURIComponent(raw); } catch { return raw; }
}
/** The canvas this tab shows: the mounted canvas view (also under an item modal), else the one in the address. */
function shownCanvasId(): string | null {
  const host = document.querySelector('[data-testid="canvas-host"]');
  return host ? host.getAttribute("data-canvas-id") : canvasOfPath(window.location.pathname);
}

/**
 * The deadline counts from when the server issued the command: issuedAt plus the budget, on the tab's clock. A
 * positive (receipt - issuedAt) can be a command held up on the way (a suspended tab, a busy main thread) as much as a
 * tab clock that runs ahead, and one command cannot tell them apart, so it never extends the deadline: a held-up
 * command, the stream's first included, gets no fresh budget. A negative offset can only be a tab clock that runs
 * behind, so the smallest one the stream has shown moves the deadline back by that much. A tab clock that runs ahead
 * shortens every budget by its lead; past the budget, commands are refused as expired rather than run late.
 */
function deadlineOf(e: Extract<ChatEvent, { type: "client_command" }>, stream: CommandStream, receivedAt: number): number | null {
  if (e.expiresInMs === undefined) return null;
  const issued = e.issuedAt ? Date.parse(e.issuedAt) : NaN;
  if (!Number.isFinite(issued)) return receivedAt + e.expiresInMs;
  const offset = receivedAt - issued;
  stream.offset = stream.offset === null ? offset : Math.min(stream.offset, offset);
  return issued + Math.min(stream.offset, 0) + e.expiresInMs;
}

function commandMeta(e: Extract<ChatEvent, { type: "client_command" }>, stream: CommandStream): ClientCommandMeta {
  return {
    base: stream.base,
    expiresAt: deadlineOf(e, stream, Date.now()),
    workspaceId: e.origin ? e.origin.workspaceId : workspaceOfBase(stream.base),
    canvasId: e.origin ? e.origin.canvasId : stream.scope.type === "canvas" ? stream.scope.canvasId : null,
    signal: stream.ended.signal,
    newChatConfirmed: stream.newChatConfirmed,
  };
}

/**
 * Why this tab must not run a command now, checked before anything of it runs: past its deadline, issued for another
 * workspace or canvas than the tab shows, or pushed out of the queue by newer commands. Null: it may run.
 */
export function clientCommandRefusal(command: ClientCommand, meta: ClientCommandMeta, scope?: AgentScope): ClientCommandRefusal | null {
  if (meta.expiresAt !== null && Date.now() >= meta.expiresAt) {
    return { reason: "expired", error: "The command's deadline passed before this tab could run it." };
  }
  const baseWorkspace = workspaceOfBase(meta.base);
  if (baseWorkspace !== null && meta.workspaceId !== baseWorkspace) {
    return { reason: "workspace_mismatch", error: "The command was issued for another workspace than the page that started the run." };
  }
  if (typeof window !== "undefined" && appPath("/") !== meta.base) {
    return { reason: "workspace_mismatch", error: "This tab has moved to another workspace since the command was issued." };
  }
  if (scope && (scope.type === "canvas" ? scope.canvasId : null) !== meta.canvasId) {
    return { reason: "workspace_mismatch", error: "The command was issued for another canvas than the chat that received it." };
  }
  // A canvas command acts only on the canvas its run was issued for. A run with no canvas (a library chat) has no
  // authority over a canvas the tab shows now; off a canvas, its preview and chrome commands still run. A new chat is not a canvas command: it acts on
  // the run's own chat, whatever the tab shows.
  if (CANVAS_COMMANDS.has(command.type) && !isNewChatCommand(command) && typeof window !== "undefined" && shownCanvasId() !== meta.canvasId) {
    return {
      reason: "workspace_mismatch",
      error: meta.canvasId === null
        ? "The command was issued without a canvas, so it cannot act on the canvas this tab shows."
        : "This tab no longer shows the canvas the command was issued for.",
    };
  }
  return null;
}

function pushCommandExpiry(id: string, until: number): void {
  const heap = seenCommandExpiry;
  heap.push({ id, until });
  for (let i = heap.length - 1; i > 0; ) {
    const parent = (i - 1) >> 1;
    if (heap[parent]!.until <= heap[i]!.until) break;
    [heap[parent], heap[i]] = [heap[i]!, heap[parent]!];
    i = parent;
  }
}

function popCommandExpiry(): { readonly id: string; readonly until: number } {
  const heap = seenCommandExpiry;
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    for (let i = 0; ; ) {
      const left = 2 * i + 1;
      let min = i;
      if (left < heap.length && heap[left]!.until < heap[min]!.until) min = left;
      if (left + 1 < heap.length && heap[left + 1]!.until < heap[min]!.until) min = left + 1;
      if (min === i) break;
      [heap[min], heap[i]] = [heap[i]!, heap[min]!];
      i = min;
    }
  }
  return top;
}

/** Forgets the ids whose time has passed: a replay of one is past its deadline, so it is refused as expired anyway. */
function forgetPastCommandIds(now: number): void {
  while (seenCommandExpiry.length > 0 && seenCommandExpiry[0]!.until <= now) {
    const { id, until } = popCommandExpiry();
    if (seenCommandIds.get(id) === until) seenCommandIds.delete(id);
    if (refusedCommandIds.get(id) === until) refusedCommandIds.delete(id);
  }
}

/** The run's stream was stopped or has ended, so the server has already settled its commands. */
const streamCancelled = (stream: CommandStream) => stream.ended.signal.aborted;

function runQueuedCommand(entry: QueuedCommand, executor: ClientCommandExecutor) {
  // Cancelled: no run and no ack. The bridge checks the same again after any await before its command acts.
  if (streamCancelled(entry.stream)) return;
  const refusal = clientCommandRefusal(entry.command, entry.meta, entry.stream.scope)
    ?? entry.refusal
    ?? (entry.displaced ? { reason: "displaced" as const, error: "Newer commands took this command's place before this tab could run it." } : null);
  if (refusal) {
    try { clientCommandRefuser?.(entry.commandId, entry.command, refusal, entry.meta); } catch { /* the server times out instead */ }
    return;
  }
  try {
    void executor(entry.commandId, entry.command, entry.meta);
  } catch {
    // Keep draining remaining queued commands.
  }
}

/**
 * The tab's command bridge. Commands that arrived before it mounted are drained in order, each checked again first:
 * a command from a stopped or ended run is dropped, and an expired, displaced or cross-workspace one is refused through
 * `refuse` instead of run.
 */
export function registerClientCommandExecutor(executor: ClientCommandExecutor | null, refuse?: ClientCommandRefuser): () => void {
  clientCommandExecutor = executor;
  clientCommandRefuser = executor ? (refuse ?? null) : null;
  if (executor) {
    for (const item of displacedClientCommands.splice(0)) runQueuedCommand(item, executor);
    const queued = pendingClientCommands.splice(0, pendingClientCommands.length);
    for (const item of queued) {
      if (clientCommandExecutor !== executor) break;
      runQueuedCommand(item, executor);
    }
  }
  return () => { if (clientCommandExecutor === executor) { clientCommandExecutor = null; clientCommandRefuser = null; } };
}

/**
 * Takes a command off the stream. Its id is kept until a minute past its deadline (30 minutes for one without), so a
 * replay is dropped while the command could still run; after that, a replay is refused as expired before it runs.
 * A kept id is never forgotten early: once MAX_LIVE_COMMAND_IDS are kept, a new command is refused as unavailable
 * instead, and its id is kept apart for as long, so a replay of it is refused again rather than run once there is room.
 * New commands run again as soon as kept ids are past their time. Only if the refused ids fill up too is every new
 * command refused until the last one refused without its id kept is past its own time.
 */
function receiveClientCommand(e: Extract<ChatEvent, { type: "client_command" }>, stream: CommandStream) {
  // Replayed: a command id this tab has already run or queued never runs again while it could still run.
  if (seenCommandIds.has(e.commandId)) return;
  const now = Date.now();
  forgetPastCommandIds(now);
  const meta = commandMeta(e, stream);
  // A deadline counted from receipt (no issuedAt) restarts on a replay, so such an id is kept as if it had none.
  const expiresAt = e.issuedAt ? meta.expiresAt : null;
  const until = (expiresAt ?? now + REMEMBER_WITHOUT_DEADLINE_MS) + REMEMBER_PAST_DEADLINE_MS;
  let entry: QueuedCommand = { commandId: e.commandId, command: e.command, meta, stream };
  const refusedBefore = refusedCommandIds.has(e.commandId);
  if (!refusedBefore && seenCommandIds.size < MAX_LIVE_COMMAND_IDS && now >= refuseNewCommandsUntil) {
    seenCommandIds.set(e.commandId, until);
    pushCommandExpiry(e.commandId, until);
  } else {
    if (refusedBefore) {
      // A replay of a command refused before: refused again, whatever room there is now.
    } else if (refusedCommandIds.size < MAX_LIVE_COMMAND_IDS) {
      refusedCommandIds.set(e.commandId, until);
      pushCommandExpiry(e.commandId, until);
    } else {
      refuseNewCommandsUntil = Math.max(refuseNewCommandsUntil, until);
    }
    entry = { ...entry, refusal: { reason: "unavailable", error: "This tab is keeping track of as many live commands as it can, so it refused this one rather than forget one that could still be replayed." } };
  }
  if (clientCommandExecutor) {
    runQueuedCommand(entry, clientCommandExecutor);
    return;
  }
  if (pendingClientCommands.length >= MAX_PENDING_CLIENT_COMMANDS) {
    displacedClientCommands.push({ ...pendingClientCommands.shift()!, displaced: true });
    if (displacedClientCommands.length > MAX_PENDING_CLIENT_COMMANDS) displacedClientCommands.shift();
  }
  pendingClientCommands.push(entry);
}

const WORKSPACE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  "create_board",
  "update_board",
  "delete_board",
  "merge_boards",
  "duplicate_board",
  "reorder_boards",
  "set_board_prefs",
  "manage_saves",
  "create_item",
  "update_item",
  "delete_item",
  "crop_item",
  "set_favorite",
  "manage_pills",
  "save_web_asset",
  "create_canvas",
  "rename_canvas",
  "delete_canvas",
  "undo_run",
]);

/** Tools whose use of a draft saves it to the library, on the server. The page only shows it, once the run is over. */
const KEEPING_TOOLS: ReadonlySet<string> = new Set<AgentToolName>([
  "place_item", "place_assets", "add_layer", "replace_image", "make_storyboard", "make_app_screens", "make_clip", "compose_ad", "make_brand_kit",
  "build_site", "change_site", "rebuild_site_section", "manage_saves", "set_favorite",
]);

/** Tells the open canvas where a run from this page starts, what it left to undo and when it ends. */
function announceRun(scope: AgentScope, run: number, notice: { phase: "start" | "end" | "reset" } | { phase: "receipt"; receiptId: string; canvas: string | null }) {
  if (scope.type !== "canvas" || typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<AgentRunNotice>(AGENT_RUN_EVENT, { detail: { canvasId: scope.canvasId, run, ...notice } }));
}

function dispatchSideEffects(scope: AgentScope, e: ChatEvent, stream: CommandStream, run: number) {
  if (e.type === "receipt" && e.undoable) announceRun(scope, run, { phase: "receipt", receiptId: e.receiptId, canvas: e.canvas ?? null });
  if (e.type === "tool_result" && e.ok && (e.name === "undo_run" || e.noUndo)) announceRun(scope, run, { phase: "reset" });
  if (e.type === "client_command") {
    receiveClientCommand(e, stream);
    return;
  }
  if (typeof window === "undefined" || e.type !== "tool_result" || !e.ok) return;
  if (e.name === "manage_chrome") {
    window.dispatchEvent(new CustomEvent("stash:chrome-updated"));
  } else if (e.name === "create_component" || e.name === "update_component") {
    const m = /\b(cmp_[A-Za-z0-9_-]+)\b/.exec(e.summary);
    window.dispatchEvent(new CustomEvent("stash:component-updated", { detail: { artifactId: m?.[1] } }));
  } else if (e.name === "manage_picks") {
    window.dispatchEvent(new CustomEvent("stash:picks-updated", { detail: { canvasId: scope.type === "canvas" ? scope.canvasId : undefined } }));
  }
  if (WORKSPACE_MUTATION_TOOLS.has(e.name)) {
    window.dispatchEvent(new CustomEvent("stash:workspace-mutated", { detail: { tool: e.name } }));
  }
  if (KEEPING_TOOLS.has(e.name)) stream.kept = true;
}

export function markReceiptUndone(scope: AgentScope, receiptId: string, undoSummary?: string) {
  update(scope, (s) => ({
    ...s,
    turns: s.turns.map((t) => (t.role === "assistant" && t.receipt?.receiptId === receiptId ? { ...t, receipt: { ...t.receipt, undone: true, undoable: false, ...(undoSummary ? { undoSummary } : {}) } } : t)),
  }));
}
const withoutUnsent = (turns: Turn[], drafts: UnsentTurn[]) => turns.filter((t) => !drafts.some((d) => d.user.id === t.id || d.reply.id === t.id));
const withUnsent = (s: ChatSession, id: string, turns: Turn[]) => [...turns, ...s.unsent.filter((t) => t.conversationId === id).flatMap((t) => [t.user, t.reply])];
const loadedThread = (id: string, r: Awaited<ReturnType<typeof getConversation>>, extra: Partial<ChatSession> = {}) => (x: ChatSession): Partial<ChatSession> => ({ conversationId: id, references: referenceIndex(r), turns: withUnsent(x, id, turnsFromMessages(r.messages)), thread: "ready", stale: false, ...extra });

const sessions = createStore<ReadonlyMap<string, ChatSession>>(new Map());
const controllers = new Map<string, AbortController>(), blanks = new Map<string, ChatSession>(), reads = new Map<string, symbol>(), listReads = new Map<string, Promise<Conversation[]>>(), stoppedAt = new Map<string, number>();
let seq = 0, epoch = 0;
const nextId = () => `t${++seq}`;
const blank = (scope: AgentScope): ChatSession => ({ key: scopeKey(scope), scope, turns: [], busy: false, frames: [], conversationId: null, model: storedModel(scopeKey(scope)), thread: "idle", threads: null, threadsNote: null, listNote: null, op: null, stale: false, unsent: [] });
const update = (scope: AgentScope, fn: (s: ChatSession) => ChatSession) => { const key = scopeKey(scope); sessions.set((m) => new Map(m).set(key, fn(m.get(key) ?? blank(scope)))); };
const updateRunning = (scope: AgentScope, turnId: string, fn: (t: AssistantTurn) => AssistantTurn) => update(scope, (s) => ({ ...s, turns: s.turns.map((t) => (t.id === turnId && t.role === "assistant" ? fn(t) : t)) }));

export const getSession = (scope: AgentScope): ChatSession => sessions.get().get(scopeKey(scope)) ?? blank(scope);
export function useChatSession(scope: AgentScope): ChatSession {
  const key = scopeKey(scope), read = () => sessions.get().get(key) ?? blanks.get(key) ?? (blanks.set(key, blank(scope)), blanks.get(key)!);
  return useSyncExternalStore(sessions.subscribe, read, read);
}
export function setModel(scope: AgentScope, model: AgentModel) { if (appPath("/") === "/") lsSet(MODEL_KEY(scopeKey(scope)), model); update(scope, (s) => ({ ...s, model })); }
export function clearUnsent(scope: AgentScope, id: string) { update(scope, (s) => { const d = s.unsent.find((t) => t.user.id === id); return d ? { ...s, turns: withoutUnsent(s.turns, [d]), unsent: s.unsent.filter((t) => t !== d) } : s; }); }

export async function refreshReferences(scope: AgentScope, id: string) {
  const before = getSession(scope);
  if (before.conversationId !== id) return;
  const token = Symbol(); reads.set(before.key, token);
  update(scope, (s) => ({ ...s, numbering: token }));
  try {
    const detail = await getConversation(id, before.key), cur = getSession(scope);
    if (reads.get(before.key) === token && cur.conversationId === id && cur.references === before.references) update(scope, (s) => ({ ...s, references: referenceIndex(detail) }));
  } catch { /* keep last snapshot */ } finally {
    if (reads.get(before.key) === token) reads.delete(before.key);
    if (getSession(scope).numbering === token) update(scope, (s) => ({ ...s, numbering: undefined }));
  }
}
/** Kept in place of a chat id after New chat, so a reload stays on the empty chat until something is sent or opened. */
const FRESH = "new";
export function resetSession(scope: AgentScope) {
  lsSet(THREAD_KEY(scope), FRESH);
  if (controllers.has(scopeKey(scope))) stopChat(scope);
  for (const r of getSession(scope).frames) if (!r.conversationId) r.controller.abort();
  const s = getSession(scope);
  update(scope, (x) => ({ ...blank(scope), frames: x.frames, busy: x.busy, model: x.model, threads: x.threads, threadsNote: x.threadsNote, listNote: x.listNote, unsent: x.unsent.filter((t) => t.conversationId !== null), thread: "new", op: x.op?.kind === "delete" || x.op?.kind === "rename" ? x.op : null }));
  if (s.op?.kind === "restore" && s.threads === null) void refreshThreads(scope);
}

const unbuilt = (e: unknown) => e instanceof AgentHttpError && e.status === 501;
const LIST_NOTES = ["Chat history is not available yet.", "Chat history could not be loaded."] as const;
const listNoteOf = (e: unknown) => (unbuilt(e) ? LIST_NOTES[0] : LIST_NOTES[1]);
const listOk = (note: string | null) => ((LIST_NOTES as readonly string[]).includes(note ?? "") ? null : note);
const OPEN_FAILED = "That chat could not be opened. Try again.", shows = (s: ChatSession) => s.thread === "ready" || s.turns.length > 0;
function readList(key: string): Promise<Conversation[]> {
  const p = listConversations(key), clear = () => void (listReads.get(key) === p && listReads.delete(key));
  listReads.set(key, p); p.then(clear, clear); return p;
}
function take(scope: AgentScope, kind: ThreadOpKind | "list", adopt = false) {
  const s = getSession(scope);
  if (pendingOp(s) || (kind !== "list" && s.busy)) return null;
  const token = { kind }, relist = kind !== "list" && !adopt && s.op?.kind === "list", loading = kind === "restore" || (kind === "open" && !shows(s));
  update(scope, (x) => ({ ...x, op: token, ...(loading ? { thread: "loading" as const, threadsNote: null } : {}) }));
  const owns = () => getSession(scope).op === token;
  const end = (patch: Partial<ChatSession> | ((s: ChatSession) => Partial<ChatSession>) = {}) => {
    if (!owns()) return false;
    update(scope, (x) => ({ ...x, ...(typeof patch === "function" ? patch(x) : patch), op: null }));
    if (relist) void refreshThreads(scope);
    return true;
  };
  return { owns, end };
}

export async function refreshThreads(scope: AgentScope): Promise<void> {
  const op = take(scope, "list");
  if (!op) return;
  try { const threads = await readList(scopeKey(scope)); op.end((s) => ({ threads, threadsNote: listOk(s.threadsNote), listNote: null })); }
  catch (e) { const note = listNoteOf(e); op.end((s) => ({ threads: s.threads ?? [], threadsNote: listOk(s.threadsNote) ?? note, listNote: note })); }
}
export async function ensureThreads(scope: AgentScope): Promise<void> {
  const s = getSession(scope), pending = s.op?.kind === "list" ? listReads.get(scopeKey(scope)) : undefined;
  if (pending) return void (await pending.catch(() => undefined));
  if (s.threads === null || s.listNote !== null) return refreshThreads(scope);
}
export const pendingOp = (s: ChatSession): ThreadOpKind | null => (s.op && s.op.kind !== "list" ? s.op.kind : null);
export const sendBlocked = (s: ChatSession): ThreadOpKind | "failed" | null => pendingOp(s) ?? (s.thread === "failed" ? "failed" : null);

export async function restoreThread(scope: AgentScope): Promise<void> {
  const s = getSession(scope);
  if (s.busy || s.conversationId || s.turns.length) return ensureThreads(scope);
  if (lsGet(THREAD_KEY(scope)) === FRESH) { if (s.thread === "idle") update(scope, (x) => ({ ...x, thread: "new" })); return ensureThreads(scope); }
  const isLibrary = scope.type === "library";
  const key = scopeKey(scope), joined = s.op?.kind === "list" ? listReads.get(key) : undefined, loaded = s.threads !== null && s.listNote === null ? s.threads : null, op = take(scope, "restore", !!joined);
  if (!op) return;
  const storageKey = THREAD_KEY(scope), failList = (e: unknown) => op.end((x) => ({ threads: x.threads ?? [], threadsNote: listNoteOf(e), listNote: listNoteOf(e), thread: isLibrary ? "idle" : unbuilt(e) ? "empty" : "failed" }));
  let list: Conversation[];
  try { list = joined ? await joined : (loaded ?? (await readList(key))); } catch (e) { return void failList(e); }
  if (!op.owns()) return;
  update(scope, (x) => ({ ...x, threads: list, threadsNote: null, listNote: null }));
  const remembered = lsGet(storageKey);
  for (let pick = remembered ?? list[0]?.id, relisted = false; pick; ) {
    const id = pick;
    try {
      const r = await getConversation(id, key);
      if (!op.owns()) return;
      lsSet(storageKey, id); return void op.end(loadedThread(id, r));
    } catch (e) {
      if (!op.owns()) return;
      if (!(e instanceof AgentHttpError && e.status === 404) || relisted) return void op.end({ conversationId: e instanceof AgentHttpError && e.status === 404 ? null : id, thread: isLibrary ? "idle" : "failed", threadsNote: OPEN_FAILED });
      if (id === remembered) lsSet(storageKey, null);
      relisted = true;
      try { list = await listConversations(key); } catch (e2) { return void failList(e2); }
      if (!op.owns()) return;
      update(scope, (x) => ({ ...x, threads: list }));
      pick = list.find((c) => c.id !== id)?.id;
    }
  }
  op.end({ thread: isLibrary ? "idle" : "empty" });
}
export async function openThread(scope: AgentScope, id: string): Promise<"opened" | "failed" | "stale"> {
  const s = getSession(scope), cached = s.frames.find((r) => r.conversationId === id);
  if (cached && !pendingOp(s) && !controllers.has(s.key)) { openFrameRun(scope, cached); return "opened"; }
  const op = take(scope, "open");
  if (!op) return "stale";
  const storageKey = THREAD_KEY(scope);
  try {
    const r = await getConversation(id, scopeKey(scope));
    if (!op.owns()) return "stale";
    lsSet(storageKey, id); op.end(loadedThread(id, r, { threadsNote: null })); return "opened";
  } catch (e) {
    if (!op.owns()) return "stale";
    if (e instanceof AgentHttpError && e.status === 404) {
      if (lsGet(storageKey) === id) lsSet(storageKey, null);
      op.end((x) => ({ threads: x.threads?.filter((c) => c.id !== id) ?? null, threadsNote: "That chat no longer exists.", ...(x.conversationId === id || x.thread === "loading" ? { conversationId: null, references: undefined, turns: [], thread: "new" as const, stale: false } : {}) }));
    } else op.end((x) => (shows(x) ? { threadsNote: OPEN_FAILED } : { conversationId: id, turns: [], thread: "failed", threadsNote: OPEN_FAILED }));
    return "failed";
  }
}
export async function renameThread(scope: AgentScope, id: string, title: string): Promise<void> {
  const clean = cleanTitle(title), op = clean ? take(scope, "rename") : null;
  if (!op) return;
  try { const c = await renameConversation(id, scopeKey(scope), clean); op.end((s) => ({ threads: s.threads?.map((x) => (x.id === id ? c : x)) ?? null, threadsNote: null })); }
  catch (e) { op.end({ threadsNote: e instanceof AgentHttpError ? e.message : "That chat could not be renamed." }); }
}
function forgetThread(scope: AgentScope, id: string, storageKey: string | null, keep: readonly string[] = []): (s: ChatSession) => Partial<ChatSession> {
  if (lsGet(storageKey) === id) lsSet(storageKey, null);
  forgetCollection(scopeKey(scope), id);
  return (x) => ({ threads: x.threads?.filter((c) => c.id !== id) ?? null, frames: x.frames.filter((r) => r.conversationId !== id), ...(x.conversationId === id ? { conversationId: null, references: undefined, turns: x.turns.filter((t) => keep.includes(t.id)), thread: "new" as const, stale: false } : {}) });
}
export async function deleteThread(scope: AgentScope, id: string): Promise<boolean> {
  const op = take(scope, "delete");
  if (!op) return false;
  try { await deleteConversation(id, scopeKey(scope)); } catch (e) { op.end({ threadsNote: e instanceof AgentHttpError ? e.message : "That chat could not be deleted." }); return false; }
  return op.owns() && op.end((s) => ({ ...forgetThread(scope, id, THREAD_KEY(scope))(s), threadsNote: null }));
}

export const frameToStop = (active: FrameRun[], conversationId: string | null) => active.find((r) => conversationId && r.conversationId === conversationId) ?? (active.length === 1 ? active[0] : undefined);
export function stopChat(scope: AgentScope, frameRun?: FrameRun) {
  const s = getSession(scope), active = s.frames.filter((r) => r.live), row = frameRun ?? frameToStop(active, s.conversationId);
  if (row) { if (active.some((r) => r.controller === row.controller)) { if (active.length === 1) stoppedAt.set(s.key, Date.now()); row.controller.abort(); } return; }
  const key = scopeKey(scope), ctl = controllers.get(key);
  if (!ctl) return;
  ctl.abort(); controllers.delete(key); stoppedAt.set(key, Date.now());
  update(scope, (x) => ({ ...x, busy: false, turns: x.turns.map((t) => (t.role === "assistant" && t.status === "running" ? finishTurn(t, "stopped") : t)) }));
}

export interface SendTarget { pictures?: import("./dock/Pictures").ChatPicture[]; frame?: FrameRun["frame"]; newFrameThread?: boolean; checkFrame?: () => string | null; accepted?: () => void; point?: { mark: NonNullable<ChatRequest["mark"]>; check: () => string | null; accepted: () => void }; autonomous?: boolean; conversationId: string | null; epoch: number; }
export const sendTarget = (scope: AgentScope): SendTarget => ({ conversationId: getSession(scope).conversationId, epoch });
interface SendResult { end: "ended" | "busy" | "gone" | "invalid"; notice?: string; completed?: boolean; refused?: boolean; reply?: AssistantTurn; withdraw: () => void; }
const lastCompletedReply = new Map<string, AssistantTurn>();
export const takeLastChatReply = (scope: AgentScope): AssistantTurn | null => {
  const key = scopeKey(scope);
  const reply = lastCompletedReply.get(key) ?? null;
  lastCompletedReply.delete(key);
  return reply;
};

export function startChat(scope: AgentScope, message: string, context: AgentContext, target?: SendTarget, pickedRefs?: number[]): Promise<SendResult> | null {
  const text = message.trim(), key = scopeKey(scope), s = getSession(scope), frame = target?.frame, live = s.frames.filter((r) => r.live);
  if ((!text && !target?.pictures?.length) || sendBlocked(s)) return null;
  if (frame && (scope.type !== "canvas" || context.selectedNodeIds.length !== 1 || context.selectedNodeIds[0] !== frame.id)) return null;
  if (s.busy && (!frame || live.length !== 1 || !live[0]!.conversationId || live[0]!.frame.id === frame.id)) return null;
  if (target && (target.epoch !== epoch || target.conversationId !== s.conversationId)) return null;
  const userTurn: UserTurn = { id: nextId(), role: "user", text, context, ...(target?.pictures?.length && { files: target.pictures.map(p => p.shown ?? p.file) }) }, reply = newAssistantTurn(nextId());
  const req: ChatRequest = { scope, message: text, context, ...(target?.pictures?.length && { attachments: target.pictures.map(p => p.id) }), model: s.model, ...(s.conversationId && !target?.newFrameThread && !live.some((r) => r.conversationId === s.conversationId) ? { conversationId: s.conversationId } : {}), ...(frame && { parallel: true }), ...(target?.point && { mark: target.point.mark }), ...(target?.autonomous !== undefined ? { autonomous: target.autonomous } : {}), ...(s.conversationId && pickedRefs?.length ? { pickedRefs } : {}) };
  if (target?.frame) return sendFrame(scope, req, target, userTurn, reply);
  const ctl = new AbortController(); controllers.set(key, ctl);
  update(scope, (x) => { const last = x.turns.at(-1), turns = !x.conversationId && last?.role === "assistant" && last.status === "stopped" ? x.turns.slice(0, -2) : x.turns; return { ...x, busy: true, thread: "ready", turns: [...turns, userTurn, reply] }; });
  return runChat(scope, req, s.stale, s.thread, userTurn, reply, ctl, target?.point, target?.accepted);
}
export const sendChat = Object.assign(
  (scope: AgentScope, message: string, context: AgentContext): Promise<SendResult["end"] | "refused"> => {
    const key = scopeKey(scope);
    lastCompletedReply.delete(key);
    return startChat(scope, message, context)?.then((r) => {
      if (r.reply) lastCompletedReply.set(key, r.reply);
      return r.end;
    }) ?? Promise.resolve("refused");
  },
  { takeLastReply: takeLastChatReply },
);

async function runChat(scope: AgentScope, req: ChatRequest, stale: boolean, was: ThreadState, userTurn: UserTurn, reply: AssistantTurn, ctl: AbortController, point?: SendTarget["point"], onAccepted?: () => void): Promise<SendResult> {
  const key = scopeKey(scope), storageKey = THREAD_KEY(scope), runEpoch = epoch, mine = () => controllers.get(key) === ctl, commands = commandStream(scope, ctl.signal, () => { confirmed = true; onConfirmed?.(); });
  let currentReply: AssistantTurn = reply;
  const result = (end: SendResult["end"]): SendResult => ({ end, reply: currentReply, withdraw: () => update(scope, (x) => ({ ...x, turns: x.turns.filter((t) => t.id !== userTurn.id && t.id !== reply.id), unsent: x.unsent.filter((t) => t.user.id !== userTurn.id) })) });
  let thread = req.conversationId ?? null, accepted = false, failed = false, completed = false, confirmed = false, onConfirmed: (() => void) | null = null;
  const acceptThread = (id: string) => {
    if (accepted || !mine() || (thread && thread !== id)) return;
    accepted = true; point?.accepted(); onAccepted?.(); if (!thread) lsSet(storageKey, id);
    const prior = thread; thread = id;
    update(scope, (x) => {
      const sent = x.unsent.filter((t) => t.conversationId === prior && t.user.text === userTurn.text);
      const unsent = x.unsent.filter((t) => !sent.includes(t) && (prior !== null || t.conversationId !== null)).map((t) => (t.conversationId === prior ? { ...t, conversationId: id } : t));
      return { ...x, conversationId: id, turns: withoutUnsent(x.turns, sent), unsent };
    });
  };
  const turnKey = ++seq;
  announceRun(scope, turnKey, { phase: "start" });
  try {
    if (stale && req.conversationId) {
      const fresh = await getConversation(req.conversationId, key).catch(() => null);
      if (!mine()) return result("ended");
      if (fresh) update(scope, (x) => ({ ...x, stale: false, references: referenceIndex(fresh), turns: [...withUnsent(x, fresh.conversation.id, turnsFromMessages(fresh.messages)), userTurn, reply] }));
    }
    let done = false;
    const checkPoint = () => { const p = point?.check(); if (p) throw new AgentHttpError(400, p); };
    for (let retried = false; ; retried = true) {
      checkPoint();
      try {
        for await (const e of streamChat(req, ctl.signal, acceptThread)) {
          if (!mine()) return result("ended");
          if (e.type === "start") acceptThread(e.conversationId);
          dispatchSideEffects(scope, e, commands, turnKey);
          if (scope.type === "canvas" && e.type === "tool_result" && e.name === "render_motion" && e.ok && e.motionRender) notifyMotionRender(scope.canvasId, e.motionRender.makeId);
          if (e.type === "done") done = true;
          else if (e.type === "error") failed = true;
          currentReply = applyEvent(currentReply, e);
          if (getSession(scope).conversationId !== thread) continue;
          updateRunning(scope, reply.id, (t) => applyEvent(t, e));
        }
        break;
      } catch (e) {
        const since = Date.now() - (stoppedAt.get(key) ?? -Infinity);
        if (retried || !(e instanceof AgentHttpError && e.status === 409 && e.code === "busy" && since < 3000) || ctl.signal.aborted) throw e;
        stoppedAt.delete(key); await sleep(3000 - since, ctl.signal);
        if (ctl.signal.aborted) break;
      }
    }
    const finalStatus = ctl.signal.aborted ? "stopped" : "ended";
    currentReply = finishTurn(currentReply, finalStatus);
    if (mine()) updateRunning(scope, reply.id, (t) => finishTurn(t, finalStatus));
    completed = accepted && done && mine() && !ctl.signal.aborted;
    return { ...result("ended"), completed };
  } catch (err) {
    const msg = ctl.signal.aborted ? null : err instanceof AgentHttpError ? (err.status === 501 ? "The agent is not available yet." : err.message) : "The agent could not be reached.";
    const how = msg === null ? "stopped" : { error: msg }, refused = !ctl.signal.aborted;
    currentReply = finishTurn(currentReply, how);
    if (!mine()) return result("ended");
    updateRunning(scope, reply.id, (t) => finishTurn(t, how));
    if (refused && err instanceof AgentHttpError) {
      if (req.attachments && (err.status === 410 || err.status === 400)) return { ...result("invalid"), notice: err.status === 400 ? err.message : "Please check the pictures and send again.", refused };
      if (err.status === 400 && req.pickedRefs) return { ...result("invalid"), notice: err.message, refused };
      if (err.status === 409 && err.code === "busy") { update(scope, (x) => ({ ...x, thread: was, stale: !!req.conversationId, unsent: [...x.unsent, { conversationId: thread, user: userTurn, reply: finishTurn(reply, how) }] })); return { ...result("busy"), refused }; }
      if (err.status === 404 && err.code === "not_found" && req.conversationId) { update(scope, (x) => ({ ...x, ...forgetThread(scope, req.conversationId!, storageKey, [userTurn.id, reply.id])(x) })); return { ...result("gone"), refused }; }
    }
    if (point && !accepted && refused) return { ...result("invalid"), notice: msg ?? "Point not sent.", refused };
    return { ...result("ended"), refused };
  } finally {
    endCommandStream(commands);
    // A run that was stopped or failed may have changed the canvas with no receipt here, so no older run is the newest.
    if (accepted && (!completed || failed)) announceRun(scope, turnKey, { phase: "reset" });
    announceRun(scope, turnKey, { phase: "end" });
    if (mine()) { controllers.delete(key); update(scope, (x) => ({ ...x, busy: false })); }
    // The new chat the agent asked for. Checked again when it starts, since the confirmation may come after the run: the
    // same chat, with this reply still its last, and nothing the user has begun since.
    const startNewChat = () => {
      const s = getSession(scope);
      if (runEpoch !== epoch || ctl.signal.aborted || controllers.has(key) || s.busy || pendingOp(s) || s.conversationId !== thread || s.turns.at(-1)?.id !== reply.id) return false;
      const dock = dockThreadActions(scope);
      if (dock) dock.startFresh(); else resetSession(scope);
      return true;
    };
    if (completed && !failed) {
      // Before the reads below: starting a new chat drops a list read that is under way, and the old chat needs no references.
      if (confirmed) startNewChat();
      else onConfirmed = () => { onConfirmed = null; if (startNewChat()) void refreshThreads(scope); };
    }
    if (accepted && thread && runEpoch === epoch) void refreshReferences(scope, thread);
    if ((thread || ctl.signal.aborted) && runEpoch === epoch) void refreshThreads(scope);
  }
}

export function useFrameWorking(canvasId: string | undefined, frameId: string) {
  const read = () => !!canvasId && !!sessions.get().get("canvas:" + canvasId)?.frames.some((r) => r.live && r.frame.id === frameId);
  return useSyncExternalStore(sessions.subscribe, read, read);
}
export function openFrameRun(scope: AgentScope, run: FrameRun): boolean {
  const s = getSession(scope), row = s.frames.find((r) => r.controller === run.controller);
  if (!row?.conversationId || pendingOp(s) || controllers.has(s.key)) return false;
  lsSet(THREAD_KEY(scope), row.conversationId);
  update(scope, (x) => ({ ...x, conversationId: row.conversationId, turns: row.turns, references: row.references, thread: "ready", stale: false, threadsNote: null, frames: x.frames.filter((r) => r !== row || r.live) }));
  if (!row.live) void refreshReferences(scope, row.conversationId);
  return true;
}
const CUT_OFF = "stash.agent.frame-timeout";
export const interruptedFrame = (turn: Turn | undefined) => { const id = turn?.role === "assistant" && turn.cutOff && turn.runId ? (turn.interruptedFrameId ?? readEntry(CUT_OFF, turn.runId)) : null; return typeof id === "string" ? id : null; };

async function sendFrame(scope: AgentScope, req: ChatRequest, target: SendTarget, user: UserTurn, reply: AssistantTurn): Promise<SendResult> {
  const before = getSession(scope), frame = target.frame!, controller = new AbortController(), { signal } = controller, storage = THREAD_KEY(scope), commands = commandStream(scope, signal);
  update(scope, (s) => ({ ...s, busy: true, frames: [...s.frames, { frame, controller, conversationId: null, turns: [], live: true, settling: false }] }));
  let thread: string | null = null, turns = req.conversationId ? before.turns : [], references = req.conversationId ? before.references : undefined;
  const current = () => target.epoch === epoch, ended: SendResult = { end: "ended", withdraw: () => {} };
  const publish = (open = false) => {
    if (!current() || !thread) return;
    const next = [...turns, user, reply];
    update(scope, (s) => ({ ...s, frames: s.frames.map((r) => (r.controller === controller ? { ...r, conversationId: thread, turns: next, references, settling: false } : r)), ...(open || s.conversationId === thread ? { conversationId: thread, turns: next, references, thread: "ready" as const, stale: false } : {}) }));
  };
  const accept = (id: string) => { if (signal.aborted || !current() || thread || (req.conversationId && id !== req.conversationId)) return; thread = id; lsSet(storage, id); publish(true); target.point?.accepted(); target.accepted?.(); };
  const turnKey = ++seq;
  announceRun(scope, turnKey, { phase: "start" });
  try {
    if (before.stale && req.conversationId) { const fresh = await getConversation(req.conversationId, before.key).catch(() => null); if (fresh) { turns = withUnsent(before, req.conversationId, turnsFromMessages(fresh.messages)); references = referenceIndex(fresh); } }
    for (let attempt = 0; !signal.aborted; attempt++) {
      const problem = target.checkFrame?.() ?? target.point?.check();
      if (problem) throw new AgentHttpError(400, problem);
      try {
        for await (const event of streamChat(req, signal, accept)) {
          if (!current() || signal.aborted) break;
          if (event.type === "start") accept(event.conversationId);
          dispatchSideEffects(scope, event, commands, turnKey);
          if (!thread) continue;
          reply = applyEvent(reply, event);
          if (reply.cutOff && reply.runId) { writeEntry(CUT_OFF, reply.runId, frame.id); reply = { ...reply, interruptedFrameId: frame.id }; }
          publish();
        }
        break;
      } catch (e) {
        if (!(e instanceof AgentHttpError && e.status === 409 && e.code === "busy" && e.message === FRAME_SETTLING_MESSAGE) || !current() || signal.aborted || thread || attempt >= 4) throw e;
        update(scope, (s) => ({ ...s, frames: s.frames.map((r) => (r.controller === controller ? { ...r, settling: true } : r)) }));
        await sleep(1000, signal);
      }
    }
    if (!thread && !signal.aborted) throw new Error("Missing conversation");
    reply = finishTurn(reply, signal.aborted ? "stopped" : "ended");
    return { ...ended, completed: reply.status === "done" };
  } catch (error) {
    const notice = error instanceof AgentHttpError ? error.message : "The agent could not be reached.";
    if (!current() || signal.aborted) { reply = finishTurn(reply, "stopped"); return ended; }
    if (!thread) {
      if (req.conversationId && getSession(scope).conversationId === req.conversationId && error instanceof AgentHttpError) {
        if (error.status === 409) update(scope, (s) => ({ ...s, stale: true }));
        if (error.status === 404 && error.code === "not_found") update(scope, (s) => ({ ...s, ...forgetThread(scope, req.conversationId!, storage)(s) }));
      }
      return { ...ended, end: "invalid", refused: true, notice };
    }
    reply = finishTurn(reply, { error: notice });
    return ended;
  } finally {
    endCommandStream(commands);
    if (thread && reply.status !== "done") announceRun(scope, turnKey, { phase: "reset" });
    announceRun(scope, turnKey, { phase: "end" });
    if (current()) {
      publish();
      update(scope, (s) => { const frames = s.frames.flatMap((r) => (r.controller !== controller ? [r] : thread && thread !== s.conversationId ? [{ ...r, live: false }] : [])); return { ...s, frames, busy: frames.some((r) => r.live) }; });
      if (thread) {
        void refreshReferences(scope, thread);
        if (!req.conversationId && (before.busy || target.newFrameThread)) for (let i = 0; i < 5 && target.epoch === epoch; i++) { try { await renameConversation(thread, before.key, frame.name); break; } catch (e) { if (!(e instanceof AgentHttpError && e.status === 409)) break; await sleep(500); } }
      }
      if ((thread || signal.aborted) && current()) void refreshThreads(scope);
    }
  }
}

export function resetAgentAuthority() {
  reads.clear(); for (const c of controllers.values()) c.abort();
  for (const s of sessions.get().values()) for (const r of s.frames) if (r.live) r.controller.abort();
  [controllers, stoppedAt, blanks, listReads, lastCompletedReply].forEach((m) => m.clear()); epoch++; sessions.set(new Map()); libraryDock.set(DOCK_CLOSED); openItem.set(null);
  pendingClientCommands.length = 0; displacedClientCommands.length = 0; seenCommandIds.clear(); refusedCommandIds.clear(); seenCommandExpiry.length = 0; refuseNewCommandsUntil = -Infinity;
  autonomyHydrated = false; agentAutonomy.set(true); resetDrafts();
}
export const __resetAgentStores = resetAgentAuthority;

const AUTONOMY_KEY = "stash:agent-autonomy";
const readInitialAutonomy = (): boolean => {
  const stored = lsGet(AUTONOMY_KEY);
  return stored === null ? true : stored !== "0" && stored !== "false";
};
export const agentAutonomy = createStore<boolean>(true);
let autonomyHydrated = false;
function ensureAutonomyHydrated(): void {
  if (!autonomyHydrated && typeof window !== "undefined") {
    autonomyHydrated = true;
    agentAutonomy.set(readInitialAutonomy());
  }
}
export function useAgentAutonomy(authorityKey: string | null = null): boolean {
  ensureAutonomyHydrated();
  const stored = useStore(agentAutonomy, true);
  return authorityKey === null ? stored : false;
}
export function getAgentAutonomy(authorityKey: string | null = null): boolean {
  if (authorityKey !== null) return false;
  ensureAutonomyHydrated();
  return agentAutonomy.get();
}
export function setAgentAutonomy(on: boolean): void {
  autonomyHydrated = true;
  agentAutonomy.set(on);
  lsSet(AUTONOMY_KEY, on ? "1" : "0");
}
export function toggleAgentAutonomy(): void {
  setAgentAutonomy(!getAgentAutonomy());
}

type LibraryDockState = { open: boolean; pinned: { surface: "library" | "item"; itemIds: readonly string[] } | null };
const DOCK_CLOSED: LibraryDockState = { open: false, pinned: null };
export const libraryDock = createStore<LibraryDockState>(DOCK_CLOSED), openItem = createStore<string | null>(null);
export const useLibraryDock = () => useStore(libraryDock, DOCK_CLOSED), useOpenItem = () => useStore(openItem, null);
export const openLibraryDock = (pinned: LibraryDockState["pinned"] = null) => libraryDock.set({ open: true, pinned });
export const closeLibraryDock = () => libraryDock.set((s) => ({ ...s, open: false }));
export const clearPinnedContext = () => libraryDock.set((s) => ({ ...s, pinned: null }));
