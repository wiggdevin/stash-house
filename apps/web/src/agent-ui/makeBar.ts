"use client";
import { GEN_MEDIA_KINDS, PAID_RUN_OFF_MESSAGE, type GenEstimate, type GenEstimateRequest, type GenMediaKind, type GenModelOption, type GenOptions, type GenSetting } from "@stash/schema";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { estimate as fetchEstimate, previewEstimate } from "./client";
import { cachedGenOptions, type GenChoice } from "./genOptions";
import { errorWords, keyState, onKeyReset, recordVersion, startKey, subscribe as onKeys, watchKey, type KeyCard, type KeyState } from "./key-state";
import { capRefusal } from "./run-all";
import { runBody } from "./run-body";
import { HELD_MESSAGE } from "./useGeneration";

export const MAKE_COUNT_MAX = 4, WIRED_KINDS: readonly GenMediaKind[] = ["image"];
export interface KindState { kind: GenMediaKind; enabled: boolean; }
export const kindsOf = (options: GenOptions): KindState[] => GEN_MEDIA_KINDS.map((kind) => ({ kind, enabled: WIRED_KINDS.includes(kind) && options.models.some((m) => m.kind === kind) }));

type ChoiceField = "resolution" | "quality";
export function settingsOf(m: GenModelOption): (GenSetting & { id: ChoiceField })[] {
  if (m.settings) return m.settings.filter((s): s is GenSetting & { id: ChoiceField } => s.id === "resolution" || s.id === "quality");
  return [...(m.resolution ? [{ id: "resolution" as const, label: "Level", ...m.resolution, level: true }] : []), ...(m.quality ? [{ id: "quality" as const, label: m.quality.level ? "Level" : "Quality", ...m.quality }] : [])];
}
export const stopName = (v: string) => (/^\d+(\.\d+)?k$/i.test(v) ? v.toUpperCase() : v.charAt(0).toUpperCase() + v.slice(1));
export function chipText(m: GenModelOption | undefined, choice: GenChoice | null, aspect?: string | null): string {
  const parts = m && choice ? settingsOf(m).map((s) => stopName(choice[s.id] ?? s.default)) : [];
  if (aspect) parts.push(aspect);
  return parts.length ? parts.join(" · ") : "Default";
}
const range = (v: readonly string[]) => (v.length > 1 ? `${stopName(v[0]!)}–${stopName(v.at(-1)!)}` : stopName(v[0]!));
export function limitsText(m: GenModelOption): string {
  const parts = settingsOf(m).map((s) => `${s.label} ${range(s.values)}`);
  const sources = m.slots?.find((s) => s.id === "sources")?.max ?? m.limits?.sourcesMax ?? m.maxSources;
  parts.push(sources ? `up to ${sources} source ${sources === 1 ? "image" : "images"}` : "no source images");
  if (m.limits) parts.push(`prompt up to ${m.limits.promptMax.toLocaleString("en-US")} characters`);
  return parts.join(" · ");
}
export const credits = (n: number) => `${n} ${n === 1 ? "credit" : "credits"}`;

export const livePriceTiming = { delayMs: 400 };
export type LivePrice = { status: "none" } | { status: "loading" } | { status: "known"; estimate: GenEstimate } | { status: "error"; message: string };
type PreviewAnswer = { key: string; price: Extract<LivePrice, { status: "known" | "error" }> };
type Flight = { busy: boolean; next: { key: string; req: GenEstimateRequest } | null; last: PreviewAnswer | null; subs: Set<(a: PreviewAnswer) => void> };
const flights = new Map<string, Flight>();
onKeyReset(() => flights.clear());
const flightOf = (scope: string): Flight => flights.get(scope) ?? (flights.set(scope, { busy: false, next: null, last: null, subs: new Set() }), flights.get(scope)!);
function pump(f: Flight) {
  if (f.busy || !f.next) return;
  const p = f.next; f.next = null; f.busy = true;
  const deliver = (a: PreviewAnswer) => { f.last = a; for (const s of [...f.subs]) s(a); };
  previewEstimate(p.req).then((estimate) => deliver({ key: p.key, price: { status: "known", estimate } }), (e) => deliver({ key: p.key, price: { status: "error", message: errorWords(e) } })).finally(() => { f.busy = false; pump(f); });
}

export function useLivePrice(req: GenEstimateRequest | null, paused = false, scope = ""): LivePrice {
  const key = req ? JSON.stringify(req) : null, [got, setGot] = useState<PreviewAnswer | null>(null), reqRef = useRef(req);
  reqRef.current = req;
  useEffect(() => { const f = flightOf(scope); f.subs.add(setGot); setGot(f.last); return () => void f.subs.delete(setGot); }, [scope]);
  useEffect(() => {
    const f = flightOf(scope); f.next = null;
    if (paused || !key || !reqRef.current) return;
    const asked = reqRef.current, t = setTimeout(() => { f.next = { key, req: asked }; pump(f); }, livePriceTiming.delayMs);
    return () => clearTimeout(t);
  }, [key, paused, scope]);
  return !key ? { status: "none" } : got?.key === key ? got.price : { status: "loading" };
}

export type MakeBatch = { phase: "idle" } | { phase: "estimating"; req: GenEstimateRequest; count: number } | { phase: "confirm" | "starting"; req: GenEstimateRequest; cards: KeyCard[] } | { phase: "done"; message: string; error: boolean; held?: true };
export const batchTotal = (cards: readonly KeyCard[]) => cards.reduce((n, c) => n + c.estimate.credits, 0);
const quoteOf = (e: GenEstimate) => JSON.stringify([e.provider, e.model, e.resolution ?? null, e.quality ?? null, e.aspect ?? null, e.sourceCount ?? 0, e.credits]);
export const sameQuotes = (ests: readonly GenEstimate[]) => ests.every((e) => quoteOf(e) === quoteOf(ests[0]!));

function badQuotes(req: GenEstimateRequest, ests: readonly GenEstimate[]): string | null {
  const keys = ests.map((e) => e.approvalKey);
  if (keys.some((k) => !k)) return "The server sent no approval key; nothing started.";
  if (new Set(keys).size !== keys.length) return "The server sent the same approval key twice; nothing started.";
  return ests.some((e) => !runBody(req, e)) ? "A quote had no approved choice; nothing started." : null;
}

export function useMakeBatch() {
  const [batch, setBatch] = useState<MakeBatch>({ phase: "idle" }), [sent, setSent] = useState<KeyCard[]>([]);
  const ctl = useRef<AbortController | null>(null), startingRef = useRef(false), heldRef = useRef(false), batchRef = useRef(batch);
  batchRef.current = batch;
  useEffect(() => () => ctl.current?.abort(), []);

  const ask = useCallback(async (req: GenEstimateRequest, count: number) => {
    if (startingRef.current || heldRef.current) return;
    ctl.current?.abort();
    const c = (ctl.current = new AbortController());
    setBatch({ phase: "estimating", req, count });
    try {
      const ests = await Promise.all(Array.from({ length: count }, () => fetchEstimate(req, c.signal)));
      if (c.signal.aborted) return;
      const bad = badQuotes(req, ests);
      setBatch(bad ? { phase: "done", message: bad, error: true } : { phase: "confirm", req, cards: ests.map((estimate) => ({ key: estimate.approvalKey!, req, estimate })) });
    } catch (e) { if (!c.signal.aborted) setBatch({ phase: "done", message: errorWords(e), error: true }); }
  }, []);

  const run = useCallback(async () => {
    const b = batchRef.current;
    if (b.phase !== "confirm" || startingRef.current || heldRef.current) return;
    if (cachedGenOptions()?.paidRun === false) return setBatch({ phase: "done", message: PAID_RUN_OFF_MESSAGE, error: true });
    startingRef.current = true; ctl.current?.abort();
    const c = (ctl.current = new AbortController());
    setBatch({ phase: "starting", req: b.req, cards: b.cards });
    try {
      const refused = await capRefusal(b.cards, c.signal);
      if (c.signal.aborted) return;
      if (refused) return setBatch({ phase: "done", message: refused, error: true });
      let started = 0, unknown = 0, stopped: string | null = null;
      for (const card of b.cards) {
        const s = await startKey(card, { signal: c.signal });
        if (s.state === "job" || s.state === "unconfirmed" || s.state === "starting") setSent((l) => [...l, card]);
        if (c.signal.aborted) return;
        if (s.state === "job") started++;
        else if (s.state === "unconfirmed" || s.state === "starting") { unknown++; break; }
        else { stopped = (s.state === "unused" && s.note) || "It did not start."; break; }
      }
      const left = b.cards.length - started - unknown;
      if (unknown) { heldRef.current = true; return setBatch({ phase: "done", message: `${[`${started} started`, `${unknown} unknown`, ...(left ? [`${left} not sent`] : [])].join("; ")}. ${HELD_MESSAGE}`, error: true, held: true }); }
      setBatch(stopped ? { phase: "done", message: `${started} started; ${left} not started. ${stopped}`, error: true } : { phase: "done", message: `${started} started`, error: false });
    } finally { startingRef.current = false; }
  }, []);

  const reset = useCallback(() => { if (!startingRef.current && !heldRef.current) { ctl.current?.abort(); ctl.current = null; setBatch({ phase: "idle" }); } }, []);
  const clearHeld = useCallback(() => { if (heldRef.current) { heldRef.current = false; setBatch({ phase: "idle" }); } }, []);
  const dismiss = useCallback(() => { if (!startingRef.current && !heldRef.current) setSent([]); }, []);
  return { batch, sent, held: batch.phase === "done" && !!batch.held, ask, run, reset, clearHeld, dismiss };
}

export function useKeyStates(keys: readonly string[]): (KeyState | undefined)[] {
  useSyncExternalStore(onKeys, recordVersion, recordVersion);
  const offs = useRef(new Map<string, () => void>()), joined = keys.join("\n");
  useEffect(() => {
    const want = new Set(joined ? joined.split("\n") : []), held = offs.current;
    for (const [k, off] of held) if (!want.has(k)) (off(), held.delete(k));
    for (const k of want) if (!held.has(k)) held.set(k, watchKey(k));
  }, [joined]);
  useEffect(() => () => { for (const off of offs.current.values()) off(); offs.current.clear(); }, []);
  return keys.map((k) => keyState(k));
}
