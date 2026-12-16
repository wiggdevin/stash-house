"use client";
/**
 * The image model and level the owner picks (G1). One fetch of GET /api/generate/options per page (module cache), one
 * remembered choice in localStorage, always checked again against the table before it is used: a choice the provider
 * no longer offers falls back to the mode's default model and the model's default level.
 */
import type { GenEstimate, GenEstimateRequest, GenMode, GenModelOption, GenOptions } from "@stash/schema";
import { useEffect, useSyncExternalStore } from "react";
import { generationOptions } from "./client";

export interface GenChoice {
  model: string;
  resolution: string | null;
  quality: string | null;
}

let cached: GenOptions | null = null;
let pending: Promise<GenOptions> | null = null;
// Every mounted useGenOptions hears a new table (WARN 4: a refetch after a provider change reaches them all).
const tableListeners = new Set<() => void>();
const subscribeTable = (l: () => void) => {
  tableListeners.add(l);
  return () => void tableListeners.delete(l);
};
const setCached = (o: GenOptions | null) => {
  cached = o;
  tableListeners.forEach((l) => l());
};

/** A refetch that gets no answer gives up after this long (WARN 4): the caller then treats it as a failed load. */
export const GEN_OPTIONS_TIMEOUT_MS = 10_000;

function load(signal?: AbortSignal): Promise<GenOptions> {
  pending ??= generationOptions(signal).then(
    (o) => (setCached(o), o),
    (e) => {
      pending = null;
      throw e;
    },
  );
  return pending;
}

/** The table once loaded (callers that build a request outside React, at click time). */
export const cachedGenOptions = (): GenOptions | null => cached;

/**
 * The options table, or null until it loads (or when it cannot load: the request then uses the server defaults).
 * Fetched only once something that shows the controls mounts (`enabled`), never on page load.
 */
export function useGenOptions(enabled = true): GenOptions | null {
  const options = useSyncExternalStore(subscribeTable, cachedGenOptions, () => null);
  useEffect(() => {
    if (cached || !enabled) return;
    load().catch(() => undefined);
  }, [enabled]);
  return options;
}

/**
 * Fetch the table again (a 409 said the provider or its table changed). The old table stays on screen until the new
 * one arrives; every mounted consumer and cachedGenOptions() then see the new one. null when it cannot load.
 */
export async function refreshGenOptions(): Promise<GenOptions | null> {
  pending = null;
  // A timer, not AbortSignal.timeout: the same bound under test fake timers.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), GEN_OPTIONS_TIMEOUT_MS);
  try {
    return await load(ctl.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Tests only. */
export function resetGenOptionsCache(): void {
  pending = null;
  setCached(null);
}

export const findModel = (options: GenOptions, id: string | null | undefined): GenModelOption | undefined =>
  id ? options.models.find((m) => m.id === id || (m.aliases ?? []).includes(id)) : undefined;

/** A full, valid choice for this mode: the asked values where the table offers them, else the defaults. */
export function resolveChoice(options: GenOptions, mode: GenMode, asked: Partial<GenChoice> | null | undefined): GenChoice {
  const found = findModel(options, asked?.model);
  const model = found && found.modes.includes(mode) ? found : findModel(options, options.defaults[mode]) ?? options.models.find((m) => m.modes.includes(mode))!;
  const pick = (p: GenModelOption["resolution"], v: string | null | undefined) => (p ? (v && p.values.includes(v) ? v : p.default) : null);
  const same = model === found;
  return { model: model.id, resolution: pick(model.resolution, same ? asked?.resolution : null), quality: pick(model.quality, same ? asked?.quality : null) };
}

/** The request fields for a choice (null levels are left out, so the server uses the model's own). */
export const choiceFields = (c: GenChoice) => ({ model: c.model, ...(c.resolution ? { resolution: c.resolution } : {}), ...(c.quality ? { quality: c.quality } : {}) });

/** The choice an estimate priced, or the request's when the estimate predates G1. */
export const choiceOf = (req: GenEstimateRequest, est?: GenEstimate | null): Partial<GenChoice> => ({
  model: est?.model ?? req.model,
  resolution: est?.resolution !== undefined ? est.resolution : (req.resolution ?? null),
  quality: est?.quality !== undefined ? est.quality : (req.quality ?? null),
});

// The remembered choice: one localStorage key, shared by every form on the page.
const KEY = "stash.gen.choice";
const listeners = new Set<() => void>();
let memo: { raw: string | null; value: Partial<GenChoice> | null } = { raw: null, value: null };
/** A choice storage refused (private mode or full): it holds for this page until a write succeeds. */
let pageOnly: Partial<GenChoice> | null = null;

function read(): Partial<GenChoice> | null {
  if (pageOnly) return pageOnly;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return null;
  }
  if (raw === memo.raw) return memo.value;
  let value: Partial<GenChoice> | null = null;
  try {
    const v = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    const str = (x: unknown) => (typeof x === "string" && x.length <= 100 ? x : null);
    if (v && typeof v === "object") value = { model: str(v.model) ?? undefined, resolution: str(v.resolution), quality: str(v.quality) };
  } catch {
    value = null;
  }
  memo = { raw, value };
  return value;
}

export function storedChoice(): Partial<GenChoice> | null {
  return typeof window === "undefined" ? null : read();
}

export function storeChoice(c: GenChoice): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(c));
    pageOnly = null;
  } catch {
    // Private mode or full storage: the choice holds for this page only.
    pageOnly = { model: c.model, resolution: c.resolution, quality: c.quality };
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The remembered choice, re-checked against the table for this mode (null until the table loads). */
export function useStoredChoice(options: GenOptions | null, mode: GenMode): GenChoice | null {
  const stored = useSyncExternalStore(subscribe, storedChoice, () => null);
  return options ? resolveChoice(options, mode, stored) : null;
}
