/**
 * Helpers for the kind renderer tests (owner: B).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { Library, dataHome } from "@stash/data";
import {
  ITEM_KINDS,
  ItemSummarySchema,
  type CanvasItemNode,
  type ItemKind,
  type ItemSummary,
  type StashItem,
} from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { FallbackCard, FallbackDetail, FallbackSheet } from "@/kinds/fallback";
import { KIND_RENDERERS } from "@/kinds/registry";

export { FIXTURES, ITEM_KINDS, KIND_RENDERERS };

/** The grid summary for a full item (what the library adapter builds from library.json). */
export function summaryOf(item: StashItem, extra: Partial<ItemSummary> = {}): ItemSummary {
  const playable =
    item.kind === "video" || item.kind === "gif"
      ? item.payload.media
      : item.kind === "motion"
        ? item.payload.media
        : null;
  return ItemSummarySchema.parse({
    id: item.id,
    kind: item.kind,
    title: item.title,
    summary: item.summary,
    tags: item.tags,
    colors: item.colors,
    boards: item.boards,
    cover: item.cover,
    playable,
    source: item.provenance.source,
    sourceUrl: item.provenance.sourceUrl,
    packetType: item.provenance.packetType,
    assetCount: item.assets.length,
    typefaces:
      item.kind === "design-kit" || item.kind === "brand-guideline" || item.kind === "site-template"
        ? item.payload.typefaces.map((t) => t.name)
        : item.kind === "font-family"
          ? [item.payload.family]
          : [],
    hasPrompt: item.kind === "prompt" || (item.kind === "site-template" && item.payload.prompt != null),
    commercialUse: item.rights.commercialUse,
    origin: item.provenance.origin,
    ...extra,
  });
}

/** A canvas item node for a sheet. */
export function nodeFor(item: StashItem, view: Record<string, unknown> = {}): CanvasItemNode {
  return {
    id: `node-${item.id}`,
    type: "item",
    name: item.title,
    orderIndex: "a0",
    parentId: null,
    left: 0,
    top: 0,
    width: item.canvas.cardWidth,
    height: item.canvas.cardHeight,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    visible: true,
    locked: false,
    itemId: item.id,
    itemKind: item.kind,
    part: null,
    display: "sheet",
    cache: { title: item.title, cover: null, width: item.canvas.cardWidth, height: item.canvas.cardHeight },
    ...view,
  };
}

export function expectNoFallback(part: "Card" | "Detail" | "Sheet") {
  const fallback = { Card: FallbackCard, Detail: FallbackDetail, Sheet: FallbackSheet }[part] as unknown;
  const left = ITEM_KINDS.filter((k) => (KIND_RENDERERS[k][part] as unknown) === fallback);
  expect(left, `${part} still on the fallback renderer`).toEqual([]);
}

// ---------------------------------------------------------------------------
// Real data (read-only)
// ---------------------------------------------------------------------------

let lib: Library | null = null;

/** The real library. Throws (no silent skip) when the data home is missing. */
export function library(): Library {
  if (lib) return lib;
  const home = dataHome();
  if (!existsSync(join(home, "library.json"))) {
    throw new Error(`STASH data home missing at ${home}; kind tests need stash-library-data (set STASH_DATA_HOME).`);
  }
  lib = Library.load(home);
  return lib;
}

/** Up to `per` real summaries for every packetType (and every kind for rows without one). */
export function realSample(per = 3): ItemSummary[] {
  const groups = new Map<string, ItemSummary[]>();
  for (const s of library().summaries()) {
    const key = `${s.kind}/${s.packetType ?? "-"}`;
    const g = groups.get(key) ?? [];
    if (g.length < per) {
      g.push(s);
      groups.set(key, g);
    }
  }
  return [...groups.values()].flat();
}

export function realItems(per = 3): StashItem[] {
  return realSample(per)
    .map((s) => library().item(s.id))
    .filter((x): x is StashItem => x !== null);
}

export function kindsIn(items: readonly { kind: ItemKind }[]): Set<ItemKind> {
  return new Set(items.map((i) => i.kind));
}

// ---------------------------------------------------------------------------
// Accessibility sweep
// ---------------------------------------------------------------------------

function accessibleName(el: HTMLElement): string {
  const aria = el.getAttribute("aria-label");
  if (aria?.trim()) return aria.trim();
  const by = el.getAttribute("aria-labelledby");
  if (by) {
    const t = by
      .split(/\s+/)
      .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
    if (t) return t;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
    const label = el.labels?.[0]?.textContent?.trim();
    if (label) return label;
    return el.getAttribute("title")?.trim() ?? "";
  }
  return el.textContent?.trim() ?? "";
}

/** Every interactive element has a stable data-testid and a non-empty accessible name. */
export function expectAccessibleControls(container: HTMLElement, where: string) {
  const els = container.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, video[controls]");
  for (const el of els) {
    const id = el.getAttribute("data-testid");
    expect(id, `${where}: <${el.tagName.toLowerCase()}> without data-testid`).toBeTruthy();
    if (id === "markdown-link") continue; // link text comes from data
    expect(accessibleName(el), `${where}: <${el.tagName.toLowerCase()} data-testid=${id}> without an accessible name`).not.toBe("");
  }
}

/** No element points at a raw svg file. */
export function expectNoRawSvg(container: HTMLElement, where: string) {
  for (const el of container.querySelectorAll<HTMLElement>("[src], [poster], a[href]")) {
    for (const attr of ["src", "poster", "href"]) {
      const v = el.getAttribute(attr);
      if (v) expect(/\.svg(\?|$)/i.test(v), `${where}: raw svg in ${attr}=${v}`).toBe(false);
    }
  }
}

/** Stub fetch and clipboard; returns the fetch spy. */
export function stubBrowser() {
  const fetchSpy = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchSpy);
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return { fetchSpy, writeText };
}
