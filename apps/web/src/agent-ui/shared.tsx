"use client";
import type { GenEstimateRequest, GenModelOption } from "@stash/schema";
import { useEffect, useRef, useSyncExternalStore, type KeyboardEvent } from "react";
import { control, focusRing } from "@/ui/controls";
import { cn } from "@/lib/cn";
import type { GenChoice } from "./genOptions";

export const RING = focusRing;
export const ICON_BTN = control("quiet", "sm", true);
export const PILL_BTN = control("quiet", "sm");
export const PRIMARY_PILL = control("primary", "sm");

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const maxSourcesOf = (m: GenModelOption) => m.slots?.find((s) => s.id === "sources")?.max ?? m.limits?.sourcesMax ?? m.maxSources;
export const patchChoice = (req: GenEstimateRequest, c: GenChoice): GenEstimateRequest => ({ ...req, model: c.model, resolution: c.resolution ?? undefined, quality: c.quality ?? undefined });

export interface Store<T> { get: () => T; set: (next: T | ((prev: T) => T)) => void; subscribe: (fn: () => void) => () => void; }
export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const subs = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      const v = typeof next === "function" ? (next as (p: T) => T)(value) : next;
      if (!Object.is(v, value)) { value = v; for (const s of subs) s(); }
    },
    subscribe: (fn) => (subs.add(fn), () => void subs.delete(fn)),
  };
}
export const useStore = <T,>(store: Store<T>, server?: T): T => useSyncExternalStore(store.subscribe, store.get, () => (server === undefined ? store.get() : server));

export const lsGet = (k: string | null) => { try { return k ? (globalThis.localStorage?.getItem(k) ?? null) : null; } catch { return null; } };
export const lsSet = (k: string | null, v: string | null) => { if (!k) return; try { v !== null ? globalThis.localStorage?.setItem(k, v) : globalThis.localStorage?.removeItem(k); } catch { /* ignore */ } };

export const sleep = (ms: number, signal?: AbortSignal, rejectOnAbort = false) => new Promise<void>((resolve, reject) => {
  const abort = () => (clearTimeout(t), rejectOnAbort ? reject(new DOMException("Aborted", "AbortError")) : resolve());
  if (signal?.aborted) return abort();
  const t = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
  signal?.addEventListener("abort", abort, { once: true });
});

export const onEnterSubmit = (submit: () => void) => (e: KeyboardEvent<HTMLTextAreaElement>) => {
  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
};
export const onEscape = (close: () => void) => (e: KeyboardEvent) => {
  if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); close(); }
};

export function useDismiss(active: boolean, onClose: (viaKey: boolean) => void, contains: (n: Node | null) => boolean, outside = true) {
  const fn = useRef({ onClose, contains });
  fn.current = { onClose, contains };
  useEffect(() => {
    if (!active) return;
    const onDown = (e: PointerEvent) => { if (!fn.current.contains(e.target as Node)) fn.current.onClose(false); };
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape" && fn.current.contains(document.activeElement)) { e.stopPropagation(); e.preventDefault(); fn.current.onClose(true); } };
    if (outside) document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => { if (outside) document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("keydown", onKey, true); };
  }, [active, outside]);
}

export function PromptLimit({ limit, id, testId, className }: { limit: { over: boolean; text: string | null }; id?: string; testId?: string; className?: string }) {
  return limit.text ? <p id={id} data-testid={testId} role={limit.over ? "alert" : "status"} className={cn("text-xs tabular-nums", limit.over ? "text-destructive" : "text-muted-foreground", className)}>{limit.text}</p> : null;
}
