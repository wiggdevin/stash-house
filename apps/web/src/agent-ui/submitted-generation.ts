"use client";

import { GenEstimateRequestSchema, GenEstimateSchema } from "@stash/schema";
import type { KeyCard } from "./key-state";

// A tab can recover its own last submission after a reload, even if its form is no longer mounted.
export const submittedStorageKey = (scope: string, actorKey: string | null) => `stash.gen.submitted:${JSON.stringify([actorKey, scope])}`;
const saved = new Map<string, { raw: string; card: KeyCard }>();
const listeners = new Set<() => void>();

export const subscribeSubmitted = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function readSubmitted(storageKey: string): KeyCard | null {
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const cached = saved.get(storageKey);
    if (cached?.raw === raw) return cached.card;
    const input = JSON.parse(raw);
    const req = GenEstimateRequestSchema.parse(input.req);
    const estimate = GenEstimateSchema.parse(input.estimate);
    const key = estimate.approvalKey;
    if (!key || !/^a_[0-9a-f]{32}$/.test(key)) return null;
    const card = { key, req, estimate };
    saved.set(storageKey, { raw, card });
    return card;
  } catch {
    return null;
  }
}

/** The receipt must reach storage before the POST can leave this page. */
export function writeSubmitted(storageKey: string, card: KeyCard | null): void {
  if (card) {
    const raw = JSON.stringify(card);
    sessionStorage.setItem(storageKey, raw);
    saved.set(storageKey, { raw, card });
  } else {
    sessionStorage.removeItem(storageKey);
    saved.delete(storageKey);
  }
  for (const notify of listeners) notify();
}
