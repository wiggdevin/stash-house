"use client";
import type { GenEstimate, GenEstimateRequest, GenMode, GenModelOption, GenOptions } from "@stash/schema";
import { useEffect, useSyncExternalStore } from "react";
import { generationOptions } from "./client";
import { createStore, lsGet, useStore } from "./shared";

export interface GenChoice { model: string; resolution: string | null; quality: string | null; }
const table = createStore<GenOptions | null>(null);
let pending: Promise<GenOptions> | null = null;
const load = (signal?: AbortSignal) => (pending ??= generationOptions(signal).then((o) => (table.set(o), o), (e) => { pending = null; throw e; }));

export const cachedGenOptions = table.get;
export function useGenOptions(enabled = true): GenOptions | null {
  const options = useStore(table, null);
  useEffect(() => { if (!table.get() && enabled) load().catch(() => undefined); }, [enabled]);
  return options;
}
export async function refreshGenOptions(): Promise<GenOptions | null> {
  pending = null;
  try { return await load(AbortSignal.timeout(10_000)); } catch { return null; }
}
export const resetGenOptionsCache = () => { pending = null; table.set(null); };

export const findModel = (options: GenOptions, id: string | null | undefined): GenModelOption | undefined =>
  id ? options.models.find((m) => m.id === id || (m.aliases ?? []).includes(id)) : undefined;

export function resolveChoice(options: GenOptions, mode: GenMode, asked: Partial<GenChoice> | null | undefined): GenChoice {
  const found = findModel(options, asked?.model);
  const model = found && found.modes.includes(mode) ? found : findModel(options, options.defaults[mode]) ?? options.models.find((m) => m.modes.includes(mode))!;
  const pick = (p: GenModelOption["resolution"], v: string | null | undefined) => (p ? (v && p.values.includes(v) ? v : p.default) : null), same = model === found;
  return { model: model.id, resolution: pick(model.resolution, same ? asked?.resolution : null), quality: pick(model.quality, same ? asked?.quality : null) };
}
export const choiceFields = (c: GenChoice) => ({ model: c.model, ...(c.resolution ? { resolution: c.resolution } : {}), ...(c.quality ? { quality: c.quality } : {}) });
export const choiceOf = (req: GenEstimateRequest, est?: GenEstimate | null): Partial<GenChoice> => ({
  model: est?.model ?? req.model, resolution: est?.resolution !== undefined ? est.resolution : (req.resolution ?? null), quality: est?.quality !== undefined ? est.quality : (req.quality ?? null),
});

const KEY = "stash.gen.choice", listeners = new Set<() => void>();
let memo: { raw: string | null; value: Partial<GenChoice> | null } = { raw: null, value: null }, pageOnly: Partial<GenChoice> | null = null;
export function storedChoice(): Partial<GenChoice> | null {
  if (typeof window === "undefined") return null;
  if (pageOnly) return pageOnly;
  const raw = lsGet(KEY);
  if (raw === memo.raw) return memo.value;
  let value: Partial<GenChoice> | null = null;
  try {
    const v = raw ? (JSON.parse(raw) as Record<string, unknown>) : null, str = (x: unknown) => (typeof x === "string" && x.length <= 100 ? x : null);
    if (v && typeof v === "object") value = { model: str(v.model) ?? undefined, resolution: str(v.resolution), quality: str(v.quality) };
  } catch { value = null; }
  return (memo = { raw, value }).value;
}
export function storeChoice(c: GenChoice): void {
  try { localStorage.setItem(KEY, JSON.stringify(c)); pageOnly = null; } catch { pageOnly = { model: c.model, resolution: c.resolution, quality: c.quality }; }
  listeners.forEach((l) => l());
}
export function useStoredChoice(options: GenOptions | null, mode: GenMode): GenChoice | null {
  const stored = useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), storedChoice, () => null);
  return options ? resolveChoice(options, mode, stored) : null;
}
