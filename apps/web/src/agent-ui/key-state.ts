"use client";
/**
 * The page's one record of approval-key state (W1-B2 fix batch 1, owner: Agent-B). An estimate card and Run all read
 * and write only this record; neither keeps its own copy. Per key: `checking` (a history card asks the server),
 * `unused`, `starting` (`sent` false while it waits its turn or a free slot), `unconfirmed` (a start or a poll lost its
 * answer: it may have started), `job` (the job, updated as it changes) or `expired`.
 * - A job is recorded under every key it answers for: the key that started it and any key whose status read returned it
 *   (a card re-priced and run in another tab). One update reaches every one of them.
 * - A start whose answer is lost asks the key; when that read fails too the key is `unconfirmed`, never failed and never
 *   runnable. It is read again by key with a bounded backoff while a card or a run watches it, until it is `job`, `unused`
 *   or `expired`. Starting the same key again is safe (one job per key on the server).
 * - Polls that keep failing make a job `unconfirmed` (no "Generating" forever); it is polled again, with backoff, while
 *   anything watches it.
 * - The frame busy mark is an open, confirmed job with that frame. A canvas reads its open frame jobs once on load.
 * - A job is final for a key: no later answer (an older read, a refusal) puts the key back to unused or expired.
 * - Only a job or a start outlives the last card or run that watched the key; any other state is dropped then, so a card
 *   that mounts again asks the server. A read that fails is `unconfirmed`, never unused or expired.
 * - Every key and job read has a deadline: one that never answers counts as a failed read.
 * Module level, not React state: the thread unmounts when the dock folds, the record and the marks stay.
 */
import { isFinalGenStatus, type GenEstimate, type GenEstimateRequest, type GenJob, type GenKeyStatus } from "@stash/schema";
import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { AgentHttpError, generate, getJob, keyStatus, openFrameJobs } from "./client";
import { runBody } from "./run-body";
import { GEN_ERROR_WORDS } from "./thread";

export type KeyState =
  | { state: "checking" }
  /** `note`: why the last start on this key did not happen; `changed`: the server says the price moved (re-price). */
  | { state: "unused"; note?: string; changed?: boolean }
  | { state: "starting"; sent: boolean }
  | { state: "unconfirmed"; job?: GenJob }
  | { state: "job"; job: GenJob; pollUnknown?: true }
  | { state: "expired" };

/** What a card would run: its key, the request and the estimate (the same as its own Run). */
export interface KeyCard {
  key: string;
  req: GenEstimateRequest;
  estimate: GenEstimate;
}

const CHECKING: KeyState = { state: "checking" };
const UNUSED: KeyState = { state: "unused" };
const WAITING: KeyState = { state: "starting", sent: false };
const SENT: KeyState = { state: "starting", sent: true };
const EXPIRED: KeyState = { state: "expired" };
const UNCONFIRMED: KeyState = { state: "unconfirmed" };

/** Test hooks change these; the page uses the defaults. */
export const keyTiming = { pollMs: 1500, lostAfter: 3, backoffMs: 1000, maxBackoffMs: 15_000, startTimeoutMs: 120_000, retryMs: 2000, readTimeoutMs: 20_000 };
const DEFAULT_TIMING = { ...keyTiming };

let epoch = 0;
let version = 0;
let life = new AbortController();
const listeners = new Set<() => void>();
export const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
export const pageEpoch = () => epoch;
export const recordVersion = () => version;
export function emit(): void {
  version++;
  for (const l of [...listeners]) l();
}

const keys = new Map<string, KeyState>();
const jobs = new Map<string, GenJob>();
/** Job ids whose last polls failed: shown `unconfirmed`, no busy mark. */
const lost = new Set<string>();
const missedPoll = new Set<string>();
const jobViewers = new Map<string, number>();
/** Job id -> every key it answers for. */
const aliases = new Map<string, Set<string>>();
const busy = new Map<string, GenJob>();
const watchers = new Map<string, number>();
const frameWatchers = new Map<string, number>();
interface Follow {
  done: Promise<GenJob>;
  resolve: (j: GenJob) => void;
  reject: (e: unknown) => void;
  pollMs: number;
  running: boolean;
}
const follows = new Map<string, Follow>();
const reconciling = new Set<string>();
const hydrated = new Set<string>();

export function keyState(key: string): KeyState | undefined {
  return keys.get(key);
}

/** The job a key started or answers for (the latest state the page has). */
export function startedJob(key: string): GenJob | undefined {
  const s = keys.get(key);
  return s?.state === "job" || s?.state === "unconfirmed" ? s.job : undefined;
}

const hasJob = (s: KeyState | undefined) => (s?.state === "job" || s?.state === "unconfirmed") && !!s.job;

/** Every write of a state without a job goes through here: a key that has a job keeps it. */
function put(key: string, s: KeyState) {
  if (hasJob(keys.get(key))) return;
  keys.set(key, s);
  emit();
}

/** A key or job read with a deadline: aborted with the page, with `signal`, or after `keyTiming.readTimeoutMs`. */
export async function timed<T>(read: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const c = new AbortController();
  const stop = () => c.abort();
  const t = setTimeout(stop, keyTiming.readTimeoutMs);
  const from = [life.signal, ...(signal ? [signal] : [])];
  for (const x of from) x.aborted ? stop() : x.addEventListener("abort", stop, { once: true });
  try {
    return await read(c.signal);
  } finally {
    clearTimeout(t);
    for (const x of from) x.removeEventListener("abort", stop);
  }
}

/** Writes the job's state to every key it answers for, and the frame's mark. */
function spread(job: GenJob) {
  const view: KeyState = lost.has(job.id) ? { state: "unconfirmed", job }
    : { state: "job", job, ...(missedPoll.has(job.id) ? { pollUnknown: true } : {}) };
  for (const k of aliases.get(job.id) ?? []) keys.set(k, view);
  if (job.frameId) {
    if (!isFinalGenStatus(job.status) && !lost.has(job.id)) busy.set(job.frameId, job);
    else if (busy.get(job.frameId)?.id === job.id) busy.delete(job.frameId);
  }
  emit();
}

/** A job read from the server (a start, a status read, a poll): confirmed. A final state never goes back to open. */
function update(job: GenJob) {
  const was = jobs.get(job.id);
  if (!(was && isFinalGenStatus(was.status) && !isFinalGenStatus(job.status))) jobs.set(job.id, job);
  lost.delete(job.id);
  missedPoll.delete(job.id);
  spread(jobs.get(job.id)!);
}

/** Records `job` under the key that started it and under `also`, and follows it until it is final. */
function link(job: GenJob, also: readonly (string | undefined)[] = [], pollMs?: number): Promise<GenJob> {
  const set = aliases.get(job.id) ?? new Set<string>();
  aliases.set(job.id, set);
  for (const k of [job.approvalKey ?? undefined, ...also]) if (k) set.add(k);
  update(job);
  return track(job.id, pollMs);
}

/** What a status read said about `key` (a job or an expiry also holds for `also`, the keys it stands for). */
export function learn(key: string, k: GenKeyStatus, also: readonly (string | undefined)[] = []): KeyState {
  if (k.status === "job") void link(k.job, [key, ...also]).catch(() => undefined);
  else if (k.status === "unused") put(key, UNUSED);
  else expire(key, ...also);
  return keys.get(key)!;
}

/** Keys that can never run again (retired or unknown): nothing to press. */
export function expire(...ks: readonly (string | undefined)[]): void {
  for (const k of ks) if (k) put(k, EXPIRED);
}

/** Keys whose read failed: they may have a job. Nothing to press; read again while watched. */
export function unsure(...ks: readonly (string | undefined)[]): void {
  for (const k of ks) {
    if (!k) continue;
    put(k, UNCONFIRMED);
    reconcile(k);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const signals = [life.signal, ...(signal ? [signal] : [])];
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      for (const s of signals) s.removeEventListener("abort", done);
      resolve();
    }
    for (const s of signals) s.addEventListener("abort", done, { once: true });
  });
export { sleep as pageSleep };

/** Resolves when `pred` holds (checked on every change), when `signal` aborts or when the page resets. */
export function waitUntil(pred: () => boolean, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const at = epoch;
    const check = () => {
      if (!pred() && !signal?.aborted && at === epoch) return;
      listeners.delete(check);
      signal?.removeEventListener("abort", check);
      resolve();
    };
    listeners.add(check);
    signal?.addEventListener("abort", check, { once: true });
    check();
  });
}

function watchedJob(id: string): boolean {
  if (jobViewers.get(id)) return true;
  for (const k of aliases.get(id) ?? []) if (watchers.get(k)) return true;
  const frame = jobs.get(id)?.frameId;
  return !!(frame && frameWatchers.get(frame));
}

/** Follows a job until it is final, once for the page. Failed polls make it `unconfirmed`; it is polled on with backoff. */
function track(id: string, pollMs = keyTiming.pollMs): Promise<GenJob> {
  const job = jobs.get(id)!;
  if (isFinalGenStatus(job.status)) return Promise.resolve(job);
  let f = follows.get(id);
  if (!f) {
    let resolve!: (j: GenJob) => void;
    let reject!: (e: unknown) => void;
    const done = new Promise<GenJob>((res, rej) => ((resolve = res), (reject = rej)));
    done.catch(() => undefined);
    f = { done, resolve, reject, pollMs, running: false };
    follows.set(id, f);
  }
  if (!f.running) void poll(id, f);
  return f.done;
}

async function poll(id: string, f: Follow) {
  f.running = true;
  const at = epoch;
  let fails = 0;
  let wait = f.pollMs;
  try {
    for (;;) {
      await sleep(wait);
      if (at !== epoch) return;
      // Nobody looks at a job the page lost touch with: pause; a card or a frame that mounts resumes it.
      if (lost.has(id) && !watchedJob(id)) return;
      try {
        const j = await timed((sig) => getJob(id, sig));
        if (at !== epoch) return;
        fails = 0;
        wait = f.pollMs;
        update(j);
        if (isFinalGenStatus(j.status)) {
          follows.delete(id);
          return f.resolve(j);
        }
      } catch {
        if (at !== epoch) return;
        const first = !missedPoll.has(id);
        missedPoll.add(id);
        const justLost = ++fails >= keyTiming.lostAfter && !lost.has(id);
        if (justLost) lost.add(id);
        if (first || justLost) spread(jobs.get(id)!);
        wait = lost.has(id) ? Math.min(keyTiming.maxBackoffMs, Math.max(keyTiming.backoffMs, wait * 2)) : f.pollMs;
      }
    }
  } finally {
    f.running = false;
  }
}

/** Reads an `unconfirmed` key (no job known) again with a bounded backoff while it is watched. */
function reconcile(key: string) {
  if (reconciling.has(key)) return;
  reconciling.add(key);
  const at = epoch;
  void (async () => {
    let wait = keyTiming.backoffMs;
    try {
      for (;;) {
        await sleep(wait);
        if (at !== epoch || keys.get(key) !== UNCONFIRMED || !watchers.get(key)) return;
        try {
          const k = await timed((sig) => keyStatus(key, sig));
          // An answer for a key that moved on meanwhile (this page started it, a job was learned) is dropped.
          if (at !== epoch || (k.status !== "job" && keys.get(key) !== UNCONFIRMED)) return;
          learn(key, k);
          return;
        } catch {
          wait = Math.min(keyTiming.maxBackoffMs, wait * 2);
        }
      }
    } finally {
      reconciling.delete(key);
    }
  })();
}

function resume(key: string) {
  const s = keys.get(key);
  if (s?.state !== "unconfirmed") return;
  if (s.job) void track(s.job.id).catch(() => undefined);
  else reconcile(key);
}

/** A card or a run looks at `key`: an `unconfirmed` key is checked again while anything watches it. */
export function watchKey(key: string): () => void {
  watchers.set(key, (watchers.get(key) ?? 0) + 1);
  resume(key);
  return () => {
    const n = (watchers.get(key) ?? 1) - 1;
    if (n > 0) return void watchers.set(key, n);
    watchers.delete(key);
    // Nothing looks at the key now: only a job or a start is kept. The next card that mounts asks the server.
    const s = keys.get(key);
    if (s && !hasJob(s) && s.state !== "starting") {
      keys.delete(key);
      emit();
    }
  };
}

/**
 * One status read when a history card mounts: the key shows "checking" until it answers (also a key the page knew as
 * unused: another tab may have run or re-priced it). A read that fails leaves it `unconfirmed`: nothing to press, read
 * again with backoff while watched. Keys that are starting, have a job, are unconfirmed or expired are not read.
 */
export function readKey(key: string): void {
  const was = keys.get(key);
  if (was && was.state !== "unused") return;
  put(key, CHECKING);
  const at = epoch;
  const open = (s: KeyState | undefined) => s === CHECKING || s?.state === "unused";
  timed((sig) => keyStatus(key, sig)).then(
    (k) => {
      if (at !== epoch || (k.status !== "job" && !open(keys.get(key)))) return;
      learn(key, k);
    },
    // It may have a job (a start whose answer was lost before a reload, a run in another tab): never unused or expired.
    () => at === epoch && open(keys.get(key)) && unsure(key),
  );
}

/** A run takes an unused key (or one the page has not read): it shows "Waiting to start". False when it is not free. */
export function claimKey(key: string): boolean {
  const s = keys.get(key);
  if (s && s.state !== "unused") return false;
  put(key, WAITING);
  return true;
}

/** A run lets go of a key it took and did not send. */
export function releaseKey(key: string): void {
  if (keys.get(key) === WAITING) put(key, UNUSED);
}

export function errorWords(err: unknown): string {
  if (err instanceof AgentHttpError) {
    if (err.code === "source_not_image" && err.message) return err.message;
    if (err.code && err.code in GEN_ERROR_WORDS) return GEN_ERROR_WORDS[err.code as keyof typeof GEN_ERROR_WORDS] + ".";
    if (err.status === 501) return "Generation is not available yet.";
    return err.message;
  }
  return "The local server did not answer.";
}

/** A refusal that says the server did not take the start: a 4xx, other than a changed price (the key may have a job). */
const refusal = (e: unknown): e is AgentHttpError => e instanceof AgentHttpError && e.status >= 400 && e.status < 500 && e.code !== "estimate_changed";

/**
 * Starts one key through the card's own path (POST /api/generate with `runBody`) and records what happened. A key that
 * is starting, has a job, is unconfirmed or expired is not sent again. `retryMs`: a refusal because four are open (429,
 * no code) waits and tries again until `stopped()`. A lost answer asks the key; a lost read too leaves it `unconfirmed`.
 */
export async function startKey(
  c: KeyCard,
  o: { signal?: AbortSignal; pollMs?: number; retryMs?: number; stopped?: () => boolean } = {},
): Promise<KeyState> {
  const s = keys.get(c.key);
  if (s && (s.state === "job" || s.state === "unconfirmed" || s.state === "expired" || s === SENT)) return s;
  const body = runBody(c.req, c.estimate);
  if (!body) return s ?? UNUSED;
  const at = epoch;
  for (;;) {
    put(c.key, SENT);
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), keyTiming.startTimeoutMs);
    try {
      const job = await generate(body, AbortSignal.any([life.signal, late.signal, ...(o.signal ? [o.signal] : [])]));
      if (at !== epoch) return UNUSED;
      void link(job, [c.key], o.pollMs).catch(() => undefined);
      return keys.get(c.key)!;
    } catch (e) {
      if (at !== epoch) return UNUSED;
      if (e instanceof AgentHttpError && e.status === 429 && !e.code) {
        // Four are open (this tab or another): the key was not taken.
        if (o.retryMs === undefined) return (put(c.key, { state: "unused", note: errorWords(e) }), keys.get(c.key)!);
        if (o.stopped?.() || o.signal?.aborted) return (put(c.key, UNUSED), UNUSED);
        put(c.key, WAITING);
        await sleep(o.retryMs, o.signal);
        if (at !== epoch) return UNUSED;
        if (o.stopped?.() || o.signal?.aborted) return (put(c.key, UNUSED), UNUSED);
        continue;
      }
      if (refusal(e)) return (put(c.key, { state: "unused", note: errorWords(e) }), keys.get(c.key)!);
      // No answer, a server error or a changed price: what the key did decides (a start that reached the server is
      // followed, never sent again). An unreadable key is not confirmed: it may have started.
      const k = await timed((sig) => keyStatus(c.key, sig), o.signal).catch(() => null);
      if (at !== epoch) return UNUSED;
      if (!k) unsure(c.key);
      else if (k.status === "unused") {
        const changed = e instanceof AgentHttpError && e.code === "estimate_changed";
        put(c.key, changed ? { state: "unused", note: errorWords(e), changed } : { state: "unused", note: errorWords(e) });
      } else learn(c.key, k);
      return keys.get(c.key)!;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Follows a job (a card's own start that is not keyed, a found job). Resolves with its final state. */
export function trackJob(job: GenJob, pollMs?: number, key?: string): Promise<GenJob> {
  return link(job, [key], pollMs);
}

/** Track one viewer through transient read failures, including jobs from older responses with no key. */
export function followJob(job: GenJob, opts: { signal: AbortSignal; pollMs?: number; onUpdate?: (j: GenJob, unknown: boolean) => void }): Promise<GenJob> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    let last: GenJob | undefined;
    let lastUnknown = false;
    jobViewers.set(job.id, (jobViewers.get(job.id) ?? 0) + 1);
    const off = () => {
      if (!listeners.delete(check)) return;
      const count = (jobViewers.get(job.id) ?? 1) - 1;
      if (count > 0) jobViewers.set(job.id, count);
      else jobViewers.delete(job.id);
      opts.signal.removeEventListener("abort", stop);
    };
    function stop() {
      off();
      reject(new DOMException("Aborted", "AbortError"));
    }
    function check() {
      const j = jobs.get(job.id);
      const unknown = missedPoll.has(job.id);
      if (j && (j !== last || unknown !== lastUnknown)) {
        last = j;
        lastUnknown = unknown;
        if (!opts.signal.aborted) opts.onUpdate?.(j, unknown);
      }
    }
    listeners.add(check);
    opts.signal.addEventListener("abort", stop, { once: true });
    link(job, [], opts.pollMs).then(
      (f) => (off(), resolve(f)),
      (e: unknown) => (off(), reject(e)),
    );
  });
}

/** The canvas's open frame jobs, read once per canvas on load: their marks show though no thread is open. */
export function hydrateCanvas(canvasId: string): void {
  if (hydrated.has(canvasId)) return;
  hydrated.add(canvasId);
  const at = epoch;
  openFrameJobs(canvasId, life.signal).then(
    (open) => at === epoch && open.forEach((j) => void link(j).catch(() => undefined)),
    () => at === epoch && hydrated.delete(canvasId),
  );
}

/** A card's view of its key. `initial`: what an unread key means ("read": ask the server once; "unused": this session's). */
export function useKeyState(key: string | undefined, initial: "read" | "unused", card?: RefObject<HTMLElement | null>, issuedAt?: number): KeyState | null {
  const s = useSyncExternalStore(subscribe, () => (key ? keys.get(key) : undefined), () => undefined);
  useEffect(() => {
    if (!key) return;
    const off = watchKey(key);
    if (initial === "read") readKey(key);
    // Server approval is capacity-bound, not timed. Bound automatic refresh to the
    // first 15 minutes of a visible quote. History still gets its authoritative read.
    const el = card?.current;
    if (!el || (!issuedAt && initial === "read")) return off;
    const until = (issuedAt ?? Date.now()) + 15 * 60_000;
    if (until <= Date.now()) return off;
    let visible = typeof IntersectionObserver === "undefined";
    const refresh = () => {
      if (!visible || Date.now() >= until || document.hidden || (keys.has(key) && keys.get(key)?.state !== "unused")) return;
      const at = epoch;
      void timed(signal => keyStatus(key, signal)).then(status => {
        if (at !== epoch || !watchers.has(key) || status.status === "unused") return;
        if (status.status === "job" || !keys.has(key) || keys.get(key)?.state === "unused") learn(key, status);
      }).catch(() => { /* A background refresh never replaces a confirmed state. */ });
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const observe = (shown: boolean) => {
      visible = shown;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      if (!shown || Date.now() >= until) return;
      window.addEventListener("focus", refresh);
      timer = setInterval(refresh, 30_000);
    };
    const observer = visible ? null : new IntersectionObserver(([entry]) => {
      observe(!!entry?.isIntersecting);
      if (visible) refresh();
    });
    if (observer) observer.observe(el);
    else observe(true);
    const stop = () => {
      observer?.disconnect();
      observe(false);
    };
    const expiry = setTimeout(stop, until - Date.now());
    return () => {
      clearTimeout(expiry);
      stop();
      off();
    };
  }, [key, initial, card, issuedAt]);
  if (!key) return null;
  return s ?? (initial === "read" ? CHECKING : UNUSED);
}

/** True while the frame has an open, confirmed generation (no doc write: a page-only mark). */
export function useFrameBusy(frameId: string): boolean {
  useEffect(() => {
    frameWatchers.set(frameId, (frameWatchers.get(frameId) ?? 0) + 1);
    for (const j of jobs.values()) if (j.frameId === frameId && lost.has(j.id)) void track(j.id).catch(() => undefined);
    return () => {
      const n = (frameWatchers.get(frameId) ?? 1) - 1;
      if (n > 0) frameWatchers.set(frameId, n);
      else frameWatchers.delete(frameId);
    };
  }, [frameId]);
  return useSyncExternalStore(subscribe, () => busy.has(frameId), () => false);
}

/** A canvas reads its open frame jobs once (FrameLayer). */
export function useCanvasJobs(canvasId: string | undefined): void {
  useEffect(() => {
    if (canvasId) hydrateCanvas(canvasId);
  }, [canvasId]);
}

/** Tests and a new page: forget every key, job and mark, and stop following. */
export function __resetKeys(): void {
  epoch++;
  life.abort();
  life = new AbortController();
  for (const f of follows.values()) f.reject(new DOMException("Aborted", "AbortError"));
  follows.clear();
  keys.clear();
  jobs.clear();
  lost.clear();
  missedPoll.clear();
  jobViewers.clear();
  aliases.clear();
  busy.clear();
  reconciling.clear();
  hydrated.clear();
  Object.assign(keyTiming, DEFAULT_TIMING);
  emit();
}
