"use client";
/**
 * The make bar's live-price previews, one coordinator per scope (the canvas) at module level (W2-1b fix batch 2, NW1;
 * owner: Agent-B). It outlives the bar: closing and opening the bar during a slow preview sends no second one beside
 * it. At most one preview is in flight per scope; one waiting ask, the newest input's. An input change drops the waiting
 * ask at once (`drop`), so an older input is never sent after a newer one was typed. Every answer goes to whoever
 * listens on the scope, with the request it priced; the bar shows it only beside that request.
 */
import type { GenEstimate, GenEstimateRequest } from "@stash/schema";
import { previewEstimate } from "./client";
import { errorWords } from "./key-state";

export type PreviewPrice = { status: "known"; estimate: GenEstimate } | { status: "error"; message: string };
export type PreviewAnswer = { key: string; price: PreviewPrice };

interface Flight {
  busy: boolean;
  next: { key: string; req: GenEstimateRequest } | null;
  last: PreviewAnswer | null;
  subs: Set<(a: PreviewAnswer) => void>;
}

const flights = new Map<string, Flight>();

function flightOf(scope: string): Flight {
  let f = flights.get(scope);
  if (!f) flights.set(scope, (f = { busy: false, next: null, last: null, subs: new Set() }));
  return f;
}

function deliver(f: Flight, a: PreviewAnswer) {
  f.last = a;
  for (const s of [...f.subs]) s(a);
}

function pump(f: Flight) {
  if (f.busy || !f.next) return;
  const p = f.next;
  f.next = null;
  f.busy = true;
  previewEstimate(p.req)
    .then(
      (estimate) => deliver(f, { key: p.key, price: { status: "known", estimate } }),
      (e) => deliver(f, { key: p.key, price: { status: "error", message: errorWords(e) } }),
    )
    .finally(() => {
      f.busy = false;
      pump(f);
    });
}

/** Ask the price of `req` (its JSON is `key`): sent now when nothing is in flight, else it waits as the only ask. */
export function askPreview(scope: string, key: string, req: GenEstimateRequest): void {
  const f = flightOf(scope);
  f.next = { key, req };
  pump(f);
}

/** The input changed (or the bar paused): a waiting ask is dropped at once; one in flight still answers. */
export function dropPreview(scope: string): void {
  flightOf(scope).next = null;
}

/** The scope's last answer, and every later one, until the returned function is called. */
export function listenPreview(scope: string, on: (a: PreviewAnswer) => void): { last: PreviewAnswer | null; off: () => void } {
  const f = flightOf(scope);
  f.subs.add(on);
  return { last: f.last, off: () => void f.subs.delete(on) };
}

/** Tests and a new page: forget every scope (an old answer still in flight reaches no one). */
export function __resetPreviews(): void {
  flights.clear();
}
