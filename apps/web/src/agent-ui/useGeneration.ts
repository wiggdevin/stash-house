"use client";
/**
 * One user-started generation (owner: Agent-B): estimate -> confirm -> POST /api/generate -> poll until final.
 * Used by the canvas prompt bar, canvas Remix and library Remix. `maxCredits` is always the credits of the estimate
 * the user saw. A 409 estimate_changed estimates again and asks again (never runs on its own); 402 cap_exceeded
 * shows the cap in words. A newer request cancels the older one (newest request wins).
 * G1: changing the model or level (`change`) makes the shown estimate stale at once (Run off), then asks again after a
 * short pause; an older answer is dropped. Run sends exactly the provider, model and level that estimate priced. A failed
 * re-price leaves no Run. Changes are ignored while a start is in flight.
 * Sol review BLOCK 2: the start lock belongs to the start that took it, and only that start releases it. While the
 * POST is pending nothing else runs: ask, change, start, reset and cancelPending are ignored (Cancel, Escape and
 * Dismiss cannot drop it). When the start's outcome is unclear (no answer, an unreadable answer, a server error with
 * no code, or no answer in time) the flow is `held`: no retry and no Run until the owner checks the canvas and clears
 * it (`clearHeld`). A 409 fetches the options table again (WARN 4) and asks again with the choice re-resolved; it never
 * runs on its own. Server idempotency for a start is slice 4b-2.
 * W1-B1 (B-05, narrowed): a re-price names the approval key it replaces (`replaces`). A 409 on Run, or a refused
 * re-price, reads that key's status once: a job already started from it is followed; a key that is retired or unknown
 * ends the flow `expired` (no Run, no re-price); only a changed price on an unused key asks again. `follow` shows a job
 * a card's key already started.
 * W1-B2: a frame job is followed through key-state.ts (one poll per job for the page), which also feeds the frame's busy mark.
 * Fix batch 1: a refused re-price records what the key did in the page's key record (key-state.ts) under the key it
 * read and the card's key, and goes back to idle: the card shows that job from the record. `reprice` is the changed-price
 * path a keyed card takes after its own start (the start itself is `startKey`, shared with Run all).
 */
import { isFinalGenStatus, PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentHttpError, estimate as fetchEstimate, generate, keyStatus, pollJob } from "./client";
import { cachedGenOptions, choiceFields, choiceOf, refreshGenOptions, resolveChoice } from "./genOptions";
import { errorWords as words, followJob, learn, unsure } from "./key-state";
import { runBody } from "./run-body";

export type GenFlow =
  | { phase: "idle" }
  | { phase: "estimating"; req: GenEstimateRequest }
  | { phase: "confirm"; req: GenEstimateRequest; estimate: GenEstimate; note: string | null }
  /** The choice changed: `estimate` is the last good one (shown greyed, no Run) until the new price arrives. */
  | { phase: "stale"; req: GenEstimateRequest; estimate: GenEstimate | null; note: string | null; error: string | null }
  | { phase: "starting"; req: GenEstimateRequest; estimate: GenEstimate }
  /** The start may or may not have reached the server: no Run until the owner checks and clears it. */
  | { phase: "held"; req: GenEstimateRequest; estimate: GenEstimate; message: string }
  | { phase: "running"; job: GenJob }
  | { phase: "done"; job: GenJob }
  /** `expired`: the key can never run again (retired or unknown); the card offers nothing. */
  | { phase: "error"; message: string; expired?: true };

const EXPIRED_MESSAGE = "This estimate expired. Get a new estimate.";

export const HELD_MESSAGE = "The run may have started. Check the canvas or library before you run it again.";

/** An outcome that does not say whether the server took the start (a definite refusal carries a code). */
function unclear(err: unknown): boolean {
  if (!(err instanceof AgentHttpError)) return true;
  if (err.status === 0 || (err.status >= 200 && err.status < 300) || err.status === 500) return true;
  return err.status > 500 && err.code === null;
}

const START_TIMEOUT_MS = 120_000;

export function useGeneration(opts: { pollMs?: number; repriceMs?: number; startTimeoutMs?: number } = {}) {
  const [flow, setFlow] = useState<GenFlow>({ phase: "idle" });
  const ctl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      ctl.current?.abort();
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const fresh = () => {
    ctl.current?.abort();
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const c = new AbortController();
    ctl.current = c;
    return c;
  };

  // The start that holds the lock (its own token), from the click until POST /api/generate answers. A second click
  // before React re-renders, a reset or a close starts or drops nothing.
  const starting = useRef<symbol | null>(null);
  const held = useRef(false);
  const locked = () => starting.current !== null || held.current;

  // Re-pricing a card (B-05). Each re-price names the key it replaces: the newest key this flow got back, else the card's
  // own. They run one at a time and are not aborted on the wire: an answer the screen drops has still retired its key.
  const lastKey = useRef<string | undefined>(undefined);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const price = (req: GenEstimateRequest, signal: AbortSignal, replaces?: string): Promise<GenEstimate> => {
    if (replaces === undefined && lastKey.current === undefined) return fetchEstimate(req, signal);
    const p = chain.current.then(async () => {
      const est = await fetchEstimate(req, undefined, replaces === undefined ? undefined : (lastKey.current ?? replaces));
      if (est.approvalKey) lastKey.current = est.approvalKey;
      return est;
    });
    chain.current = p.catch(() => undefined);
    return p;
  };

  /**
   * A refused re-price (409): one status read of the key it named, recorded for the page under that key and the card's.
   * The flow goes back to idle: the card shows the job, the expired key (retired or unknown) or, for a key that could not
 * be read, "not confirmed", from the record.
   */
  const refused = async (e: unknown, replaces: string | undefined, c: AbortController): Promise<boolean> => {
    if (replaces === undefined || !(e instanceof AgentHttpError) || e.status !== 409) return false;
    const asked = lastKey.current ?? replaces;
    const k = await keyStatus(asked, c.signal).catch(() => null);
    if (c.signal.aborted) return true;
    if (k?.status === "unused") return false;
    if (k) learn(asked, k, [replaces]);
    else unsure(asked, replaces);
    setFlow({ phase: "idle" });
    return true;
  };

  const ask = useCallback(async (req: GenEstimateRequest, note: string | null = null, replaces?: string) => {
    if (locked()) return;
    const c = fresh();
    setFlow({ phase: "estimating", req });
    try {
      const est = await price(req, c.signal, replaces);
      if (!c.signal.aborted) setFlow({ phase: "confirm", req, estimate: est, note });
    } catch (e) {
      if (!c.signal.aborted && !(await refused(e, replaces, c))) setFlow({ phase: "error", message: words(e) });
    }
  }, []);

  /**
   * The model or level changed: the shown price (`last`) is stale now; the new one is asked for after a pause. An older
   * answer never lands: each change aborts the previous request.
   */
  const change = useCallback(
    (req: GenEstimateRequest, last: GenEstimate | null, replaces?: string) => {
      if (locked()) return;
      const c = fresh();
      const prev = last;
      setFlow({ phase: "stale", req, estimate: prev, note: null, error: null });
      timer.current = setTimeout(async () => {
        try {
          const est = await price(req, c.signal, replaces);
          if (!c.signal.aborted) setFlow({ phase: "confirm", req, estimate: est, note: null });
        } catch (e) {
          if (!c.signal.aborted && !(await refused(e, replaces, c))) setFlow({ phase: "stale", req, estimate: prev, note: null, error: words(e) });
        }
      }, opts.repriceMs ?? 300);
    },
    [opts.repriceMs],
  );

  /** The price changed on an unused key: fetch the options table again, re-resolve the choice and ask again (WARN 4). */
  const reprice = useCallback(async (req: GenEstimateRequest, key: string | undefined, c?: AbortController) => {
    const table = await refreshGenOptions();
    if (c?.signal.aborted) return;
    const { model: _m, resolution: _r, quality: _q, ...rest } = req;
    const next = table ? { ...rest, ...choiceFields(resolveChoice(table, req.mode, choiceOf(req))) } : req;
    return ask(next, "The price changed since the estimate. Check it again.", key);
  }, [ask]);

  /** Shows `job` until it is final (running, then done). */
  const watch = async (job: GenJob, c: AbortController) => {
    if (isFinalGenStatus(job.status)) return setFlow({ phase: "done", job });
    setFlow({ phase: "running", job });
    try {
      const onUpdate = (j: GenJob) => !c.signal.aborted && setFlow({ phase: "running", job: j });
      // A frame job is followed once for the page (run-all.ts), so the frame's busy mark stays when the card unmounts.
      const final = job.frameId ? await followJob(job, { signal: c.signal, pollMs: opts.pollMs, onUpdate }) : await pollJob(job, { signal: c.signal, intervalMs: opts.pollMs, onUpdate });
      if (!c.signal.aborted) setFlow({ phase: "done", job: final });
    } catch (e) {
      if (!c.signal.aborted) setFlow({ phase: "error", message: words(e) });
    }
  };

  /** A card whose key already started a job shows that job (B-05); it never runs the key again. */
  const follow = useCallback((job: GenJob) => {
    if (locked()) return;
    void watch(job, fresh());
  }, [opts.pollMs]);

  /** Runs the estimate Devin approved; `maxCredits` is that estimate's credits. One start at a time. */
  const start = useCallback(async (req: GenEstimateRequest, estimate: GenEstimate) => {
    if (locked() || !estimate.allowed) return;
    // Paid Run is off in this build (the table says so): no POST leaves the page.
    if (cachedGenOptions()?.paidRun === false) return void setFlow({ phase: "error", message: PAID_RUN_OFF_MESSAGE });
    const body = runBody(req, estimate);
    // An estimate from before G1 has no approved tuple to send: price it again; the owner runs the new one.
    if (!body) return void ask(req, "Check the price again before you run it.");
    const token = Symbol("start");
    starting.current = token;
    const c = fresh();
    setFlow({ phase: "starting", req, estimate });
    const late = new AbortController();
    const timeout = setTimeout(() => late.abort(), opts.startTimeoutMs ?? START_TIMEOUT_MS);
    let job: GenJob;
    try {
      // The priced choice and the approved tuple, not the form's: the server refuses a run where any of it moved (409).
      job = await generate(body, AbortSignal.any([c.signal, late.signal]));
    } catch (e) {
      if (starting.current === token) starting.current = null;
      if (c.signal.aborted) return;
      if (e instanceof AgentHttpError && e.code === "estimate_changed") {
        const key = estimate.approvalKey;
        const status = key ? await keyStatus(key, c.signal).catch(() => null) : null;
        if (c.signal.aborted) return;
        if (status?.status === "job") return void follow(status.job);
        if (status?.status === "replaced" || status?.status === "unknown") return setFlow({ phase: "error", message: EXPIRED_MESSAGE, expired: true });
        return void reprice(req, key, c);
      }
      if (late.signal.aborted || unclear(e)) {
        held.current = true;
        return setFlow({ phase: "held", req, estimate, message: HELD_MESSAGE });
      }
      return setFlow({ phase: "error", message: words(e) });
    } finally {
      clearTimeout(timeout);
    }
    if (starting.current === token) starting.current = null;
    if (c.signal.aborted) return;
    await watch(job, c);
  }, [ask, reprice, opts.pollMs]);

  const run = useCallback(async () => {
    if (flow.phase !== "confirm") return;
    await start(flow.req, flow.estimate);
  }, [flow, start]);

  const flowRef = useRef(flow);
  flowRef.current = flow;
  /** A deliberate close of the form: drops an estimate not yet approved; never a submitted or running job. */
  const cancelPending = useCallback(() => {
    const p = flowRef.current.phase;
    if (locked() || (p !== "estimating" && p !== "confirm" && p !== "stale")) return;
    ctl.current?.abort();
    ctl.current = null;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setFlow({ phase: "idle" });
  }, []);

  /** Back to idle. Ignored while a start is pending or held: neither may be dropped by a close or a dismiss. */
  const reset = useCallback(() => {
    if (locked()) return;
    ctl.current?.abort();
    ctl.current = null;
    setFlow({ phase: "idle" });
  }, []);

  /** The owner checked the canvas after an unclear start: the flow may price and run again. */
  const clearHeld = useCallback(() => {
    if (!held.current) return;
    held.current = false;
    setFlow({ phase: "idle" });
  }, []);

  return { flow, ask, change, reprice, run, start, follow, reset, cancelPending, clearHeld };
}
