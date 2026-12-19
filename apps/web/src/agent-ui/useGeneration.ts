"use client";
/**
 * One user-started generation (owner: Agent-B): estimate -> confirm -> POST /api/generate -> poll until final.
 * Used by the canvas prompt bar, canvas Remix and library Remix. `maxCredits` is always the credits of the estimate
 * the user saw. A 409 estimate_changed estimates again and asks again (never runs on its own); 402 cap_exceeded
 * shows the cap in words. A newer request cancels the older one (newest request wins).
 * G1: changing the model or level (`change`) makes the shown estimate stale at once (Run off), then asks again after a
 * short pause; an older answer is dropped. Run sends exactly the provider, model and level that estimate priced. A failed
 * re-price leaves no Run. Changes are ignored while a start is in flight.
 * A submitted approval survives reload. The key status decides whether to follow its job or retry the same request.
 * A changed estimate asks for confirmation again only after the old key is known unused.
 * Fix batch 1: a refused re-price records what the key did in the page's key record (key-state.ts) under the key it
 * read and the card's key, and goes back to idle: the card shows that job from the record. `reprice` is the changed-price
 * path a keyed card takes after its own start (the start itself is `startKey`, shared with Run all).
 */
import { isFinalGenStatus, PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenEstimateRequest, type GenJob } from "@stash/schema";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AgentHttpError, estimate as fetchEstimate, generate, keyStatus } from "./client";
import { useAgentCapabilities } from "./capabilities";
import { cachedGenOptions, choiceFields, choiceOf, refreshGenOptions, resolveChoice } from "./genOptions";
import { claimKey, errorWords as words, followJob, keyState, keyTiming, learn, releaseKey, trackJob, unsure, useKeyState, watchKey } from "./key-state";
import { readSubmitted, submittedStorageKey, subscribeSubmitted, writeSubmitted } from "./submitted-generation";
import { runBody } from "./run-body";

export type GenFlow =
  | { phase: "idle" }
  | { phase: "estimating"; req: GenEstimateRequest }
  | { phase: "confirm"; req: GenEstimateRequest; estimate: GenEstimate; note: string | null }
  /** The choice changed: `estimate` is the last good one (shown greyed, no Run) until the new price arrives. */
  | { phase: "stale"; req: GenEstimateRequest; estimate: GenEstimate | null; note: string | null; error: string | null }
  | { phase: "starting"; req: GenEstimateRequest; estimate: GenEstimate }
  /** The start may have reached the server. Keep checking until its outcome is known. */
  | { phase: "held"; req: GenEstimateRequest; estimate: GenEstimate; message: string }
  | { phase: "retry"; message: string }
  | { phase: "running"; job: GenJob; unknown?: boolean }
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

export function useGeneration(opts: {
  scope?: string;
  pollMs?: number;
  repriceMs?: number;
  startTimeoutMs?: number;
  /** A submitted job this flow stopped showing (a new estimate or a reset dropped its record) reached its final state. */
  onDroppedJob?: (job: GenJob) => void;
} = {}) {
  const { authorityKey, openActorKey } = useAgentCapabilities();
  const storageKey = opts.scope ? submittedStorageKey(opts.scope, openActorKey ?? authorityKey) : undefined;
  const [local, setFlow] = useState<GenFlow>({ phase: "idle" });
  const submitted = useSyncExternalStore(subscribeSubmitted, () => storageKey ? readSubmitted(storageKey) : null, () => null);
  const record = useKeyState(submitted?.key, "read");
  const expired = record?.state === "expired";
  useEffect(() => {
    if (!storageKey || !submitted || !expired) return;
    const saved = readSubmitted(storageKey);
    if (saved && saved.key !== submitted.key) return;
    setFlow({ phase: "error", message: EXPIRED_MESSAGE, expired: true });
    if (saved) writeSubmitted(storageKey, null);
  }, [storageKey, submitted, expired]);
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
  const dropped = useRef(opts.onDroppedJob);
  dropped.current = opts.onDroppedJob;
  const forget = () => {
    const saved = storageKey ? readSubmitted(storageKey) : null;
    if (!storageKey || !saved) return;
    // A job still running keeps being followed for the page, so its end is not lost with the record. Its key stays
    // watched until then: an unwatched job stops being polled after a few failed reads.
    const s = keyState(saved.key);
    const job = s?.state === "job" || s?.state === "unconfirmed" ? s.job : undefined;
    if (job && !isFinalGenStatus(job.status)) {
      const off = watchKey(saved.key);
      void trackJob(job, opts.pollMs, saved.key).then((j) => dropped.current?.(j), () => undefined).finally(off);
    }
    writeSubmitted(storageKey, null);
  };
  const locked = (allowUnused = false) => {
    if (starting.current !== null || held.current) return true;
    const saved = storageKey ? readSubmitted(storageKey) : null;
    if (!saved) return false;
    const state = keyState(saved.key);
    if (allowUnused && state?.state === "unused") return false;
    return state?.state !== "job" && state?.state !== "expired" && !(state?.state === "unconfirmed" && state.job);
  };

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
    forget();
    const c = fresh();
    setFlow({ phase: "estimating", req });
    try {
      const est = await price(req, c.signal, replaces);
      if (!c.signal.aborted) setFlow({ phase: "confirm", req, estimate: est, note });
    } catch (e) {
      if (!c.signal.aborted && !(await refused(e, replaces, c))) setFlow({ phase: "error", message: words(e) });
    }
  }, [storageKey]);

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
    [opts.repriceMs, storageKey],
  );

  /** The price changed on an unused key: fetch the options table again, re-resolve the choice and ask again (WARN 4). */
  const reprice = useCallback(async (req: GenEstimateRequest, key: string | undefined, c?: AbortController) => {
    const table = await refreshGenOptions();
    if (c?.signal.aborted) return;
    const { model: _m, resolution: _r, quality: _q, ...rest } = req;
    // A level the request left out stays out: the server chose it and may raise it again (CONTRACT: a defaulted level is
    // not pinned by a re-price).
    const chosen = table ? resolveChoice(table, req.mode, choiceOf(req)) : null;
    const next = chosen ? { ...rest, ...choiceFields({ model: chosen.model, resolution: req.resolution ? chosen.resolution : null, quality: req.quality ? chosen.quality : null }) } : req;
    return ask(next, "The estimate changed. Check it again.", key);
  }, [ask]);

  /** Shows `job` until it is final (running, then done). */
  const watch = async (job: GenJob, c: AbortController) => {
    if (isFinalGenStatus(job.status)) return setFlow({ phase: "done", job });
    setFlow({ phase: "running", job });
    try {
      const onUpdate = (j: GenJob, unknown: boolean) => !c.signal.aborted && setFlow({ phase: "running", job: j, unknown });
      const final = await followJob(job, { signal: c.signal, pollMs: opts.pollMs, onUpdate });
      if (!c.signal.aborted) setFlow({ phase: "done", job: final });
    } catch (e) {
      if (!c.signal.aborted) setFlow({ phase: "error", message: words(e) });
    }
  };

  /** A card whose key already started a job shows that job (B-05); it never runs the key again. */
  const follow = useCallback((job: GenJob) => {
    if (locked()) return;
    void watch(job, fresh());
  }, [opts.pollMs, storageKey]);

  /** Runs the estimate the user approved; `maxCredits` is that estimate's credits. One start at a time. */
  const start = useCallback(async (req: GenEstimateRequest, estimate: GenEstimate, retry = false) => {
    const key = estimate.approvalKey;
    const saved = storageKey && key ? { storageKey, key } : null;
    if (!estimate.allowed || (retry
      ? !saved || starting.current !== null || readSubmitted(saved.storageKey)?.key !== key || keyState(saved.key)?.state !== "unused"
      : locked())) return;
    // Paid Run is off in this build (the table says so): no POST leaves the page.
    if (cachedGenOptions()?.paidRun === false) return void setFlow({ phase: "error", message: PAID_RUN_OFF_MESSAGE });
    const body = runBody(req, estimate);
    // An estimate from before G1 has no approved tuple to send: price it again; the owner runs the new one.
    if (!body || (!key && estimate.provider !== "mock")) return void ask(req, "Check the price again before you run it.");
    if (saved) {
      if (!claimKey(saved.key)) return;
      try {
        writeSubmitted(saved.storageKey, { key: saved.key, req, estimate });
      } catch {
        releaseKey(saved.key);
        return setFlow({ phase: "error", message: "This tab could not save the confirmation. Enable session storage and try again." });
      }
    }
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
      if (saved && (c.signal.aborted || late.signal.aborted || unclear(e))) {
        if (!c.signal.aborted) setFlow({ phase: "idle" });
        unsure(saved.key);
        return;
      }
      if (c.signal.aborted) return;
      if (e instanceof AgentHttpError && e.code === "estimate_changed") {
        const status = key ? await keyStatus(key, AbortSignal.any([c.signal, AbortSignal.timeout(keyTiming.readTimeoutMs)])).catch(() => null) : null;
        if (saved && !status) {
          if (!c.signal.aborted) setFlow({ phase: "idle" });
          unsure(saved.key);
          return;
        }
        if (c.signal.aborted) return;
        if (status?.status === "job") {
          if (saved) {
            setFlow({ phase: "idle" });
            void trackJob(status.job, opts.pollMs, saved.key).catch(() => undefined);
          } else follow(status.job);
          return;
        }
        if (status?.status === "replaced" || status?.status === "unknown") {
          if (saved) {
            learn(saved.key, status);
            forget();
          }
          return setFlow({ phase: "error", message: EXPIRED_MESSAGE, expired: true });
        }
        if (saved) {
          releaseKey(saved.key);
          forget();
        }
        return void reprice(req, key, c);
      }
      if (saved) {
        releaseKey(saved.key);
        if (!retry) forget();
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
    if (saved) {
      if (!c.signal.aborted) setFlow({ phase: "idle" });
      void trackJob(job, opts.pollMs, saved.key).catch(() => undefined);
      return;
    }
    if (c.signal.aborted) return;
    await watch(job, c);
  }, [ask, reprice, opts.pollMs, opts.startTimeoutMs, storageKey]);

  const accepted = record?.state === "job" || record?.state === "unconfirmed" ? record.job : undefined;
  let flow = local;
  if (submitted && local.phase !== "starting") {
    if (accepted) {
      flow = isFinalGenStatus(accepted.status) ? { phase: "done", job: accepted }
        : { phase: "running", job: accepted, unknown: record?.state === "unconfirmed" || (record?.state === "job" && record.pollUnknown) };
    } else if (record?.state === "unused") {
      flow = { phase: "retry", message: local.phase === "error" ? local.message : "The run did not start. Retry this confirmation." };
    } else if (record?.state === "expired") {
      flow = { phase: "error", message: EXPIRED_MESSAGE, expired: true };
    } else {
      flow = { phase: "held", req: submitted.req, estimate: submitted.estimate, message: "The run may have started. Checking its status…" };
    }
  }

  const retry = useCallback(async () => {
    if (submitted) await start(submitted.req, submitted.estimate, true);
  }, [submitted, start]);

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
  }, [storageKey]);

  /** Dismisses a known outcome, including an unused key after a refused start. */
  const reset = useCallback(() => {
    if (locked(true)) return;
    forget();
    ctl.current?.abort();
    ctl.current = null;
    setFlow({ phase: "idle" });
  }, [storageKey]);

  /** The owner checked the canvas after an unclear start: the flow may price and run again. */
  const clearHeld = useCallback(() => {
    if (!held.current) return;
    held.current = false;
    setFlow({ phase: "idle" });
  }, []);

  return { flow, ask, change, reprice, run, start, follow, reset, cancelPending, retry, clearHeld: submitted ? undefined : clearHeld };
}
