import { useEffect, useRef } from "react";
import { hasOpenTrap } from "./focus-trap";

type Scope = { token: number; name: string; blocking: boolean };
type Binding = { token: number; scope: string; keys: string[]; handler: (e: KeyboardEvent) => void };

let nextToken = 1, listening = false;
const stack: Scope[] = [{ token: 0, name: "global", blocking: false }];
const bindings: Binding[] = [];

const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (
  el.isContentEditable || !!el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')
);

function hasDialog() {
  // Closed popovers stay mounted to keep their portal owners alive.
  return hasOpenTrap() || !!document.querySelector(
    'dialog[open], :is([role="dialog"], [role="alertdialog"]):not([hidden], [hidden] *, [aria-hidden="true"], [inert])'
  );
}

function onKeyDown(e: KeyboardEvent): void {
  if (e.defaultPrevented || e.altKey || e.isComposing || e.keyCode === 229) return;
  const k = e.key.toLowerCase(), modified = e.metaKey || e.ctrlKey;
  if (modified ? e.shiftKey : e.repeat) return;
  const key = modified ? `mod+${k}` : k === "esc" ? "escape" : k;
  if (key !== "escape" && isTyping(e.target)) return;
  if (key === "enter" && e.target instanceof HTMLElement && e.target.closest("button, a, select")) return;
  if (e.target instanceof Element && e.target.closest("[data-hotkey-boundary]")) return;
  for (let i = stack.length - 1; i >= 0; i--) {
    const scope = stack[i]!;
    for (let j = bindings.length - 1; j >= 0; j--) {
      const b = bindings[j]!;
      if (b.scope !== scope.name || !b.keys.includes(key)) continue;
      if (modified && (isTyping(document.activeElement) || hasDialog())) return;
      e.preventDefault();
      if (!e.repeat) b.handler(e);
      return;
    }
    if (scope.blocking) return;
  }
}

function ensureListener() {
  if (!listening && typeof document !== "undefined") { document.addEventListener("keydown", onKeyDown); listening = true; }
}

export function useHotkeyScope(name: string, { blocking = false, active = true }: { blocking?: boolean; active?: boolean } = {}): void {
  useEffect(() => {
    if (!active) return;
    ensureListener();
    const token = nextToken++;
    stack.push({ token, name, blocking });
    return () => { const i = stack.findIndex((s) => s.token === token); if (i > 0) stack.splice(i, 1); };
  }, [name, blocking, active]);
}

export function useHotkey(keys: string | string[], handler: (e: KeyboardEvent) => void, scope = "global", enabled = true): void {
  const ref = useRef(handler);
  ref.current = handler;
  const sig = (Array.isArray(keys) ? keys : [keys]).map((k) => k.toLowerCase()).join("|");
  useEffect(() => {
    if (!enabled) return;
    ensureListener();
    const b: Binding = { token: nextToken++, scope, keys: sig.split("|"), handler: (e) => ref.current(e) };
    bindings.push(b);
    return () => { const i = bindings.indexOf(b); if (i >= 0) bindings.splice(i, 1); };
  }, [sig, scope, enabled]);
}

export const AGENT_DOCK_KEY = "a";
const dockOpeners = new Set<() => void>();
export function onOpenAgentDock(open: () => void): () => void { dockOpeners.add(open); return () => void dockOpeners.delete(open); }
export function openAgentDock(): boolean {
  if (!dockOpeners.size) return false;
  for (const open of dockOpeners) open();
  return true;
}
