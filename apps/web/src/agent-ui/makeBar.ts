"use client";
/**
 * The make bar (W2-1b, owner: Agent-B): everything it shows comes from the catalog the server publishes
 * (GET /api/generate/options: each model's kind, settings, slots and limits). There is no model table or price here.
 * - Settings: only the ones the picked model declares, and only those that are request fields (resolution, quality).
 * - Kinds: a media kind is on only when the catalog has rows of it and the bar has a path for it (images only today).
 * - Live price: a preview estimate (no approval key minted) per settled change (debounced). At most one is in flight
 *   per scope, across closing and opening the bar; only the newest input's ask waits (previewFlight.ts). A price shows only beside the request it priced. The
 *   total is count × the server's per-job credits.
 * - Count > 1: N estimates (N approval keys; the server runs one job per key), one cost confirm with the total (each
 *   line when the quotes differ), then N starts through the per-job path (`startKey`), one after another. A refusal
 *   stops the rest and is shown in words. A start whose outcome is unknown stops the rest and holds the bar (the same
 *   hold as a count-1 start: no paid ask until the owner says they checked). Every key a batch sent is kept and
 *   watched until dismissed, so each job's failure or above-quote charge shows (fix batch 1, B1 and B2).
 */
import { GEN_MEDIA_KINDS, PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenEstimateRequest, type GenMediaKind, type GenModelOption, type GenOptions, type GenSetting } from "@stash/schema";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { estimate as fetchEstimate } from "./client";
import { cachedGenOptions, type GenChoice } from "./genOptions";
import { errorWords, startKey, subscribe as onKeys, recordVersion, keyState, watchKey, type KeyCard, type KeyState } from "./key-state";
import { runBody } from "./run-body";
import { HELD_MESSAGE } from "./useGeneration";
import { capRefusal } from "./run-all";
import { askPreview, dropPreview, listenPreview, type PreviewAnswer } from "./previewFlight";

export const MAKE_COUNT_MAX = 4;

/** Media kinds the bar can make. Video has no path yet: it stays off even if the catalog lists video rows. */
export const WIRED_KINDS: readonly GenMediaKind[] = ["image"];

export interface KindState {
  kind: GenMediaKind;
  enabled: boolean;
}

/** One entry per media kind the schema knows; on only with catalog rows of that kind and a path in the bar. */
export function kindsOf(options: GenOptions): KindState[] {
  return GEN_MEDIA_KINDS.map((kind) => ({ kind, enabled: WIRED_KINDS.includes(kind) && options.models.some((m) => m.kind === kind) }));
}

type ChoiceField = "resolution" | "quality";
const isField = (id: string): id is ChoiceField => id === "resolution" || id === "quality";

/** The settings a model declares that a request can carry (an older server without `settings`: its resolution and quality). */
export function settingsOf(m: GenModelOption): (GenSetting & { id: ChoiceField })[] {
  if (m.settings) return m.settings.filter((s): s is GenSetting & { id: ChoiceField } => isField(s.id));
  const out: (GenSetting & { id: ChoiceField })[] = [];
  if (m.resolution) out.push({ id: "resolution", label: "Level", ...m.resolution, level: true });
  if (m.quality) out.push({ id: "quality", label: m.quality.level ? "Level" : "Quality", ...m.quality });
  return out;
}

export const stopName = (v: string) => (/^\d+(\.\d+)?k$/i.test(v) ? v.toUpperCase() : v.charAt(0).toUpperCase() + v.slice(1));

/** "2K · High · 16:9": the current value of each declared setting, then the aspect of the last price. */
export function chipText(m: GenModelOption | undefined, choice: GenChoice | null, aspect?: string | null): string {
  const parts = m && choice ? settingsOf(m).map((s) => stopName(choice[s.id] ?? s.default)) : [];
  if (aspect) parts.push(aspect);
  return parts.length ? parts.join(" · ") : "Default";
}

const range = (values: readonly string[]) => (values.length > 1 ? `${stopName(values[0]!)}–${stopName(values.at(-1)!)}` : stopName(values[0]!));

/** The model's limits in words, from its catalog entry: settings, source images, prompt length. */
export function limitsText(m: GenModelOption): string {
  const parts = settingsOf(m).map((s) => `${s.label} ${range(s.values)}`);
  const sources = m.slots?.find((s) => s.id === "sources")?.max ?? m.limits?.sourcesMax ?? m.maxSources;
  parts.push(sources ? `up to ${sources} source ${sources === 1 ? "image" : "images"}` : "no source images");
  if (m.limits) parts.push(`prompt up to ${m.limits.promptMax.toLocaleString("en-US")} characters`);
  return parts.join(" · ");
}

export const credits = (n: number) => `${n} ${n === 1 ? "credit" : "credits"}`;

// ---- live price

/** Test hooks change this; the page uses the default. */
export const livePriceTiming = { delayMs: 400 };

export type LivePrice =
  | { status: "none" }
  | { status: "loading" }
  | { status: "known"; estimate: GenEstimate }
  | { status: "error"; message: string };

/**
 * The price of `req` (null: nothing to price), asked `livePriceTiming.delayMs` after it last changed, as a preview (no
 * approval key) through the scope's one coordinator (previewFlight.ts): one in flight per scope, across closing and
 * opening the bar; an input change drops the older waiting ask at once (NW1). An answer shows only while its request
 * is the one on screen; otherwise "loading" (N1). While `paused` (a cost confirm or a start is open) it asks nothing.
 */
export function useLivePrice(req: GenEstimateRequest | null, paused = false, scope = ""): LivePrice {
  const key = req ? JSON.stringify(req) : null;
  const [got, setGot] = useState<PreviewAnswer | null>(null);
  const reqRef = useRef(req);
  reqRef.current = req;
  useEffect(() => {
    const l = listenPreview(scope, setGot);
    setGot(l.last);
    return l.off;
  }, [scope]);
  useEffect(() => {
    dropPreview(scope);
    if (paused || !key || !reqRef.current) return;
    const asked = reqRef.current;
    const t = setTimeout(() => askPreview(scope, key, asked), livePriceTiming.delayMs);
    return () => clearTimeout(t);
  }, [key, paused, scope]);
  if (!key) return { status: "none" };
  return got?.key === key ? got.price : { status: "loading" };
}

// ---- count > 1: one confirm, N jobs

export type MakeBatch =
  | { phase: "idle" }
  | { phase: "estimating"; req: GenEstimateRequest; count: number }
  | { phase: "confirm"; req: GenEstimateRequest; cards: KeyCard[] }
  | { phase: "starting"; req: GenEstimateRequest; cards: KeyCard[] }
  /** The outcome in words: `error` for a refusal or failure, else a status ("3 started"). `held`: an outcome is unknown. */
  | { phase: "done"; message: string; error: boolean; held?: true };

export const batchTotal = (cards: readonly KeyCard[]) => cards.reduce((n, c) => n + c.estimate.credits, 0);

const quoteOf = (e: GenEstimate) => JSON.stringify([e.provider, e.model, e.resolution ?? null, e.quality ?? null, e.aspect ?? null, e.sourceCount ?? 0, e.credits]);
/** True when every quote has the same choice and the same credits: only then is "N × P = total" true (W3). */
export const sameQuotes = (ests: readonly GenEstimate[]) => ests.every((e) => quoteOf(e) === quoteOf(ests[0]!));

/** Why N quotes cannot go to one confirm (W3): a missing or repeated key, or a quote with no approved tuple. */
function badQuotes(req: GenEstimateRequest, ests: readonly GenEstimate[]): string | null {
  const keys = ests.map((e) => e.approvalKey);
  if (keys.some((k) => !k)) return "The server sent no approval key; nothing started.";
  if (new Set(keys).size !== keys.length) return "The server sent the same approval key twice; nothing started.";
  if (ests.some((e) => !runBody(req, e))) return "A quote had no approved choice; nothing started.";
  return null;
}

export function useMakeBatch() {
  const [batch, setBatch] = useState<MakeBatch>({ phase: "idle" });
  /** Every card a batch sent (a job or an unknown outcome), kept until dismissed: their charges and failures show. */
  const [sent, setSent] = useState<KeyCard[]>([]);
  const ctl = useRef<AbortController | null>(null);
  const startingRef = useRef(false);
  const heldRef = useRef(false);
  useEffect(() => () => ctl.current?.abort(), []);

  /** N estimates of the same request, each with its own approval key. Any failure shows its words and offers no Run. */
  const ask = useCallback(async (req: GenEstimateRequest, count: number) => {
    if (startingRef.current || heldRef.current) return;
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    setBatch({ phase: "estimating", req, count });
    try {
      const ests = await Promise.all(Array.from({ length: count }, () => fetchEstimate(req, c.signal)));
      if (c.signal.aborted) return;
      const bad = badQuotes(req, ests);
      if (bad) return setBatch({ phase: "done", message: bad, error: true });
      setBatch({ phase: "confirm", req, cards: ests.map((estimate) => ({ key: estimate.approvalKey!, req, estimate })) });
    } catch (e) {
      if (!c.signal.aborted) setBatch({ phase: "done", message: errorWords(e), error: true });
    }
  }, []);

  /**
   * Run: the total against what is left today (read now), then each card through its own start, one at a time. A job
   * counts as started. An unknown outcome (the answer and the key read were both lost) stops the rest and holds.
   */
  const run = useCallback(async () => {
    const b = batchRef.current;
    if (b.phase !== "confirm" || startingRef.current || heldRef.current) return;
    if (cachedGenOptions()?.paidRun === false) return setBatch({ phase: "done", message: PAID_RUN_OFF_MESSAGE, error: true });
    startingRef.current = true;
    const c = new AbortController();
    ctl.current?.abort();
    ctl.current = c;
    setBatch({ phase: "starting", req: b.req, cards: b.cards });
    try {
      const refused = await capRefusal(b.cards, c.signal);
      if (c.signal.aborted) return;
      if (refused) return setBatch({ phase: "done", message: refused, error: true });
      let started = 0;
      let unknown = 0;
      let stopped: string | null = null;
      for (const card of b.cards) {
        const s = await startKey(card, { signal: c.signal });
        if (s.state === "job" || s.state === "unconfirmed" || s.state === "starting") setSent((l) => [...l, card]);
        if (c.signal.aborted) return;
        if (s.state === "job") started++;
        else if (s.state === "unconfirmed" || s.state === "starting") {
          unknown++;
          break;
        } else {
          stopped = (s.state === "unused" && s.note) || "It did not start.";
          break;
        }
      }
      const left = b.cards.length - started - unknown;
      if (unknown) {
        heldRef.current = true;
        const parts = [`${started} started`, `${unknown} unknown`, ...(left ? [`${left} not sent`] : [])];
        return setBatch({ phase: "done", message: `${parts.join("; ")}. ${HELD_MESSAGE}`, error: true, held: true });
      }
      setBatch(
        stopped
          ? { phase: "done", message: `${started} started; ${left} not started. ${stopped}`, error: true }
          : { phase: "done", message: `${started} started`, error: false },
      );
    } finally {
      startingRef.current = false;
    }
  }, []);

  /** Close, a new count or choice: drops an estimate not yet run and an old outcome line. Never a start or a hold. */
  const reset = useCallback(() => {
    if (startingRef.current || heldRef.current) return;
    ctl.current?.abort();
    ctl.current = null;
    setBatch({ phase: "idle" });
  }, []);

  /** The owner checked the canvas after an unknown outcome: the bar may price and run again. The sent keys stay. */
  const clearHeld = useCallback(() => {
    if (!heldRef.current) return;
    heldRef.current = false;
    setBatch({ phase: "idle" });
  }, []);

  /** Dismiss the batch status: forget the sent keys (not while a start or a hold is open). */
  const dismiss = useCallback(() => {
    if (startingRef.current || heldRef.current) return;
    setSent([]);
  }, []);

  const batchRef = useRef(batch);
  batchRef.current = batch;
  const held = batch.phase === "done" && !!batch.held;
  return { batch, sent, held, ask, run, reset, clearHeld, dismiss };
}

/**
 * What the page knows of each key. Each key has its own watcher for as long as it is in `keys` (NB2): a key added
 * later never tears down an earlier one, so an unconfirmed key keeps being read again until it answers, and the job
 * it learns (with any charge above its quote) still shows.
 */
export function useKeyStates(keys: readonly string[]): (KeyState | undefined)[] {
  useSyncExternalStore(onKeys, recordVersion, recordVersion);
  const offs = useRef(new Map<string, () => void>());
  const joined = keys.join("\n");
  useEffect(() => {
    const want = new Set(joined ? joined.split("\n") : []);
    const held = offs.current;
    for (const [k, off] of held) if (!want.has(k)) (off(), held.delete(k));
    for (const k of want) if (!held.has(k)) held.set(k, watchKey(k));
  }, [joined]);
  useEffect(() => {
    const held = offs.current;
    return () => {
      for (const off of held.values()) off();
      held.clear();
    };
  }, []);
  return keys.map((k) => keyState(k));
}
