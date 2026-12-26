"use client";
import { isFinalGenStatus, type GenEstimate, type GenEstimateRequest, type GenJob, type GenKeyStatus } from "@stash/schema";
import { useEffect, useSyncExternalStore, type RefObject } from "react";
import { AgentHttpError, generate, getJob, keyStatus, openFrameJobs } from "./client";
import { runBody } from "./run-body";
import { sleep } from "./shared";
import { GEN_ERROR_WORDS, plainError } from "./thread";

export type KeyState = { state: "checking" } | { state: "unused"; note?: string; changed?: boolean } | { state: "starting"; sent: boolean } | { state: "unconfirmed"; job?: GenJob } | { state: "job"; job: GenJob; pollUnknown?: true } | { state: "expired" };
export interface KeyCard { key: string; req: GenEstimateRequest; estimate: GenEstimate; }

const CHECKING: KeyState = { state: "checking" }, UNUSED: KeyState = { state: "unused" }, WAITING: KeyState = { state: "starting", sent: false }, SENT: KeyState = { state: "starting", sent: true }, EXPIRED: KeyState = { state: "expired" }, UNCONFIRMED: KeyState = { state: "unconfirmed" };
export const keyTiming = { pollMs: 1500, lostAfter: 3, backoffMs: 1000, maxBackoffMs: 15_000, startTimeoutMs: 120_000, retryMs: 2000, readTimeoutMs: 20_000 };
const DEFAULT_TIMING = { ...keyTiming };

let epoch = 0, version = 0, life = new AbortController();
const listeners = new Set<() => void>(), resetHooks = new Set<() => void>();
export const onKeyReset = (fn: () => void) => { resetHooks.add(fn); };
export const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
export const pageEpoch = () => epoch, recordVersion = () => version, emit = () => { version++; for (const l of [...listeners]) l(); };

const keys = new Map<string, KeyState>(), jobs = new Map<string, GenJob>(), lost = new Set<string>(), missedPoll = new Set<string>();
const jobViewers = new Map<string, number>(), aliases = new Map<string, Set<string>>(), busy = new Map<string, GenJob>();
const watchers = new Map<string, number>(), frameWatchers = new Map<string, number>(), reconciling = new Set<string>(), hydrated = new Set<string>();
const follows = new Map<string, { done: Promise<GenJob>; resolve: (j: GenJob) => void; reject: (e: unknown) => void; pollMs: number; running: boolean }>();

const bump = (map: Map<string, number>, key: string, d: number) => { const n = (map.get(key) ?? 0) + d; n > 0 ? map.set(key, n) : map.delete(key); return n; };
const jobOf = (s: KeyState | undefined) => (s?.state === "job" || s?.state === "unconfirmed" ? s.job : undefined);
const put = (key: string, s: KeyState) => { if (!jobOf(keys.get(key))) { keys.set(key, s); emit(); } };
const anySig = (...sigs: (AbortSignal | undefined)[]) => AbortSignal.any([life.signal, ...sigs.filter((s): s is AbortSignal => !!s)]);
export const keyState = (key: string) => keys.get(key), startedJob = (key: string) => jobOf(keys.get(key));
export const timed = <T,>(read: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) => read(anySig(AbortSignal.timeout(keyTiming.readTimeoutMs), signal));
export const pageSleep = (ms: number, signal?: AbortSignal) => sleep(ms, anySig(signal));

function spread(job: GenJob) {
  const view: KeyState = lost.has(job.id) ? { state: "unconfirmed", job } : { state: "job", job, ...(missedPoll.has(job.id) ? { pollUnknown: true } : {}) };
  for (const k of aliases.get(job.id) ?? []) keys.set(k, view);
  if (job.frameId) { if (!isFinalGenStatus(job.status) && !lost.has(job.id)) busy.set(job.frameId, job); else if (busy.get(job.frameId)?.id === job.id) busy.delete(job.frameId); }
  emit();
}
function saveJob(job: GenJob) {
  const was = jobs.get(job.id);
  if (!(was && isFinalGenStatus(was.status) && !isFinalGenStatus(job.status))) jobs.set(job.id, job);
  lost.delete(job.id); missedPoll.delete(job.id); spread(jobs.get(job.id)!);
}
function link(job: GenJob, also: readonly (string | undefined)[] = [], pollMs?: number): Promise<GenJob> {
  const set = aliases.get(job.id) ?? new Set<string>();
  aliases.set(job.id, set);
  for (const k of [job.approvalKey ?? undefined, ...also]) if (k) set.add(k);
  saveJob(job);
  return track(job.id, pollMs);
}
export function learn(key: string, k: GenKeyStatus, also: readonly (string | undefined)[] = []): KeyState {
  if (k.status === "job") void link(k.job, [key, ...also]).catch(() => undefined);
  else if (k.status === "unused") put(key, UNUSED);
  else for (const x of [key, ...also]) if (x) put(x, EXPIRED);
  return keys.get(key)!;
}
export const unsure = (...ks: readonly (string | undefined)[]) => { for (const k of ks) if (k) { put(k, UNCONFIRMED); reconcile(k); } };
export function waitUntil(pred: () => boolean, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const at = epoch, check = () => { if (!pred() && !signal?.aborted && at === epoch) return; listeners.delete(check); signal?.removeEventListener("abort", check); resolve(); };
    listeners.add(check); signal?.addEventListener("abort", check, { once: true }); check();
  });
}

const watchedJob = (id: string) => !!jobViewers.get(id) || !!(jobs.get(id)?.frameId && frameWatchers.get(jobs.get(id)!.frameId!)) || [...(aliases.get(id) ?? [])].some((k) => watchers.get(k));
function track(id: string, pollMs = keyTiming.pollMs): Promise<GenJob> {
  const job = jobs.get(id)!;
  if (isFinalGenStatus(job.status)) return Promise.resolve(job);
  let f = follows.get(id);
  if (!f) {
    let resolve!: (j: GenJob) => void, reject!: (e: unknown) => void;
    const done = new Promise<GenJob>((res, rej) => ((resolve = res), (reject = rej)));
    done.catch(() => undefined);
    follows.set(id, (f = { done, resolve, reject, pollMs, running: false }));
  }
  if (!f.running) void poll(id, f);
  return f.done;
}
async function poll(id: string, f: { resolve: (j: GenJob) => void; pollMs: number; running: boolean }) {
  f.running = true;
  const at = epoch;
  let fails = 0, wait = f.pollMs;
  try {
    for (;;) {
      await pageSleep(wait);
      if (at !== epoch || (lost.has(id) && !watchedJob(id))) return;
      try {
        const j = await timed((sig) => getJob(id, sig));
        if (at !== epoch) return;
        fails = 0; wait = f.pollMs; saveJob(j);
        if (isFinalGenStatus(j.status)) { follows.delete(id); return f.resolve(j); }
      } catch {
        if (at !== epoch) return;
        const first = !missedPoll.has(id); missedPoll.add(id);
        const justLost = ++fails >= keyTiming.lostAfter && !lost.has(id);
        if (justLost) lost.add(id);
        if (first || justLost) spread(jobs.get(id)!);
        wait = lost.has(id) ? Math.min(keyTiming.maxBackoffMs, Math.max(keyTiming.backoffMs, wait * 2)) : f.pollMs;
      }
    }
  } finally { f.running = false; }
}
function reconcile(key: string) {
  if (reconciling.has(key)) return;
  reconciling.add(key);
  const at = epoch;
  void (async () => {
    let wait = keyTiming.backoffMs;
    try {
      for (;;) {
        await pageSleep(wait);
        if (at !== epoch || keys.get(key) !== UNCONFIRMED || !watchers.get(key)) return;
        try { const k = await timed((sig) => keyStatus(key, sig)); if (at === epoch && (k.status === "job" || keys.get(key) === UNCONFIRMED)) learn(key, k); return; }
        catch { wait = Math.min(keyTiming.maxBackoffMs, wait * 2); }
      }
    } finally { reconciling.delete(key); }
  })();
}

export function watchKey(key: string): () => void {
  bump(watchers, key, 1);
  const cur = keys.get(key);
  if (cur?.state === "unconfirmed") cur.job ? void track(cur.job.id).catch(() => undefined) : reconcile(key);
  return () => { if (bump(watchers, key, -1) <= 0) { const s = keys.get(key); if (s && !jobOf(s) && s.state !== "starting") { keys.delete(key); emit(); } } };
}
export function readKey(key: string): void {
  const was = keys.get(key);
  if (was && was.state !== "unused") return;
  put(key, CHECKING);
  const at = epoch, open = (s: KeyState | undefined) => s === CHECKING || s?.state === "unused";
  timed((sig) => keyStatus(key, sig)).then((k) => { if (at === epoch && (k.status === "job" || open(keys.get(key)))) learn(key, k); }, () => at === epoch && open(keys.get(key)) && unsure(key));
}
export const claimKey = (key: string) => { const s = keys.get(key); if (s && s.state !== "unused") return false; put(key, WAITING); return true; };
export const releaseKey = (key: string) => { if (keys.get(key) === WAITING) put(key, UNUSED); };
export const errorWords = (err: unknown): string => !(err instanceof AgentHttpError) ? "The local server did not answer." : err.code === "source_not_image" && err.message ? plainError(err.message) : err.code && err.code in GEN_ERROR_WORDS ? GEN_ERROR_WORDS[err.code as keyof typeof GEN_ERROR_WORDS] + "." : err.status === 501 ? "Generation is not available yet." : err.message;
const refusal = (e: unknown): e is AgentHttpError => e instanceof AgentHttpError && e.status >= 400 && e.status < 500 && e.code !== "estimate_changed";

export async function startKey(c: KeyCard, o: { signal?: AbortSignal; pollMs?: number; retryMs?: number; stopped?: () => boolean } = {}): Promise<KeyState> {
  const s = keys.get(c.key);
  if (s && (s.state === "job" || s.state === "unconfirmed" || s.state === "expired" || s === SENT)) return s;
  const body = runBody(c.req, c.estimate);
  if (!body) return s ?? UNUSED;
  const at = epoch;
  for (;;) {
    put(c.key, SENT);
    try {
      const job = await generate(body, anySig(AbortSignal.timeout(keyTiming.startTimeoutMs), o.signal));
      if (at !== epoch) return UNUSED;
      void link(job, [c.key], o.pollMs).catch(() => undefined);
      return keys.get(c.key)!;
    } catch (e) {
      if (at !== epoch) return UNUSED;
      if (e instanceof AgentHttpError && e.status === 429 && !e.code) {
        if (o.retryMs === undefined) return (put(c.key, { state: "unused", note: errorWords(e) }), keys.get(c.key)!);
        if (o.stopped?.() || o.signal?.aborted) return (put(c.key, UNUSED), UNUSED);
        put(c.key, WAITING); await pageSleep(o.retryMs, o.signal);
        if (at !== epoch) return UNUSED;
        if (o.stopped?.() || o.signal?.aborted) return (put(c.key, UNUSED), UNUSED);
        continue;
      }
      if (refusal(e)) return (put(c.key, { state: "unused", note: errorWords(e) }), keys.get(c.key)!);
      const k = await timed((sig) => keyStatus(c.key, sig), o.signal).catch(() => null);
      if (at !== epoch) return UNUSED;
      if (!k) unsure(c.key);
      else if (k.status === "unused") put(c.key, { state: "unused", note: errorWords(e), ...(e instanceof AgentHttpError && e.code === "estimate_changed" ? { changed: true } : {}) });
      else learn(c.key, k);
      return keys.get(c.key)!;
    }
  }
}

export const trackJob = (job: GenJob, pollMs?: number, key?: string) => link(job, [key], pollMs);
export function followJob(job: GenJob, opts: { signal: AbortSignal; pollMs?: number; onUpdate?: (j: GenJob, unknown: boolean) => void }): Promise<GenJob> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    let last: GenJob | undefined, lastUnknown = false;
    bump(jobViewers, job.id, 1);
    const off = () => { if (listeners.delete(check)) { bump(jobViewers, job.id, -1); opts.signal.removeEventListener("abort", stop); } };
    const stop = () => { off(); reject(new DOMException("Aborted", "AbortError")); };
    const check = () => { const j = jobs.get(job.id), unknown = missedPoll.has(job.id); if (j && (j !== last || unknown !== lastUnknown)) { last = j; lastUnknown = unknown; if (!opts.signal.aborted) opts.onUpdate?.(j, unknown); } };
    listeners.add(check); opts.signal.addEventListener("abort", stop, { once: true });
    link(job, [], opts.pollMs).then((f) => (off(), resolve(f)), (e: unknown) => (off(), reject(e)));
  });
}
export function hydrateCanvas(canvasId: string): void {
  if (hydrated.has(canvasId)) return;
  hydrated.add(canvasId);
  const at = epoch;
  openFrameJobs(canvasId, life.signal).then((open) => at === epoch && open.forEach((j) => void link(j).catch(() => undefined)), () => at === epoch && hydrated.delete(canvasId));
}
export function useKeyState(key: string | undefined, initial: "read" | "unused", card?: RefObject<HTMLElement | null>, issuedAt?: number): KeyState | null {
  const s = useSyncExternalStore(subscribe, () => (key ? keys.get(key) : undefined), () => undefined);
  useEffect(() => {
    if (!key) return;
    const off = watchKey(key);
    if (initial === "read") readKey(key);
    const el = card?.current, until = (issuedAt ?? Date.now()) + 15 * 60_000;
    if (!el || (!issuedAt && initial === "read") || until <= Date.now()) return off;
    let visible = typeof IntersectionObserver === "undefined", timer: ReturnType<typeof setInterval> | undefined;
    const refresh = () => {
      if (!visible || Date.now() >= until || document.hidden || (keys.has(key) && keys.get(key)?.state !== "unused")) return;
      const at = epoch;
      void timed((sig) => keyStatus(key, sig)).then((st) => { if (at === epoch && watchers.has(key) && st.status !== "unused" && (st.status === "job" || !keys.has(key) || keys.get(key)?.state === "unused")) learn(key, st); }).catch(() => undefined);
    };
    const observe = (shown: boolean) => { visible = shown; clearInterval(timer); window.removeEventListener("focus", refresh); if (shown && Date.now() < until) { window.addEventListener("focus", refresh); timer = setInterval(refresh, 30_000); } };
    const observer = visible ? null : new IntersectionObserver(([e]) => { observe(!!e?.isIntersecting); if (visible) refresh(); });
    observer ? observer.observe(el) : observe(true);
    const stop = () => { observer?.disconnect(); observe(false); }, expiry = setTimeout(stop, until - Date.now());
    return () => { clearTimeout(expiry); stop(); off(); };
  }, [key, initial, card, issuedAt]);
  return key ? (s ?? (initial === "read" ? CHECKING : UNUSED)) : null;
}
export function useFrameBusy(frameId: string): boolean {
  useEffect(() => { bump(frameWatchers, frameId, 1); for (const j of jobs.values()) if (j.frameId === frameId && lost.has(j.id)) void track(j.id).catch(() => undefined); return () => { bump(frameWatchers, frameId, -1); }; }, [frameId]);
  return useSyncExternalStore(subscribe, () => busy.has(frameId), () => false);
}
export const useCanvasJobs = (canvasId: string | undefined) => { useEffect(() => { if (canvasId) hydrateCanvas(canvasId); }, [canvasId]); };
export function __resetKeys(): void {
  epoch++; life.abort(); life = new AbortController();
  for (const f of follows.values()) f.reject(new DOMException("Aborted", "AbortError"));
  [follows, keys, jobs, lost, missedPoll, jobViewers, aliases, busy, reconciling, hydrated].forEach((c) => c.clear());
  Object.assign(keyTiming, DEFAULT_TIMING); for (const fn of resetHooks) fn(); emit();
}
