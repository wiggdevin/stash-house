import { LOCAL, setFrameMake } from "@stash/doc";
import type { BrandSource, FontOption } from "@stash/maker/brand";
import {
  AdComposeResponseSchema, AdSpecsCommitResponseSchema, BrandKitDeriveResponseSchema, BrandKitWriteResponseSchema,
  ItemResponseSchema, ItemsPageSchema, MakeResponseSchema, PAGE_SIZE_MAX, appPath,
  type AdComposeInput, type AdSpec, type BrandKitRouteInput, type FrameNode, type StashItem,
} from "@stash/schema";
import { useEffect, useState } from "react";
import type * as Y from "yjs";
import type { z } from "zod";
import { summaryFromItem } from "@/canvas/summary";
import { toSource } from "./sources";

export type MakeState = { makeId: string } | { makeId: null; reason: string };
export class RouteFailure extends Error { constructor(readonly status: number, message: string) { super(message); } }

const errorOf = async (res: Response) => {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string" ? body.error.slice(0, 200) : `HTTP ${res.status}`;
};

async function fetchJson<T>(url: string, schema: z.ZodType<T>, badMsg: string, init?: RequestInit, useRouteErr = false): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw useRouteErr ? new RouteFailure(res.status, await errorOf(res)) : new Error(await errorOf(res));
  const parsed = schema.safeParse(await res.json());
  if (!parsed.success) throw useRouteErr ? new RouteFailure(500, badMsg) : new Error(badMsg);
  return parsed.data;
}

const postJson = <T>(url: string, body: unknown, schema: z.ZodType<T>, label: string, headers: Record<string, string> = {}) =>
  fetchJson(url, schema, `the ${label} response does not match the contract`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }, true);

export async function fetchItem(id: string): Promise<StashItem | null> {
  const res = await fetch(appPath(`/api/items/${encodeURIComponent(id)}`));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await errorOf(res));
  const parsed = ItemResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error(`item ${id} does not match the contract`);
  return parsed.data.item;
}

export async function loadSources(ids: readonly string[]) {
  const unique = [...new Set(ids)], got = await Promise.all(unique.map((id) => fetchItem(id).catch(() => null)));
  const items = new Map<string, StashItem>(), missing: string[] = [], sources: BrandSource[] = [];
  got.forEach((item, i) => {
    if (!item) return void missing.push(unique[i]!);
    items.set(item.id, item); sources.push(toSource(summaryFromItem(item), item));
  });
  return { sources, items, missing };
}

export const loadFonts = (): Promise<FontOption[]> =>
  fetchJson(appPath(`/api/items?kind=font-family&limit=${PAGE_SIZE_MAX}`), ItemsPageSchema, "the font list does not match the contract")
    .then((d) => d.items.map((s) => ({ itemId: s.id, family: s.title })));

export async function createMake(canvasId: string, frame: FrameNode, title: string): Promise<MakeState> {
  let res: Response;
  try {
    res = await fetch(appPath("/api/makes"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ canvasId, frameId: frame.id, makeType: frame.makeType, title: title.slice(0, 200) || "Untitled" }),
    });
  } catch { return { makeId: null, reason: "The server is not reachable." }; }
  if (res.status === 501) return { makeId: null, reason: "Saving makes is not on this build yet." };
  if (!res.ok) return { makeId: null, reason: await errorOf(res) };
  const parsed = MakeResponseSchema.safeParse(await res.json());
  return parsed.success ? { makeId: parsed.data.make.id } : { makeId: null, reason: "The make response does not match the contract." };
}

export async function ensureMake(doc: Y.Doc, canvasId: string, frame: FrameNode, title: string): Promise<MakeState> {
  if (frame.makeId) return { makeId: frame.makeId };
  const m = await createMake(canvasId, frame, title);
  if (m.makeId) setFrameMake(doc, frame.id, m.makeId, LOCAL);
  return m;
}

const RESPONSES = { derive: BrandKitDeriveResponseSchema, write: BrandKitWriteResponseSchema, "compose-ad": AdComposeResponseSchema } as const;
type Action = keyof typeof RESPONSES;

export const brandKitRoute = <A extends Action>(makeId: string, body: Extract<BrandKitRouteInput, { action: A }>, kitRev?: number) =>
  postJson(appPath(`/api/makes/${encodeURIComponent(makeId)}/brand-kit`), body, RESPONSES[body.action as A] as unknown as z.ZodType<z.infer<(typeof RESPONSES)[A]>>, "brand-kit", kitRev === undefined ? {} : { "if-match": `"${kitRev}"` });

export const commitAdSpecs = async (items: { makeId: string; compose: AdComposeInput; spec: AdSpec }[]): Promise<void> => {
  if (items.length) await postJson(appPath("/api/makes/ad-specs"), { items }, AdSpecsCommitResponseSchema, "ad-specs");
};

const itemCache = new Map<string, Promise<StashItem | null>>();
const cachedItem = (id: string) => itemCache.get(id) ?? (itemCache.set(id, fetchItem(id).catch(() => (itemCache.delete(id), null))), itemCache.get(id)!);

export function useItemTitles(ids: readonly string[]): ReadonlyMap<string, string> {
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const key = [...new Set(ids)].sort().join("|");
  useEffect(() => {
    let live = true;
    void Promise.all((key ? key.split("|") : []).map(async (id) => [id, (await cachedItem(id))?.title.slice(0, 60) || "Missing item"] as const))
      .then((pairs) => live && setTitles(new Map(pairs)));
    return () => { live = false; };
  }, [key]);
  return titles;
}
