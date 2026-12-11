"use client";
/**
 * Run all (W1-B2, owner: Agent-B). One click on a turn's frame estimate cards starts every runnable one through the
 * same per-job path as the card's own Run (`startKey`: POST /api/generate with that card's stored key and approved
 * tuple). No batch key, no server queue: the page keeps at most four starts or open jobs at a time, and a refusal
 * because four are already open (429, no code) waits and tries that card again until Stop.
 * Before the first start it reads each key's status (a key with a job is not run again; any key that is not unused is
 * skipped) and reads the daily cap fresh: a total above what is left starts none.
 * Fix batch 1: every key's state lives in the page's one record (key-state.ts), shared with the cards. The control keeps
 * only which keys a run covers; "waiting", Stop and the summary are read from the record, so the summary always says
 * what the record knows: placed, made not placed, failed, already started (an open job this run did not start), not
 * confirmed, not started, expired. A reload ends what has not started; the server's key rule (one job per key)
 * answers every repeat with the same job.
 */
import { isFinalGenStatus } from "@stash/schema";
import { useMemo, useSyncExternalStore } from "react";
import { generationCap, keyStatus } from "./client";
import { __resetPreviews } from "./previewFlight";
import {
  __resetKeys,
  claimKey,
  emit,
  keyState,
  keyTiming,
  learn,
  pageEpoch,
  recordVersion,
  releaseKey,
  startKey,
  subscribe,
  timed,
  waitUntil,
  watchKey,
  type KeyCard,
} from "./key-state";

export { followJob, keyTiming, startedJob, trackJob, useFrameBusy } from "./key-state";

export const RUN_ALL_LIMIT = 4;

/** A card that can run now: its key, the request and the estimate it would run (the same as its own Run). */
export type RunAllCard = KeyCard;

export type RunAllState =
  | { phase: "idle" }
  | { phase: "running"; total: number; waiting: number; stopping: boolean }
  | { phase: "refused"; message: string }
  | { phase: "done"; summary: string };

type Run = { phase: "running"; keys: string[]; stopping: boolean } | { phase: "refused"; message: string } | { phase: "done"; keys: string[] };

const IDLE: RunAllState = { phase: "idle" };

/** Published by the cards: card id (its first key) -> what it would run. */
const runnable = new Map<string, RunAllCard>();
const runs = new Map<string, Run>();
const views = new Map<string, { v: number; run: Run; state: RunAllState }>();
const active = new Map<string, { promise: Promise<RunAllState>; stop: AbortController }>();

function setRun(id: string, r: Run) {
  runs.set(id, r);
  emit();
}

/** A card says what it would run (or null when it cannot run now). Emits only on a change. */
export function publishCard(cardKey: string, card: RunAllCard | null): void {
  const was = runnable.get(cardKey);
  if (card ? was?.key === card.key && was.estimate === card.estimate && was.req === card.req : !was) return;
  if (card) runnable.set(cardKey, card);
  else runnable.delete(cardKey);
  emit();
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const waitingOf = (keys: readonly string[]) => keys.filter((k) => keyState(k)?.state === "starting").length;
const runnableKey = (key: string) => {
  const s = keyState(key);
  return !s || (s.state === "unused" && !s.note);
};

/** One line from the record: what each key of the set is now. */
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
  const parts = [
    c.placed && `${c.placed} placed`,
    c.unplaced && `${c.unplaced} made, not placed`,
    c.failed && `${c.failed} failed`,
    c.started && `${c.started} already started`,
    c.unknown && `${c.unknown} not confirmed`,
    c.notStarted && `${c.notStarted} not started`,
    c.expired && `${c.expired} expired`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Nothing to run";
}

export function runAllState(id: string): RunAllState {
  const run = runs.get(id);
  if (!run) return IDLE;
  const v = recordVersion();
  const seen = views.get(id);
  if (seen && seen.v === v && seen.run === run) return seen.state;
  const state: RunAllState =
    run.phase === "running"
      ? { phase: "running", total: run.keys.length, waiting: waitingOf(run.keys), stopping: run.stopping }
      : run.phase === "done"
        ? { phase: "done", summary: summary(run.keys) }
        : run;
  views.set(id, { v, run, state });
  return state;
}

/** The control's view of one turn: its cards that can run now (in turn order) and the run state. */
export function useRunAll(id: string, cardKeys: readonly string[]): { cards: RunAllCard[]; state: RunAllState } {
  const v = useSyncExternalStore(subscribe, recordVersion, () => 0);
  const state = useSyncExternalStore(subscribe, () => runAllState(id), () => IDLE);
  const joined = cardKeys.join(" ");
  const cards = useMemo(() => joined.split(" ").flatMap((k) => runnable.get(k) ?? []).filter((c) => runnableKey(c.key)), [v, joined]);
  return { cards, state };
}

/**
 * Runs the cards (the control calls this). A second call for the same run while it is going returns the same promise.
 * `signal` is the page going away: nothing starts after it.
 */
export function runAll(id: string, cards: readonly RunAllCard[], opts: { pollMs?: number; retryMs?: number; signal?: AbortSignal } = {}): Promise<RunAllState> {
  const going = active.get(id);
  if (going) return going.promise;
  const stop = new AbortController();
  const promise = execute(id, cards, opts, stop.signal).finally(() => {
    if (active.get(id)?.stop === stop) active.delete(id);
  });
  active.set(id, { promise, stop });
  return promise;
}

async function execute(id: string, cards: readonly RunAllCard[], opts: { pollMs?: number; retryMs?: number; signal?: AbortSignal }, stop: AbortSignal): Promise<RunAllState> {
  const { pollMs, retryMs = keyTiming.retryMs, signal } = opts;
  const at = pageEpoch();
  const gone = () => !!signal?.aborted || at !== pageEpoch();
  const stopped = () => stop.aborted || gone();
  const preflight = signal ? AbortSignal.any([signal, stop]) : stop;
  const keys = cards.map((c) => c.key);
  const offs = keys.map(watchKey);
  // The keys this run may start: free now (a key another run holds, or that has a job, is only counted).
  const mine = cards.filter((c) => claimKey(c.key));
  const done = (): RunAllState => {
    if (at !== pageEpoch()) return { phase: "done", summary: summary(keys) };
    setRun(id, { phase: "done", keys });
    return runAllState(id);
  };
  try {
    setRun(id, { phase: "running", keys, stopping: false });

    // 1. What each key did. A key with a job is recorded (never run again); a key that is not unused is skipped.
    const status = await Promise.all(mine.map((c) => timed((sig) => keyStatus(c.key, sig), preflight).catch(() => null)));
    const todo: RunAllCard[] = [];
    mine.forEach((c, i) => {
      const k = status[i];
      if (stopped() || !k) return releaseKey(c.key);
      if (k.status === "unused") todo.push(c);
      else learn(c.key, k);
    });
    if (stopped()) return done();

    // 2. The total against what is left of today's cap, read now: over it, nothing starts.
    const message = await timed((sig) => capRefusal(todo, sig), preflight);
    if (stopped()) {
      todo.forEach((c) => releaseKey(c.key));
      return done();
    }
    if (message) {
      for (const c of todo) releaseKey(c.key);
      if (at === pageEpoch()) setRun(id, { phase: "refused", message });
      return { phase: "refused", message };
    }

    // 3. At most four at a time, each through the card's own start; each waits until its key settles.
    let next = 0;
    const worker = async () => {
      for (;;) {
        if (stopped()) return;
        const c = todo[next++];
        if (!c) return;
        const s = await startKey(c, { signal, pollMs, retryMs, stopped });
        if (s.state === "job") await waitUntil(() => settled(c.key), signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(RUN_ALL_LIMIT, todo.length) }, worker));
    for (const c of todo.slice(next)) releaseKey(c.key);
    // Keys another run on this page holds leave "starting"; a key of this run that was not confirmed and turned out to
    // have a job meanwhile is waited for like the others. One still not confirmed is counted as such.
    await waitUntil(() => keys.every((k) => keyState(k)?.state !== "starting") && todo.every((c) => settled(c.key)), signal);
    return done();
  } finally {
    offs.forEach((off) => off());
  }
}

/**
 * The total of `cards` against what is left of today's cap, read fresh (Run all and the make bar's count). null when
 * they may start (a free total needs no read); else why nothing starts, in words.
 */
export async function capRefusal(cards: readonly RunAllCard[], signal?: AbortSignal): Promise<string | null> {
  const total = cards.reduce((n, c) => n + c.estimate.credits, 0);
  if (total <= 0) return null;
  const cap = await generationCap(signal).catch(() => undefined);
  if (!cap) return "The daily cap could not be read, so nothing started. Try again.";
  const left = Math.max(0, cap.dailyCap - cap.spentToday);
  if (total > left) return `${plural(cards.length, "picture costs", "pictures cost")} ${plural(total, "credit", "credits")}; ${left} ${left === 1 ? "is" : "are"} left today.`;
  return null;
}

/** A key a run is done with: not starting, and no confirmed job still open. */
function settled(key: string): boolean {
  const s = keyState(key);
  return s?.state !== "starting" && !(s?.state === "job" && !isFinalGenStatus(s.job.status));
}

/** Stop: no more starts (a start waiting for a free slot gives up); the open jobs finish and are counted. */
export function stopRunAll(id: string): void {
  const run = active.get(id);
  if (!run) return;
  run.stop.abort();
  const r = runs.get(id);
  if (r?.phase === "running") setRun(id, { ...r, stopping: true });
}

/** Tests and a new page: forget every run, key, job and mark, and stop following. */
export function __resetRunAll(): void {
  runnable.clear();
  runs.clear();
  views.clear();
  active.clear();
  __resetKeys();
  __resetPreviews();
}
