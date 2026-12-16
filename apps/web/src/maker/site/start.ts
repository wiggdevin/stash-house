"use client";
/**
 * Start in the frame (S2a, audit B3). The start card in an empty site frame sends through the one canvas chat
 * session (agent-ui/store sendChat), with the person's own words as the message. The target is a snapshot taken at
 * submit: the live canvas context (viewport, visible band, picks) narrowed to that one frame, so a selection change
 * while the run goes on does not retarget it. The agent's authority check (`agentEditRefusal`) reads the same
 * `selectedNodeIds`. `siteStart` (review B1) names the frame and what "empty" meant at send (no make, or this rev-0
 * draft make): `build_site` builds into that frame only and refuses, never moves, when it changed.
 * A start is running while its reply turn runs (read from the chat session, never a stored flag), and that frame is
 * busy for the card, the frame bar and the panel (review B5). A start that built its site is forgotten (review W3).
 *
 * CanvasAgentLayer registers its send-time context reader here (registerCanvasChat); with no canvas chat mounted the
 * start card says so instead of sending.
 */
import { AGENT_MESSAGE_MAX, type AgentContext, type AgentScope, type SiteState } from "@stash/schema";
import { codePointLength } from "@/agent-ui/dock/Composer";
import type { AssistantTurn } from "@/agent-ui/thread";
import { useSyncExternalStore } from "react";
import { getSession, sendBlocked, startChat, useChatSession } from "@/agent-ui/store";

const readers = new Map<string, () => AgentContext>();

/** CanvasAgentLayer: give the start card the canvas chat's send-time context. Returns the unregister function. */
export function registerCanvasChat(canvasId: string, read: () => AgentContext): () => void {
  readers.set(canvasId, read);
  return () => {
    if (readers.get(canvasId) === read) readers.delete(canvasId);
  };
}

/**
 * The live context narrowed to one frame: no other node, no item, no site element picked elsewhere, and the start
 * target snapshot (`makeId`: the frame's rev-0 draft make, or null for a frame with no make).
 */
export function startContext(live: AgentContext, frameId: string, makeId: string | null = null): AgentContext {
  const { siteSelection: _drop, ...rest } = live;
  return { ...rest, surface: "canvas", selectedNodeIds: [frameId], itemIds: [], siteStart: { frameId, makeId } };
}

export interface FrameStart {
  /** The assistant turn answering this start, in the canvas chat session. */
  turnId: string;
  text: string;
  /** The frame's make at send (null, or its rev-0 draft): the baseline the outcome is measured against (W14). */
  makeId: string | null;
}

let starts: ReadonlyMap<string, FrameStart> = new Map();
const listeners = new Set<() => void>();
const key = (canvasId: string, frameId: string) => `${canvasId}\u0000${frameId}`;
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export const canvasScope = (canvasId: string): AgentScope => ({ type: "canvas", canvasId });

export function frameStart(canvasId: string, frameId: string): FrameStart | null {
  return starts.get(key(canvasId, frameId)) ?? null;
}
export function useFrameStart(canvasId: string, frameId: string): FrameStart | null {
  const read = () => frameStart(canvasId, frameId);
  return useSyncExternalStore(subscribe, read, read);
}
/** Forget a frame's start (the person dismissed its message, or the start built its site). */
export function clearFrameStart(canvasId: string, frameId: string) {
  if (!starts.has(key(canvasId, frameId))) return;
  const next = new Map(starts);
  next.delete(key(canvasId, frameId));
  starts = next;
  listeners.forEach((l) => l());
}

/** Whether a frame's chat start is running now: its reply turn is running in the canvas chat session. */
export function chatStartRunning(canvasId: string, frameId: string): boolean {
  const start = frameStart(canvasId, frameId);
  if (!start) return false;
  return getSession(canvasScope(canvasId)).turns.some((t) => t.id === start.turnId && t.role === "assistant" && t.status === "running");
}
/** The same, as a hook (re-renders on the start and on the chat session). Empty ids answer false. */
export function useFrameChatRunning(canvasId: string | null | undefined, frameId: string | null | undefined): boolean {
  const start = useFrameStart(canvasId ?? "", frameId ?? "");
  const session = useChatSession(canvasScope(canvasId ?? ""));
  if (!canvasId || !frameId || !start) return false;
  return session.turns.some((t) => t.id === start.turnId && t.role === "assistant" && t.status === "running");
}

export type StartResult = "sent" | "empty" | "busy" | "no-chat" | "too-long";

/**
 * Send the start for one frame. Never queues: a busy chat answers "busy" and nothing is sent. `makeId` is the frame's
 * make at send (null, or a rev-0 draft): the server checks it and refuses when the frame changed.
 */
export function startInFrame(input: {
  canvasId: string;
  frameId: string;
  makeId?: string | null;
  text: string;
  onSettled?: (outcome: { refused: boolean }) => void;
}): StartResult {
  const text = input.text.trim();
  if (!text) return "empty";
  if (codePointLength(text) > AGENT_MESSAGE_MAX) return "too-long";
  const read = readers.get(input.canvasId);
  if (!read) return "no-chat";
  const scope = canvasScope(input.canvasId);
  // A run, a pending thread operation or a failed load refuses the send (fix batch 2): answer busy before it is tried.
  if (getSession(scope).busy || sendBlocked(getSession(scope))) return "busy";
  const makeId = input.makeId ?? null;
  const context = startContext(read(), input.frameId, makeId);
  const run = startChat(scope, text, context);
  if (!run) return "busy";
  // startChat adds the person's turn and the reply turn before its first await.
  const reply = getSession(scope).turns.at(-1);
  if (!reply || reply.role !== "assistant") return "busy";
  const next = new Map(starts);
  next.set(key(input.canvasId, input.frameId), { turnId: reply.id, text, makeId });
  starts = next;
  listeners.forEach((l) => l());
  if (input.onSettled) {
    void run.then((r) => input.onSettled?.({ refused: !!r.refused }));
  }
  return "sent";
}

export type StartOutcome = { kind: "pending" } | { kind: "built" } | { kind: "problem"; text: string; next: string };

/**
 * What a frame's chat start came to (review W14), read from the frame, not from the chat alone: a `build_site` that
 * answered ok counts only when the frame holds its make at rev 1 or more, and that make is the one it had at send
 * (`start.makeId`) or a new one where it had none. `state` is that make's site state (undefined while loading).
 * A refused build says why, whatever the frame shows now. A run stopped or failed after its build committed is built.
 */
export function startOutcome(
  turn: AssistantTurn,
  start: FrameStart,
  frame: { makeId: string | null },
  state: SiteState | null | undefined,
): StartOutcome {
  if (turn.status === "running") return { kind: "pending" };
  const builds = turn.parts.flatMap((p) => (p.kind === "tool" && p.name === "build_site" ? [p] : []));
  const ok = builds.some((p) => p.status === "ok");
  const refused = builds.find((p) => p.status === "error");
  const unfinished = builds.some((p) => p.status === "running");
  if (refused && !ok) return { kind: "problem", text: `The site was not built: ${(refused.error ?? "the build was refused").replace(/\.+$/, "")}.`, next: "Open the chat with Ask to read why, then start again." };
  if (ok || unfinished) {
    const ours = !!frame.makeId && (start.makeId === null || frame.makeId === start.makeId);
    if (ours && state === undefined) return { kind: "pending" };
    if (ours && state && state.rev >= 1) return { kind: "built" };
    if (ok) return { kind: "problem", text: "The canvas chat built a site, but not into this frame.", next: "Open the chat with Ask to see where it went." };
  }
  if (turn.status === "error") return { kind: "problem", text: turn.error ? `The canvas chat could not finish: ${turn.error}` : "The canvas chat could not finish.", next: "Open the chat with Ask to see what happened, then start again." };
  if (turn.status === "stopped") return { kind: "problem", text: "The start was stopped before the site was built.", next: "Write what the site is for again to start." };
  return { kind: "problem", text: "The canvas chat answered without building the site.", next: "Open the chat with Ask to read its answer." };
}

/** Every start of one canvas, by frame id (the overlay keeps a frame with a start mounted while it is culled). */
export function useCanvasStarts(canvasId: string): ReadonlyMap<string, FrameStart> {
  const all = useSyncExternalStore(subscribe, () => starts, () => starts);
  const prefix = `${canvasId}\u0000`;
  const out = new Map<string, FrameStart>();
  for (const [k, v] of all) if (k.startsWith(prefix)) out.set(k.slice(prefix.length), v);
  return out;
}

/** Tests only. */
export function __resetFrameStarts() {
  starts = new Map();
  readers.clear();
}
