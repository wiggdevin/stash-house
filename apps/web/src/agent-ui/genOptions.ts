"use client";
import type { GenEstimate, GenEstimateRequest, GenMode, GenModelOption, GenOptions } from "@stash/schema";
import { useEffect, useSyncExternalStore } from "react";
import { generationOptions } from "./client";

export interface GenChoice { model: string; resolution: string | null; quality: string | null; }
export const GEN_OPTIONS_TIMEOUT_MS = 10_000;

let cached: GenOptions | null = null, pending: Promise<GenOptions> | null = null;
const tableListeners = new Set<() => void>();
const setCached = (o: GenOptions | null) => { cached = o; tableListeners.forEach((l) => l()); };
const load = (signal?: AbortSignal): Promise<GenOptions> =>
  (pending ??= generationOptions(signal).then((o) => (setCached(o), o), (e) => { pending = null; throw e; }));

export const cachedGenOptions = (): GenOptions | null => cached;
export function useGenOptions(enabled = true): GenOptions | null {
  const options = useSyncExternalStore((l) => (tableListeners.add(l), () => void tableListeners.delete(l)), cachedGenOptions, () => null);
  useEffect(() => { if (!cached && enabled) load().catch(() => undefined); }, [enabled]);
  return options;
}

export async function refreshGenOptions(): Promise<GenOptions | null> {
  pending = null;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), GEN_OPTIONS_TIMEOUT_MS);
  try { return await load(ctl.signal); } catch { return null; } finally { clearTimeout(timer); }
}
export function resetGenOptionsCache(): void { pending = null; setCached(null); }

export const findModel = (options: GenOptions, id: string | null | undefined): GenModelOption | undefined =>
  id ? options.models.find((m) => m.id === id || (m.aliases ?? []).includes(id)) : undefined;

export function resolveChoice(options: GenOptions, mode: GenMode, asked: Partial<GenChoice> | null | undefined): GenChoice {
  const found = findModel(options, asked?.model);
  const model = found && found.modes.includes(mode) ? found : findModel(options, options.defaults[mode]) ?? options.models.find((m) => m.modes.includes(mode))!;
  const pick = (p: GenModelOption["resolution"], v: string | null | undefined) => (p ? (v && p.values.includes(v) ? v : p.default) : null);
  const same = model === found;
  return { model: model.id, resolution: pick(model.resolution, same ? asked?.resolution : null), quality: pick(model.quality, same ? asked?.quality : null) };
}

export const choiceFields = (c: GenChoice) => ({ model: c.model, ...(c.resolution ? { resolution: c.resolution } : {}), ...(c.quality ? { quality: c.quality } : {}) });
export const choiceOf = (req: GenEstimateRequest, est?: GenEstimate | null): Partial<GenChoice> => ({
  model: est?.model ?? req.model, resolution: est?.resolution !== undefined ? est.resolution : (req.resolution ?? null), quality: est?.quality !== undefined ? est.quality : (req.quality ?? null),
});

const KEY = "stash.gen.choice", listeners = new Set<() => void>();
let memo: { raw: string | null; value: Partial<GenChoice> | null } = { raw: null, value: null };
let pageOnly: Partial<GenChoice> | null = null;

function read(): Partial<GenChoice> | null {
  if (pageOnly) return pageOnly;
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY); } catch { return null; }
  if (raw === memo.raw) return memo.value;
  let value: Partial<GenChoice> | null = null;
  try {
    const v = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
    const str = (x: unknown) => (typeof x === "string" && x.length <= 100 ? x : null);
    if (v && typeof v === "object") value = { model: str(v.model) ?? undefined, resolution: str(v.resolution), quality: str(v.quality) };
  } catch { value = null; }
  return (memo = { raw, value }).value;
}

export const storedChoice = (): Partial<GenChoice> | null => (typeof window === "undefined" ? null : read());
export function storeChoice(c: GenChoice): void {
  try { localStorage.setItem(KEY, JSON.stringify(c)); pageOnly = null; }
  catch { pageOnly = { model: c.model, resolution: c.resolution, quality: c.quality }; }
  listeners.forEach((l) => l());
}
export function useStoredChoice(options: GenOptions | null, mode: GenMode): GenChoice | null {
  const stored = useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), storedChoice, () => null);
  return options ? resolveChoice(options, mode, stored) : null;
}
