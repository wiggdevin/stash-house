"use client";
/**
 * One user-started generation (owner: Agent-B): estimate -> confirm -> POST /api/generate -> poll until final.
 * Used by the canvas prompt bar, canvas Remix and library Remix. `maxCredits` is always the credits of the estimate
 * the user saw. A 409 estimate_changed estimates again and asks again (never runs on its own); 402 cap_exceeded
 * shows the cap in words. A newer request cancels the older one (newest request wins).
 */
import type { GenEstimate, GenEstimateRequest, GenJob } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentHttpError, estimate as fetchEstimate, generate, pollJob } from "./client";
import { GEN_ERROR_WORDS } from "./thread";

export type GenFlow =
  | { phase: "idle" }
  | { phase: "estimating"; req: GenEstimateRequest }
  | { phase: "confirm"; req: GenEstimateRequest; estimate: GenEstimate; note: string | null }
  | { phase: "starting"; req: GenEstimateRequest; estimate: GenEstimate }
  | { phase: "running"; job: GenJob }
  | { phase: "done"; job: GenJob }
  | { phase: "error"; message: string };

function words(err: unknown): string {
  if (err instanceof AgentHttpError) {
    if (err.code && err.code in GEN_ERROR_WORDS) return GEN_ERROR_WORDS[err.code as keyof typeof GEN_ERROR_WORDS] + ".";
    if (err.status === 501) return "Generation is not available yet.";
    return err.message;
  }
  return "The local server did not answer.";
}

export function useGeneration(opts: { pollMs?: number } = {}) {
  const [flow, setFlow] = useState<GenFlow>({ phase: "idle" });
  const ctl = useRef<AbortController | null>(null);
  useEffect(() => () => ctl.current?.abort(), []);

  const fresh = () => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    return c;
  };

  const ask = useCallback(async (req: GenEstimateRequest, note: string | null = null) => {
    const c = fresh();
    setFlow({ phase: "estimating", req });
    try {
      const est = await fetchEstimate(req, c.signal);
      if (!c.signal.aborted) setFlow({ phase: "confirm", req, estimate: est, note });
    } catch (e) {
      if (!c.signal.aborted) setFlow({ phase: "error", message: words(e) });
    }
  }, []);

  // Held from the click until POST /api/generate answers: a second click before React re-renders starts nothing.
  const starting = useRef(false);

  /** Runs the estimate Devin approved; `maxCredits` is that estimate's credits. One start at a time. */
  const start = useCallback(async (req: GenEstimateRequest, estimate: GenEstimate) => {
    if (starting.current || !estimate.allowed) return;
    starting.current = true;
    const c = fresh();
    setFlow({ phase: "starting", req, estimate });
    let job: GenJob;
    try {
      job = await generate({ ...req, maxCredits: estimate.credits }, c.signal);
    } catch (e) {
      if (c.signal.aborted) return;
      if (e instanceof AgentHttpError && e.code === "estimate_changed") return void ask(req, "The price changed since the estimate. Check it again.");
      return setFlow({ phase: "error", message: words(e) });
    } finally {
      starting.current = false;
    }
    if (c.signal.aborted) return;
    setFlow({ phase: "running", job });
    try {
      const final = await pollJob(job, { signal: c.signal, intervalMs: opts.pollMs, onUpdate: (j) => !c.signal.aborted && setFlow({ phase: "running", job: j }) });
      if (!c.signal.aborted) setFlow({ phase: "done", job: final });
    } catch (e) {
      if (!c.signal.aborted) setFlow({ phase: "error", message: words(e) });
    }
  }, [ask, opts.pollMs]);

  const run = useCallback(async () => {
    if (flow.phase !== "confirm") return;
    await start(flow.req, flow.estimate);
  }, [flow, start]);

  const reset = useCallback(() => {
    ctl.current?.abort();
    ctl.current = null;
    starting.current = false;
    setFlow({ phase: "idle" });
  }, []);

  return { flow, ask, run, start, reset };
}
