import { appPath } from "@stash/schema";
/**
 * Client data for the brand-kit and ad panels: library items as engine sources, the font list, the frame's make,
 * and the brand-kit route. Every response is checked with its zod schema; failures come back as plain messages.
 * Library text stays data (it is drawn as text nodes, never run).
 */
import { setFrameMake, LOCAL } from "@stash/doc";
import {
  AdComposeResponseSchema,
  AdSpecsCommitResponseSchema,
  BrandKitDeriveResponseSchema,
  BrandKitWriteResponseSchema,
  ItemResponseSchema,
  ItemsPageSchema,
  MakeResponseSchema,
  PAGE_SIZE_MAX,
  type AdComposeInput,
  type AdSpec,
  type BrandKitRouteInput,
  type FrameNode,
  type StashItem,
} from "@stash/schema";
import type { BrandSource, FontOption } from "@stash/maker/brand";
import { useEffect, useState } from "react";
import type * as Y from "yjs";
import type { z } from "zod";
import { summaryFromItem } from "@/canvas/summary";
import { toSource } from "./sources";

const errorOf = async (res: Response) => {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return typeof body?.error === "string" ? body.error.slice(0, 200) : `HTTP ${res.status}`;
};

export async function fetchItem(id: string): Promise<StashItem | null> {
  const res = await fetch(appPath(`/api/items/${encodeURIComponent(id)}`));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await errorOf(res));
  const parsed = ItemResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error(`item ${id} does not match the contract`);
  return parsed.data.item;
}

export type LoadedSources = { sources: BrandSource[]; items: Map<string, StashItem>; missing: string[] };

/** Loads picked items in parallel. Unknown or broken ones are reported, not thrown, so one bad pick never blocks. */
export async function loadSources(ids: readonly string[]): Promise<LoadedSources> {
  const unique = [...new Set(ids)];
  const got = await Promise.all(unique.map((id) => fetchItem(id).catch(() => null)));
  const items = new Map<string, StashItem>();
  const missing: string[] = [];
  const sources: BrandSource[] = [];
  got.forEach((item, i) => {
    if (!item) return void missing.push(unique[i]!);
    items.set(item.id, item);
    sources.push(toSource(summaryFromItem(item), item));
  });
  return { sources, items, missing };
}

/** Library font-family items (title = family name). */
export async function loadFonts(): Promise<FontOption[]> {
  const res = await fetch(appPath(`/api/items?kind=font-family&limit=${PAGE_SIZE_MAX}`));
  if (!res.ok) throw new Error(await errorOf(res));
  const parsed = ItemsPageSchema.safeParse(await res.json());
  if (!parsed.success) throw new Error("the font list does not match the contract");
  return parsed.data.items.map((s) => ({ itemId: s.id, family: s.title }));
}

export type MakeState = { makeId: string } | { makeId: null; reason: string };

/** The frame's make: linked already, or created now (POST /api/makes) and linked. A build without makes says so. */
export async function ensureMake(doc: Y.Doc, canvasId: string, frame: FrameNode, title: string): Promise<MakeState> {
  if (frame.makeId) return { makeId: frame.makeId };
  let res: Response;
  try {
    res = await fetch(appPath("/api/makes"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ canvasId, frameId: frame.id, makeType: frame.makeType, title: title.slice(0, 200) || "Untitled" }),
    });
  } catch {
    return { makeId: null, reason: "The server is not reachable." };
  }
  if (res.status === 501) return { makeId: null, reason: "Saving makes is not on this build yet." };
  if (!res.ok) return { makeId: null, reason: await errorOf(res) };
  const parsed = MakeResponseSchema.safeParse(await res.json());
  if (!parsed.success) return { makeId: null, reason: "The make response does not match the contract." };
  setFrameMake(doc, frame.id, parsed.data.make.id, LOCAL);
  return { makeId: parsed.data.make.id };
}

const RESPONSES = { derive: BrandKitDeriveResponseSchema, write: BrandKitWriteResponseSchema, "compose-ad": AdComposeResponseSchema } as const;
type Action = keyof typeof RESPONSES;

export class RouteFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function brandKitRoute<A extends Action>(
  makeId: string,
  body: Extract<BrandKitRouteInput, { action: A }>,
  kitRev?: number,
): Promise<z.infer<(typeof RESPONSES)[A]>> {
  const res = await fetch(appPath(`/api/makes/${encodeURIComponent(makeId)}/brand-kit`), {
    method: "POST",
    headers: { "content-type": "application/json", ...(kitRev === undefined ? {} : { "if-match": `"${kitRev}"` }) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new RouteFailure(res.status, await errorOf(res));
  const parsed = RESPONSES[body.action as A].safeParse(await res.json());
  if (!parsed.success) throw new RouteFailure(500, "the brand-kit response does not match the contract");
  return parsed.data as z.infer<(typeof RESPONSES)[A]>;
}

/** POST /api/makes/ad-specs: store planned ad specs, all or none. Throws RouteFailure when nothing was stored. */
export async function commitAdSpecs(items: { makeId: string; compose: AdComposeInput; spec: AdSpec }[]): Promise<void> {
  if (!items.length) return;
  const res = await fetch(appPath("/api/makes/ad-specs"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ items }) });
  if (!res.ok) throw new RouteFailure(res.status, await errorOf(res));
  if (!AdSpecsCommitResponseSchema.safeParse(await res.json()).success) throw new RouteFailure(500, "the ad-specs response does not match the contract");
}

const itemCache = new Map<string, Promise<StashItem | null>>();
/** One fetch per item per tab (picks re-render often). A failed fetch is dropped so the next render retries. */
export function cachedItem(id: string): Promise<StashItem | null> {
  let p = itemCache.get(id);
  if (!p) {
    p = fetchItem(id).catch(() => {
      itemCache.delete(id);
      return null;
    });
    itemCache.set(id, p);
  }
  return p;
}

/** Item titles for chips; an unknown item shows "Missing item". */
export function useItemTitles(ids: readonly string[]): ReadonlyMap<string, string> {
  const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map());
  const key = [...new Set(ids)].sort().join("|");
  useEffect(() => {
    let live = true;
    const list = key ? key.split("|") : [];
    void Promise.all(list.map(async (id) => [id, (await cachedItem(id))?.title.slice(0, 60) || "Missing item"] as const)).then((pairs) => {
      if (live) setTitles(new Map(pairs));
    });
    return () => {
      live = false;
    };
  }, [key]);
  return titles;
}
