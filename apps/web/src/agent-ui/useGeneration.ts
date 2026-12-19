"use client";
import { GenEstimateRequestSchema, GenEstimateSchema, isFinalGenStatus, PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAgentCapabilities } from "./capabilities";
import { AgentHttpError, estimate as fetchEstimate, generate, keyStatus } from "./client";
import { cachedGenOptions, choiceFields, choiceOf, refreshGenOptions, resolveChoice } from "./genOptions";
import { claimKey, errorWords as words, followJob, keyState, keyTiming, learn, releaseKey, trackJob, unsure, useKeyState, watchKey, type KeyCard } from "./key-state";
import { runBody } from "./run-body";

const submittedKey = (scope: string, actorKey: string | null) => `stash.gen.submitted:${JSON.stringify([actorKey, scope])}`;
const savedMap = new Map<string, { raw: string; card: KeyCard }>(), subListeners = new Set<() => void>();
const subscribeSubmitted = (l: () => void) => (subListeners.add(l), () => void subListeners.delete(l));
function readSubmitted(storageKey: string): KeyCard | null {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const cached = savedMap.get(storageKey);
    if (cached?.raw === raw) return cached.card;
    const input = JSON.parse(raw), req = GenEstimateRequestSchema.parse(input.req), estimate = GenEstimateSchema.parse(input.estimate), key = estimate.approvalKey;
    if (!key || !/^a_[0-9a-f]{32}$/.test(key)) return null;
    const card = { key, req, estimate };
    savedMap.set(storageKey, { raw, card });
    return card;
  } catch { return null; }
}
function writeSubmitted(storageKey: string, card: KeyCard | null) {
  if (card) { const raw = JSON.stringify(card); sessionStorage.setItem(storageKey, raw); savedMap.set(storageKey, { raw, card }); }
  else { sessionStorage.removeItem(storageKey); savedMap.delete(storageKey); }
  for (const l of subListeners) l();
}

export type GenFlow =
  | { phase: "idle" } | { phase: "estimating"; req: GenEstimateRequest }
  | { phase: "confirm"; req: GenEstimateRequest; estimate: GenEstimate; note: string | null }
  | { phase: "stale"; req: GenEstimateRequest; estimate: GenEstimate | null; note: string | null; error: string | null }
  | { phase: "starting"; req: GenEstimateRequest; estimate: GenEstimate }
  | { phase: "held"; req: GenEstimateRequest; estimate: GenEstimate; message: string }
  | { phase: "retry"; message: string } | { phase: "running"; job: GenJob; unknown?: boolean }
  | { phase: "done"; job: GenJob } | { phase: "error"; message: string; expired?: true };

const EXPIRED_MESSAGE = "This estimate expired. Get a new estimate.";
export const HELD_MESSAGE = "The run may have started. Check the canvas or library before you run it again.";
const unclear = (e: unknown) => !(e instanceof AgentHttpError) || e.status === 0 || (e.status >= 200 && e.status < 300) || e.status === 500 || (e.status > 500 && e.code === null);

export function useGeneration(opts: { scope?: string; pollMs?: number; repriceMs?: number; startTimeoutMs?: number; onDroppedJob?: (job: GenJob) => void } = {}) {
  const { authorityKey, openActorKey } = useAgentCapabilities(), storageKey = opts.scope ? submittedKey(opts.scope, openActorKey ?? authorityKey) : undefined;
  const [local, setFlow] = useState<GenFlow>({ phase: "idle" });
  const submitted = useSyncExternalStore(subscribeSubmitted, () => (storageKey ? readSubmitted(storageKey) : null), () => null);
  const record = useKeyState(submitted?.key, "read"), expired = record?.state === "expired";
  useEffect(() => {
    if (!storageKey || !submitted || !expired) return;
    const saved = readSubmitted(storageKey);
    if (saved && saved.key !== submitted.key) return;
    setFlow({ phase: "error", message: EXPIRED_MESSAGE, expired: true });
    if (saved) writeSubmitted(storageKey, null);
  }, [storageKey, submitted, expired]);

  const ctl = useRef<AbortController | null>(null), timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearFlight = () => { ctl.current?.abort(); ctl.current = null; if (timer.current) clearTimeout(timer.current); timer.current = null; };
  useEffect(() => clearFlight, []);
  const fresh = () => { clearFlight(); return (ctl.current = new AbortController()); };
  const starting = useRef<symbol | null>(null), held = useRef(false), dropped = useRef(opts.onDroppedJob);
  dropped.current = opts.onDroppedJob;
  const forget = () => {
    const saved = storageKey ? readSubmitted(storageKey) : null;
    if (!storageKey || !saved) return;
    const s = keyState(saved.key), job = s?.state === "job" || s?.state === "unconfirmed" ? s.job : undefined;
    if (job && !isFinalGenStatus(job.status)) { const off = watchKey(saved.key); void trackJob(job, opts.pollMs, saved.key).then((j) => dropped.current?.(j), () => undefined).finally(off); }
    writeSubmitted(storageKey, null);
  };
  const locked = (allowUnused = false) => {
    if (starting.current !== null || held.current) return true;
    const saved = storageKey ? readSubmitted(storageKey) : null;
    if (!saved) return false;
    const st = keyState(saved.key);
    return !(allowUnused && st?.state === "unused") && st?.state !== "job" && st?.state !== "expired" && !(st?.state === "unconfirmed" && st.job);
  };

  const lastKey = useRef<string | undefined>(undefined), chain = useRef<Promise<unknown>>(Promise.resolve());
  const price = (req: GenEstimateRequest, signal: AbortSignal, replaces?: string): Promise<GenEstimate> => {
    if (replaces === undefined && lastKey.current === undefined) return fetchEstimate(req, signal);
    const p = chain.current.then(async () => { const est = await fetchEstimate(req, undefined, replaces === undefined ? undefined : (lastKey.current ?? replaces)); if (est.approvalKey) lastKey.current = est.approvalKey; return est; });
    chain.current = p.catch(() => undefined);
    return p;
  };
  const refused = async (e: unknown, replaces: string | undefined, c: AbortController): Promise<boolean> => {
    if (replaces === undefined || !(e instanceof AgentHttpError) || e.status !== 409) return false;
    const asked = lastKey.current ?? replaces, k = await keyStatus(asked, c.signal).catch(() => null);
    if (c.signal.aborted) return true;
    if (k?.status === "unused") return false;
    if (k) learn(asked, k, [replaces]); else unsure(asked, replaces);
    setFlow({ phase: "idle" });
    return true;
  };

  const ask = useCallback(async (req: GenEstimateRequest, note: string | null = null, replaces?: string) => {
    if (locked()) return;
    forget();
    const c = fresh();
    setFlow({ phase: "estimating", req });
    try { const est = await price(req, c.signal, replaces); if (!c.signal.aborted) setFlow({ phase: "confirm", req, estimate: est, note }); }
    catch (e) { if (!c.signal.aborted && !(await refused(e, replaces, c))) setFlow({ phase: "error", message: words(e) }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  const change = useCallback((req: GenEstimateRequest, last: GenEstimate | null, replaces?: string) => {
    if (locked()) return;
    const c = fresh();
    setFlow({ phase: "stale", req, estimate: last, note: null, error: null });
    timer.current = setTimeout(async () => {
      try { const est = await price(req, c.signal, replaces); if (!c.signal.aborted) setFlow({ phase: "confirm", req, estimate: est, note: null }); }
      catch (e) { if (!c.signal.aborted && !(await refused(e, replaces, c))) setFlow({ phase: "stale", req, estimate: last, note: null, error: words(e) }); }
    }, opts.repriceMs ?? 300);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts.repriceMs, storageKey]);

  const reprice = useCallback(async (req: GenEstimateRequest, key: string | undefined, c?: AbortController) => {
    const table = await refreshGenOptions();
    if (c?.signal.aborted) return;
    const { model: _m, resolution: _r, quality: _q, ...rest } = req, chosen = table ? resolveChoice(table, req.mode, choiceOf(req)) : null;
    return ask(chosen ? { ...rest, ...choiceFields({ model: chosen.model, resolution: req.resolution ? chosen.resolution : null, quality: req.quality ? chosen.quality : null }) } : req, "The estimate changed. Check it again.", key);
  }, [ask]);

  const watch = async (job: GenJob, c: AbortController) => {
    if (isFinalGenStatus(job.status)) return setFlow({ phase: "done", job });
    setFlow({ phase: "running", job });
    try { const final = await followJob(job, { signal: c.signal, pollMs: opts.pollMs, onUpdate: (j, unknown) => !c.signal.aborted && setFlow({ phase: "running", job: j, unknown }) }); if (!c.signal.aborted) setFlow({ phase: "done", job: final }); }
    catch (e) { if (!c.signal.aborted) setFlow({ phase: "error", message: words(e) }); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const follow = useCallback((job: GenJob) => { if (!locked()) void watch(job, fresh()); }, [opts.pollMs, storageKey]);

  const start = useCallback(async (req: GenEstimateRequest, estimate: GenEstimate, retry = false) => {
    const key = estimate.approvalKey, saved = storageKey && key ? { storageKey, key } : null;
    if (!estimate.allowed || (retry ? !saved || starting.current !== null || readSubmitted(saved.storageKey)?.key !== key || keyState(saved.key)?.state !== "unused" : locked())) return;
    if (cachedGenOptions()?.paidRun === false) return void setFlow({ phase: "error", message: PAID_RUN_OFF_MESSAGE });
    const body = runBody(req, estimate);
    if (!body || (!key && estimate.provider !== "mock")) return void ask(req, "Check the price again before you run it.");
    if (saved) {
      if (!claimKey(saved.key)) return;
      try { writeSubmitted(saved.storageKey, { key: saved.key, req, estimate }); } catch { releaseKey(saved.key); return setFlow({ phase: "error", message: "This tab could not save the confirmation. Enable session storage and try again." }); }
    }
    const token = Symbol("start"), c = fresh(), late = new AbortController(), timeout = setTimeout(() => late.abort(), opts.startTimeoutMs ?? 120_000);
    starting.current = token; setFlow({ phase: "starting", req, estimate });
    let job: GenJob;
    try { job = await generate(body, AbortSignal.any([c.signal, late.signal])); }
    catch (e) {
      if (starting.current === token) starting.current = null;
      if (saved && (c.signal.aborted || late.signal.aborted || unclear(e))) { if (!c.signal.aborted) setFlow({ phase: "idle" }); unsure(saved.key); return; }
      if (c.signal.aborted) return;
      if (e instanceof AgentHttpError && e.code === "estimate_changed") {
        const status = key ? await keyStatus(key, AbortSignal.any([c.signal, AbortSignal.timeout(keyTiming.readTimeoutMs)])).catch(() => null) : null;
        if (saved && !status) { if (!c.signal.aborted) setFlow({ phase: "idle" }); unsure(saved.key); return; }
        if (c.signal.aborted) return;
        if (status?.status === "job") { if (saved) { setFlow({ phase: "idle" }); void trackJob(status.job, opts.pollMs, saved.key).catch(() => undefined); } else follow(status.job); return; }
        if (status?.status === "replaced" || status?.status === "unknown") { if (saved) { learn(saved.key, status); forget(); } return setFlow({ phase: "error", message: EXPIRED_MESSAGE, expired: true }); }
        if (saved) { releaseKey(saved.key); forget(); }
        return void reprice(req, key, c);
      }
      if (saved) { releaseKey(saved.key); if (!retry) forget(); }
      if (late.signal.aborted || unclear(e)) { held.current = true; return setFlow({ phase: "held", req, estimate, message: HELD_MESSAGE }); }
      return setFlow({ phase: "error", message: words(e) });
    } finally { clearTimeout(timeout); }
    if (starting.current === token) starting.current = null;
    if (saved) { if (!c.signal.aborted) setFlow({ phase: "idle" }); void trackJob(job, opts.pollMs, saved.key).catch(() => undefined); return; }
    if (!c.signal.aborted) await watch(job, c);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ask, reprice, opts.pollMs, opts.startTimeoutMs, storageKey]);

  const accepted = record?.state === "job" || record?.state === "unconfirmed" ? record.job : undefined;
  const flow: GenFlow = submitted && local.phase !== "starting"
    ? (accepted ? (isFinalGenStatus(accepted.status) ? { phase: "done", job: accepted } : { phase: "running", job: accepted, unknown: record?.state === "unconfirmed" || (record?.state === "job" && record.pollUnknown) })
      : record?.state === "unused" ? { phase: "retry", message: local.phase === "error" ? local.message : "The run did not start. Retry this confirmation." }
      : record?.state === "expired" ? { phase: "error", message: EXPIRED_MESSAGE, expired: true }
      : { phase: "held", req: submitted.req, estimate: submitted.estimate, message: "The run may have started. Checking its status…" })
    : local;
  const flowRef = useRef(flow); flowRef.current = flow;
  const retry = useCallback(async () => { if (submitted) await start(submitted.req, submitted.estimate, true); }, [submitted, start]);
  const run = useCallback(async () => { if (flow.phase === "confirm") await start(flow.req, flow.estimate); }, [flow, start]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const cancelPending = useCallback(() => { const p = flowRef.current.phase; if (!locked() && (p === "estimating" || p === "confirm" || p === "stale")) { clearFlight(); setFlow({ phase: "idle" }); } }, [storageKey]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const reset = useCallback(() => { if (!locked(true)) { forget(); clearFlight(); setFlow({ phase: "idle" }); } }, [storageKey]);
  const clearHeld = useCallback(() => { if (held.current) { held.current = false; setFlow({ phase: "idle" }); } }, []);
  return { flow, ask, change, reprice, run, start, follow, reset, cancelPending, retry, clearHeld: submitted ? undefined : clearHeld };
}
