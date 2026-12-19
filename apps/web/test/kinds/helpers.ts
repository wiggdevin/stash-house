import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { Library, dataHome } from "@stash/data";
import { ITEM_KINDS, ItemSummarySchema, type CanvasItemNode, type ItemKind, type ItemSummary, type StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { KIND_RENDERERS } from "@/kinds/registry";

export { FIXTURES, ITEM_KINDS, KIND_RENDERERS };

export function summaryOf(item: StashItem, extra: Partial<ItemSummary> = {}): ItemSummary {
  const playable = item.kind === "video" || item.kind === "gif" || item.kind === "motion" ? item.payload.media : null;
  const typefaces = item.kind === "design-kit" || item.kind === "brand-guideline" || item.kind === "site-template"
    ? item.payload.typefaces.map((t) => t.name) : item.kind === "font-family" ? [item.payload.family] : [];
  return ItemSummarySchema.parse({
    id: item.id, kind: item.kind, title: item.title, summary: item.summary, tags: item.tags, colors: item.colors,
    boards: item.boards, cover: item.cover, playable, source: item.provenance.source, sourceUrl: item.provenance.sourceUrl,
    packetType: item.provenance.packetType, assetCount: item.assets.length, typefaces,
    hasPrompt: item.kind === "prompt" || (item.kind === "site-template" && item.payload.prompt != null),
    commercialUse: item.rights.commercialUse, origin: item.provenance.origin, ...extra,
  });
}

export function nodeFor(item: StashItem, view: Record<string, unknown> = {}): CanvasItemNode {
  return {
    id: `node-${item.id}`, type: "item", name: item.title, orderIndex: "a0", parentId: null, left: 0, top: 0,
    width: item.canvas.cardWidth, height: item.canvas.cardHeight, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false,
    itemId: item.id, itemKind: item.kind, part: null, display: "sheet",
    cache: { title: item.title, cover: null, width: item.canvas.cardWidth, height: item.canvas.cardHeight }, ...view,
  };
}

export function expectNoFallback(part: "Card" | "Detail" | "Sheet") {
  expect(ITEM_KINDS.filter((k) => typeof KIND_RENDERERS[k][part] !== "function"), `${part} missing renderer`).toEqual([]);
}

let lib: Library | null = null;
export function library(): Library {
  if (lib) return lib;
  const home = dataHome();
  if (!existsSync(join(home, "library.json"))) throw new Error(`STASH data home missing at ${home}; kind tests need stash-library-data (set STASH_DATA_HOME).`);
  return (lib = Library.load(home));
}

export function realSample(per = 3): ItemSummary[] {
  const groups = new Map<string, ItemSummary[]>();
  for (const s of library().summaries()) {
    const key = `${s.kind}/${s.packetType ?? "-"}`;
    const g = groups.get(key) ?? [];
    if (g.length < per) { g.push(s); groups.set(key, g); }
  }
  return [...groups.values()].flat();
}

export const realItems = (per = 3): StashItem[] => realSample(per).map((s) => library().item(s.id)).filter((x): x is StashItem => x !== null);
export const kindsIn = (items: readonly { kind: ItemKind }[]) => new Set(items.map((i) => i.kind));

function accessibleName(el: HTMLElement): string {
  const aria = el.getAttribute("aria-label")?.trim();
  if (aria) return aria;
  const by = el.getAttribute("aria-labelledby");
  if (by) {
    const t = by.split(/\s+/).map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "").join(" ").trim();
    if (t) return t;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
    return el.labels?.[0]?.textContent?.trim() || el.getAttribute("title")?.trim() || "";
  }
  return el.textContent?.trim() ?? "";
}

export function expectAccessibleControls(container: HTMLElement, where: string) {
  for (const el of container.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, video[controls]")) {
    const id = el.getAttribute("data-testid");
    expect(id, `${where}: <${el.tagName.toLowerCase()}> without data-testid`).toBeTruthy();
    if (id !== "markdown-link") expect(accessibleName(el), `${where}: <${el.tagName.toLowerCase()} data-testid=${id}> without accessible name`).not.toBe("");
  }
}

export function expectNoRawSvg(container: HTMLElement, where: string) {
  for (const el of container.querySelectorAll<HTMLElement>("[src], [poster], a[href]")) {
    for (const attr of ["src", "poster", "href"]) {
      const v = el.getAttribute(attr);
      if (v) expect(/\.svg(\?|$)/i.test(v), `${where}: raw svg in ${attr}=${v}`).toBe(false);
    }
  }
}

export function stubBrowser() {
  const fetchSpy = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetchSpy);
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  return { fetchSpy, writeText };
}
