"use client";
import { isFinalGenStatus } from "@stash/schema";
import { useMemo, useSyncExternalStore } from "react";
import { generationCap, keyStatus } from "./client";
import { __resetKeys, claimKey, emit, keyState, keyTiming, learn, pageEpoch, recordVersion, releaseKey, startKey, subscribe, timed, waitUntil, watchKey, type KeyCard } from "./key-state";

export { followJob, keyTiming, startedJob, trackJob, useFrameBusy } from "./key-state";
export const RUN_ALL_LIMIT = 4;
export type RunAllCard = KeyCard;
export type RunAllState = { phase: "idle" } | { phase: "running"; total: number; waiting: number; stopping: boolean } | { phase: "refused"; message: string } | { phase: "done"; summary: string };

type Run = { phase: "running"; keys: string[]; stopping: boolean } | { phase: "refused"; message: string } | { phase: "done"; keys: string[] };
const IDLE: RunAllState = { phase: "idle" }, runnable = new Map<string, RunAllCard>(), runs = new Map<string, Run>();
const views = new Map<string, { v: number; run: Run; state: RunAllState }>(), active = new Map<string, { promise: Promise<RunAllState>; stop: AbortController }>();
const setRun = (id: string, r: Run) => { runs.set(id, r); emit(); };

export function publishCard(cardKey: string, card: RunAllCard | null): void {
  const was = runnable.get(cardKey);
  if (card ? was?.key === card.key && was.estimate === card.estimate && was.req === card.req : !was) return;
  if (card) runnable.set(cardKey, card); else runnable.delete(cardKey);
  emit();
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const runnableKey = (key: string) => { const s = keyState(key); return !s || (s.state === "unused" && !s.note); };
const settled = (key: string) => { const s = keyState(key); return s?.state !== "starting" && !(s?.state === "job" && !isFinalGenStatus(s.job.status)); };

function summary(keys: readonly string[]): string {
  const c = { placed: 0, unplaced: 0, failed: 0, started: 0, unknown: 0, notStarted: 0, expired: 0 };
  for (const k of keys) {
    const s = keyState(k);
    if (s?.state === "job") {
      if (!isFinalGenStatus(s.job.status)) c.started++;
      else if (s.job.status !== "success") c.failed++;
      else if (s.job.landing && !s.job.landing.placed) c.unplaced++;
      else c.placed++;
    } else if (s?.state === "unconfirmed") c.unknown++;
    else if (s?.state === "expired") c.expired++;
    else c.notStarted++;
  }
  const parts = [c.placed && `${c.placed} placed`, c.unplaced && `${c.unplaced} made, not placed`, c.failed && `${c.failed} failed`, c.started && `${c.started} already started`, c.unknown && `${c.unknown} not confirmed`, c.notStarted && `${c.notStarted} not started`, c.expired && `${c.expired} expired`].filter(Boolean);
  return parts.length ? parts.join(", ") : "Nothing to run";
}

export function runAllState(id: string): RunAllState {
  const run = runs.get(id);
  if (!run) return IDLE;
  const v = recordVersion(), seen = views.get(id);
  if (seen && seen.v === v && seen.run === run) return seen.state;
  const state: RunAllState = run.phase === "running"
    ? { phase: "running", total: run.keys.length, waiting: run.keys.filter((k) => keyState(k)?.state === "starting").length, stopping: run.stopping }
    : run.phase === "done" ? { phase: "done", summary: summary(run.keys) } : run;
  views.set(id, { v, run, state });
  return state;
}

export function useRunAll(id: string, cardKeys: readonly string[]): { cards: RunAllCard[]; state: RunAllState } {
  const v = useSyncExternalStore(subscribe, recordVersion, () => 0);
  const state = useSyncExternalStore(subscribe, () => runAllState(id), () => IDLE);
  const joined = cardKeys.join(" ");
  const cards = useMemo(() => joined.split(" ").flatMap((k) => runnable.get(k) ?? []).filter((c) => runnableKey(c.key)), [v, joined]);
  return { cards, state };
}

export function runAll(id: string, cards: readonly RunAllCard[], opts: { pollMs?: number; retryMs?: number; signal?: AbortSignal } = {}): Promise<RunAllState> {
  const going = active.get(id);
  if (going) return going.promise;
  const stop = new AbortController();
  const promise = execute(id, cards, opts, stop.signal).finally(() => { if (active.get(id)?.stop === stop) active.delete(id); });
  active.set(id, { promise, stop });
  return promise;
}

async function execute(id: string, cards: readonly RunAllCard[], opts: { pollMs?: number; retryMs?: number; signal?: AbortSignal }, stop: AbortSignal): Promise<RunAllState> {
  const { pollMs, retryMs = keyTiming.retryMs, signal } = opts, at = pageEpoch(), stopped = () => stop.aborted || !!signal?.aborted || at !== pageEpoch();
  const preflight = signal ? AbortSignal.any([signal, stop]) : stop, keys = cards.map((c) => c.key), offs = keys.map(watchKey), mine = cards.filter((c) => claimKey(c.key));
  const done = (): RunAllState => at !== pageEpoch() ? { phase: "done", summary: summary(keys) } : (setRun(id, { phase: "done", keys }), runAllState(id));
  try {
    setRun(id, { phase: "running", keys, stopping: false });
    const status = await Promise.all(mine.map((c) => timed((sig) => keyStatus(c.key, sig), preflight).catch(() => null)));
    const todo: RunAllCard[] = [];
    mine.forEach((c, i) => { const k = status[i]; if (stopped() || !k) return releaseKey(c.key); if (k.status === "unused") todo.push(c); else learn(c.key, k); });
    if (stopped()) return done();
    const message = await timed((sig) => capRefusal(todo, sig), preflight);
    if (stopped()) { todo.forEach((c) => releaseKey(c.key)); return done(); }
    if (message) { todo.forEach((c) => releaseKey(c.key)); if (at === pageEpoch()) setRun(id, { phase: "refused", message }); return { phase: "refused", message }; }
    let next = 0;
    const worker = async () => { for (let c: RunAllCard | undefined; !stopped() && (c = todo[next++]); ) { const s = await startKey(c, { signal, pollMs, retryMs, stopped }); if (s.state === "job") await waitUntil(() => settled(c!.key), signal); } };
    await Promise.all(Array.from({ length: Math.min(RUN_ALL_LIMIT, todo.length) }, worker));
    todo.slice(next).forEach((c) => releaseKey(c.key));
    await waitUntil(() => keys.every((k) => keyState(k)?.state !== "starting") && todo.every((c) => settled(c.key)), signal);
    return done();
  } finally { offs.forEach((off) => off()); }
}

export async function capRefusal(cards: readonly RunAllCard[], signal?: AbortSignal): Promise<string | null> {
  const total = cards.reduce((n, c) => n + c.estimate.credits, 0);
  if (total <= 0) return null;
  const cap = await generationCap(signal).catch(() => undefined);
  if (!cap) return "The daily cap could not be read, so nothing started. Try again.";
  const left = Math.max(0, cap.dailyCap - cap.spentToday);
  return total > left ? `${plural(cards.length, "picture costs", "pictures cost")} ${plural(total, "credit", "credits")}; ${left} ${left === 1 ? "is" : "are"} left today.` : null;
}

export function stopRunAll(id: string): void {
  const run = active.get(id);
  if (!run) return;
  run.stop.abort();
  const r = runs.get(id);
  if (r?.phase === "running") setRun(id, { ...r, stopping: true });
}
export function __resetRunAll(): void { runnable.clear(); runs.clear(); views.clear(); active.clear(); __resetKeys(); }
