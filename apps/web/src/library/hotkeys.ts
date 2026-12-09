/**
 * Hotkeys with a scope stack (owner: A), after Savee's in-house <Hotkey>/<HotkeyScope> (WEB-CAPTURE
 * "Keyboard shortcuts"). One document keydown listener. Only the top scope fires; a non-blocking scope
 * (grid, page) lets unhandled keys fall through to the scopes below, a blocking one (modal, dialog) does not.
 * Ignored: meta/ctrl/alt, key repeat, typing in inputs (except Escape), Enter on buttons/links/selects, and any key
 * pressed inside a [data-hotkey-boundary] (the agent dock, a paid-action confirm).
 */
import { useEffect, useRef } from "react";

interface Scope {
  token: number;
  name: string;
  blocking: boolean;
}
interface Binding {
  token: number;
  scope: string;
  keys: string[];
  handler: (e: KeyboardEvent) => void;
}

let nextToken = 1;
const stack: Scope[] = [{ token: 0, name: "global", blocking: false }];
const bindings: Binding[] = [];
let listening = false;

function isTyping(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

export function normaliseKey(e: Pick<KeyboardEvent, "key">): string {
  const k = e.key.toLowerCase();
  return k === "esc" ? "escape" : k;
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
  const key = normaliseKey(e);
  if (key !== "escape" && isTyping(e.target)) return;
  if (key === "enter" && e.target instanceof HTMLElement && e.target.closest("button, a, select")) return;
  // Keys pressed inside the agent dock or a confirm dialog belong to it, never to the page behind.
  if (e.target instanceof Element && e.target.closest("[data-hotkey-boundary]")) return;
  for (let i = stack.length - 1; i >= 0; i--) {
    const scope = stack[i]!;
    for (let j = bindings.length - 1; j >= 0; j--) {
      const b = bindings[j]!;
      if (b.scope === scope.name && b.keys.includes(key)) {
        e.preventDefault();
        b.handler(e);
        return;
      }
    }
    if (scope.blocking) return;
  }
}

function ensureListener(): void {
  if (listening || typeof document === "undefined") return;
  document.addEventListener("keydown", onKeyDown);
  listening = true;
}

/** Push a scope; returns the pop function. Popping removes exactly this entry (ticket), not the top. */
export function pushScope(name: string, blocking = false): () => void {
  ensureListener();
  const token = nextToken++;
  stack.push({ token, name, blocking });
  return () => {
    const i = stack.findIndex((s) => s.token === token);
    if (i > 0) stack.splice(i, 1);
  };
}

export function topScope(): string {
  return stack[stack.length - 1]!.name;
}

export function useHotkeyScope(name: string, { blocking = false, active = true }: { blocking?: boolean; active?: boolean } = {}): void {
  useEffect(() => (active ? pushScope(name, blocking) : undefined), [name, blocking, active]);
}

/** Bind keys in a scope. The newest binding for a key wins inside a scope. */
export function useHotkey(keys: string | string[], handler: (e: KeyboardEvent) => void, scope = "global", enabled = true): void {
  const ref = useRef(handler);
  ref.current = handler;
  const list = (Array.isArray(keys) ? keys : [keys]).map((k) => k.toLowerCase());
  const sig = list.join("|");
  useEffect(() => {
    if (!enabled) return;
    ensureListener();
    const b: Binding = { token: nextToken++, scope, keys: sig.split("|"), handler: (e) => ref.current(e) };
    bindings.push(b);
    return () => {
      const i = bindings.indexOf(b);
      if (i >= 0) bindings.splice(i, 1);
    };
  }, [sig, scope, enabled]);
}

/**
 * Agent dock seam (roadmap 2026-12-08 wave 0). Plain `A` on the canvas asks the dock to open: CanvasHost calls
 * openAgentDock(), and wave 1 slice 1B subscribes with onOpenAgentDock. With no subscriber openAgentDock() returns
 * false and the key does nothing, so the canvas behaves as before.
 */
export const AGENT_DOCK_KEY = "a";
const dockOpeners = new Set<() => void>();
export function onOpenAgentDock(open: () => void): () => void {
  dockOpeners.add(open);
  return () => {
    dockOpeners.delete(open);
  };
}
/** Ask the dock to open. True when a subscriber took it (the caller then prevents the key's default). */
export function openAgentDock(): boolean {
  if (!dockOpeners.size) return false;
  for (const open of dockOpeners) open();
  return true;
}

/** Visible chip text for tooltips: "Info (I)". */
export function withHotkey(label: string, key: string): string {
  return `${label} (${key.length === 1 ? key.toUpperCase() : key})`;
}
