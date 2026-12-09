"use client";
import { appPath } from "@stash/schema";
/**
 * Agent UI stores (owner: Agent-B). Module level, like library/stores.ts, so a chat outlives the dock that shows it
 * (close and reopen keeps the thread) and so "Ask" buttons anywhere can open the library dock with context.
 * - chat sessions: one per scope key (`canvas:<id>` or `library`), port of Morphic's CopilotChat + copilotFor.
 *   The "Allow image generation" permission covers one send: it is off again before the request goes out.
 * - library dock: open flag, the context an Ask button pinned, and the item page that is open now.
 */
import { AGENT_DEFAULT_MODEL, AgentModelSchema, scopeKey, type AgentContext, type AgentModel, type AgentScope, type ChatRequest } from "@stash/schema";
import { useSyncExternalStore } from "react";
import { AgentHttpError, streamChat } from "./client";
import { applyEvent, finishTurn, newAssistantTurn, type AssistantTurn, type Turn } from "./thread";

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
    const parsed = AgentModelSchema.safeParse(raw);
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

export interface ChatSession {
  key: string;
  scope: AgentScope;
  turns: Turn[];
  busy: boolean;
  conversationId: string | null;
  allowGeneration: boolean;
  model: ModelChoice;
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
  conversationId: null,
  allowGeneration: false,
  model: storedModel(scopeKey(scope)),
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

const blanks = new Map<string, ChatSession>();
export function useChatSession(scope: AgentScope): ChatSession {
  const key = scopeKey(scope);
  const read = () => sessions.get().get(key) ?? blanks.get(key) ?? (blanks.set(key, blank(scope)), blanks.get(key)!);
  return useSyncExternalStore(sessions.subscribe, read, read);
}

export const setAllowGeneration = (scope: AgentScope, on: boolean) => update(scope, (s) => ({ ...s, allowGeneration: on }));
export function setModel(scope: AgentScope, model: ModelChoice) {
  storeModel(scopeKey(scope), model);
  update(scope, (s) => ({ ...s, model }));
}

/** Show a stored conversation (history list). Refused while a run streams. */
export function loadConversation(scope: AgentScope, conversationId: string, turns: Turn[]) {
  if (getSession(scope).busy) return;
  update(scope, (s) => ({ ...s, conversationId, turns }));
}

/** New chat: stop any run, clear the thread and the permission. */
export function resetSession(scope: AgentScope) {
  stopChat(scope);
  update(scope, (s) => ({ ...blank(scope), model: s.model }));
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
async function* streamAfterStop(key: string, req: ChatRequest, signal: AbortSignal) {
  try {
    yield* streamChat(req, signal);
  } catch (e) {
    const since = Date.now() - (stoppedAt.get(key) ?? Number.NEGATIVE_INFINITY);
    const busyAfterStop = e instanceof AgentHttpError && e.status === 409 && e.code === "busy" && since < STOP_GRACE_MS;
    if (!busyAfterStop || signal.aborted) throw e;
    stoppedAt.delete(key);
    await sleep(STOP_GRACE_MS - since, signal);
    if (signal.aborted) return;
    yield* streamChat(req, signal);
  }
}

export function stopChat(scope: AgentScope) {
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

/** Send one message in `scope` with the context the user sees now. Resolves when the stream ends. */
export async function sendChat(scope: AgentScope, message: string, context: AgentContext): Promise<void> {
  const text = message.trim();
  const s = getSession(scope);
  if (!text || s.busy) return;
  const key = scopeKey(scope);
  const userTurn: Turn = { id: nextId(), role: "user", text, context };
  const reply = newAssistantTurn(nextId());
  const ctl = new AbortController();
  controllers.set(key, ctl);
  // The permission covers this one send (Morphic): off again before the request goes out.
  const allowGeneration = s.allowGeneration;
  update(scope, (x) => ({ ...x, busy: true, allowGeneration: false, turns: [...x.turns, userTurn, reply] }));

  const req: ChatRequest = {
    scope,
    message: text,
    context,
    ...(s.conversationId ? { conversationId: s.conversationId } : {}),
    model: s.model,
    ...(allowGeneration ? { allowGeneration: true } : {}),
  };
  try {
    for await (const e of streamAfterStop(key, req, ctl.signal)) {
      if (e.type === "start" || e.type === "done") update(scope, (x) => ({ ...x, conversationId: e.conversationId }));
      updateRunning(scope, reply.id, (t) => applyEvent(t, e));
    }
    updateRunning(scope, reply.id, (t) => finishTurn(t, ctl.signal.aborted ? "stopped" : "ended"));
  } catch (err) {
    const msg = ctl.signal.aborted
      ? null
      : err instanceof AgentHttpError
        ? err.status === 501
          ? "The agent is not available yet."
          : err.message
        : "The agent could not be reached.";
    updateRunning(scope, reply.id, (t) => finishTurn(t, msg === null ? "stopped" : { error: msg }));
  } finally {
    if (controllers.get(key) === ctl) {
      controllers.delete(key);
      update(scope, (x) => ({ ...x, busy: false }));
    }
  }
}

/** Tests only: forget every session. */
export function __resetAgentStores() {
  for (const c of controllers.values()) c.abort();
  controllers.clear();
  stoppedAt.clear();
  sessions.set(new Map());
  blanks.clear();
  libraryDock.set(DOCK_CLOSED);
  openItem.set(null);
}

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
