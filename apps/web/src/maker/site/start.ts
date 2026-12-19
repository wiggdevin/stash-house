"use client";
import { AGENT_MESSAGE_MAX, type AgentContext, type AgentScope, type SiteState } from "@stash/schema";
import { useSyncExternalStore } from "react";
import { codePointLength } from "@/agent-ui/dock/Composer";
import { getSession, sendBlocked, startChat, useChatSession } from "@/agent-ui/store";
import type { AssistantTurn } from "@/agent-ui/thread";

export interface FrameStart { turnId: string; text: string; makeId: string | null; }
export type StartResult = "sent" | "empty" | "busy" | "no-chat" | "too-long";
export type StartOutcome = { kind: "pending" } | { kind: "built" } | { kind: "problem"; text: string; next: string };

const readers = new Map<string, () => AgentContext>();
let starts: ReadonlyMap<string, FrameStart> = new Map();
const listeners = new Set<() => void>();
const key = (canvasId: string, frameId: string) => `${canvasId}\u0000${frameId}`;
const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
const emit = () => listeners.forEach((l) => l());

export const canvasScope = (canvasId: string): AgentScope => ({ type: "canvas", canvasId });
export const frameStart = (canvasId: string, frameId: string): FrameStart | null => starts.get(key(canvasId, frameId)) ?? null;

export function registerCanvasChat(canvasId: string, read: () => AgentContext): () => void {
  readers.set(canvasId, read);
  return () => { if (readers.get(canvasId) === read) readers.delete(canvasId); };
}

export function startContext(live: AgentContext, frameId: string, makeId: string | null = null): AgentContext {
  const { siteSelection: _drop, ...rest } = live;
  return { ...rest, surface: "canvas", selectedNodeIds: [frameId], itemIds: [], siteStart: { frameId, makeId } };
}

export function clearFrameStart(canvasId: string, frameId: string) {
  if (!starts.has(key(canvasId, frameId))) return;
  const next = new Map(starts);
  next.delete(key(canvasId, frameId));
  starts = next;
  emit();
}

export function chatStartRunning(canvasId: string, frameId: string): boolean {
  const start = frameStart(canvasId, frameId);
  return !!start && getSession(canvasScope(canvasId)).turns.some((t) => t.id === start.turnId && t.role === "assistant" && t.status === "running");
}

export function useFrameChatRunning(canvasId: string | null | undefined, frameId: string | null | undefined): boolean {
  const read = () => frameStart(canvasId ?? "", frameId ?? "");
  const start = useSyncExternalStore(subscribe, read, read);
  const session = useChatSession(canvasScope(canvasId ?? ""));
  return !!canvasId && !!frameId && !!start && session.turns.some((t) => t.id === start.turnId && t.role === "assistant" && t.status === "running");
}

export function startInFrame(input: { canvasId: string; frameId: string; makeId?: string | null; text: string; onSettled?: (outcome: { refused: boolean }) => void }): StartResult {
  const text = input.text.trim();
  if (!text) return "empty";
  if (codePointLength(text) > AGENT_MESSAGE_MAX) return "too-long";
  const read = readers.get(input.canvasId);
  if (!read) return "no-chat";
  const scope = canvasScope(input.canvasId);
  if (getSession(scope).busy || sendBlocked(getSession(scope))) return "busy";
  const makeId = input.makeId ?? null;
  const run = startChat(scope, text, startContext(read(), input.frameId, makeId));
  if (!run) return "busy";
  const reply = getSession(scope).turns.at(-1);
  if (!reply || reply.role !== "assistant") return "busy";
  starts = new Map(starts).set(key(input.canvasId, input.frameId), { turnId: reply.id, text, makeId });
  emit();
  if (input.onSettled) void run.then((r) => input.onSettled?.({ refused: !!r.refused }));
  return "sent";
}

export function startOutcome(turn: AssistantTurn, start: FrameStart, frame: { makeId: string | null }, state: SiteState | null | undefined): StartOutcome {
  if (turn.status === "running") return { kind: "pending" };
  const builds = turn.parts.flatMap((p) => (p.kind === "tool" && p.name === "build_site" ? [p] : []));
  const ok = builds.some((p) => p.status === "ok");
  const refused = builds.find((p) => p.status === "error");
  if (refused && !ok) return { kind: "problem", text: `The site was not built: ${(refused.error ?? "the build was refused").replace(/\.+$/, "")}.`, next: "Open the chat with Ask to read why, then start again." };
  if (ok || builds.some((p) => p.status === "running")) {
    const ours = !!frame.makeId && (start.makeId === null || frame.makeId === start.makeId);
    if (ours && state === undefined) return { kind: "pending" };
    if (ours && state && state.rev >= 1) return { kind: "built" };
    if (ok) return { kind: "problem", text: "The canvas chat built a site, but not into this frame.", next: "Open the chat with Ask to see where it went." };
  }
  if (turn.status === "error") return { kind: "problem", text: turn.error ? `The canvas chat could not finish: ${turn.error}` : "The canvas chat could not finish.", next: "Open the chat with Ask to see what happened, then start again." };
  if (turn.status === "stopped") return { kind: "problem", text: "The start was stopped before the site was built.", next: "Write what the site is for again to start." };
  return { kind: "problem", text: "The canvas chat answered without building the site.", next: "Open the chat with Ask to read its answer." };
}

export function useCanvasStarts(canvasId: string): ReadonlyMap<string, FrameStart> {
  const all = useSyncExternalStore(subscribe, () => starts, () => starts);
  const prefix = `${canvasId}\u0000`, out = new Map<string, FrameStart>();
  for (const [k, v] of all) if (k.startsWith(prefix)) out.set(k.slice(prefix.length), v);
  return out;
}

export function __resetFrameStarts() { starts = new Map(); readers.clear(); }
