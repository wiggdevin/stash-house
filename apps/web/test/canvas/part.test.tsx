/** Canvas audit #3: an exploded part draws its own part at card size, never the parent's cover. */
import { createCanvasDoc, LOCAL, ops, setItemParts } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import type { StashItem } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { partCaption, partCaptionText, partRatios, resolvePart } from "@/canvas/part";

const asset = (label: string, path: string) => ({
  label,
  role: "shot",
  kind: "image" as const,
  media: { root: "library" as const, path },
  poster: null,
  width: 800,
  height: 600,
  durationS: null,
  sourceUrl: null,
  chapterStart: null,
  tags: [],
});

const kit = {
  ...FIXTURES["design-kit"],
  cover: { media: { root: "library", path: "packets/kits/x/cover.png" }, width: 1600, height: 1200 },
  assets: [asset("Hero", "packets/kits/x/assets/hero.png"), asset("Detail", "packets/kits/x/assets/detail.png")],
  canvas: { ...FIXTURES["design-kit"].canvas, explodable: true, parts: ["palette", "typefaces[0]", "assets[0]", "assets[1]"] },
} as StashItem;

describe("resolvePart", () => {
  it("finds the palette, one typeface and one asset by part name", () => {
    expect(resolvePart(kit, "palette")).toMatchObject({ kind: "palette", swatches: [{ hex: "#0A1224" }] });
    expect(resolvePart(kit, "typefaces[0]")).toMatchObject({ kind: "typeface", face: { name: "Geist" } });
    const a = resolvePart(kit, "assets[1]");
    expect(a?.kind).toBe("asset");
    expect(a && a.kind === "asset" && a.src).toContain("detail.png");
  });

  it("reads a site template's prompt and returns null for parts that are gone", () => {
    const site = { ...FIXTURES["site-template"], payload: { ...FIXTURES["site-template"].payload, prompt: "Build a hero" } } as StashItem;
    expect(resolvePart(site, "prompt")).toEqual({ kind: "prompt", text: "Build a hero" });
    expect(resolvePart(kit, "assets[9]")).toBeNull();
    expect(resolvePart(kit, "typefaces[3]")).toBeNull();
    expect(resolvePart(kit, "prompt")).toBeNull();
  });
});

describe("WARN 11 (design/1d): plain part captions and image ratios", () => {
  it("names parts in words, never by their path, before and after the item loads", () => {
    const words = (item: StashItem | null, part: string) => partCaptionText(partCaption(item, part));
    expect(words(kit, "palette")).toBe("Palette");
    expect(words(kit, "typefaces[0]")).toBe(`Typeface ${(kit.payload as { typefaces: { role?: string }[] }).typefaces[0]!.role || "1"}`);
    expect(words(kit, "assets[1]")).toBe("Asset 2 · shot");
    expect(words(null, "assets[0]")).toBe("Asset 1");
    expect(words(null, "prompt")).toBe("Prompt");
    for (const p of kit.canvas.parts) expect(words(kit, p)).not.toMatch(/\[\d+\]/);
  });

  it("explode sizes each image part to its own ratio, not a 200px square", () => {
    expect(partRatios(kit)).toEqual({ "assets[0]": 800 / 600, "assets[1]": 800 / 600 });
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, cache: { title: kit.title, width: 1600, height: 1200, cover: null } }, LOCAL);
    setItemParts(doc, id, kit.canvas.parts, LOCAL);
    const parts = ops.explode(doc, id, LOCAL, partRatios(kit));
    const box = (pid: string) => doc.getMap<{ get(k: string): unknown }>("artboards").get(pid)!;
    const [w, h] = [box(parts[2]!).get("width"), box(parts[2]!).get("height")] as number[];
    expect(w! / h!).toBeCloseTo(800 / 600, 1);
    // Parts with no ratio keep their kind's size.
    expect(box(parts[0]!).get("width")).toBe(320);
  });
});

describe("exploded parts on the canvas", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete window.stash;
  });

  it("draw their own part at card size, not 25 copies of the kit cover", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        await gate;
        return url === `/api/items/${kit.id}` ? Response.json({ item: kit }) : new Response("{}", { status: 404 });
      }),
    );
    const doc = createCanvasDoc();
    const id = ops.placeItem(
      doc,
      { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, cache: { title: kit.title, width: 1600, height: 1200, cover: "/media/library/packets/kits/x/cover.png" } },
      LOCAL,
    );
    setItemParts(doc, id, kit.canvas.parts, LOCAL);
    const parts = ops.explode(doc, id, LOCAL);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Zoom 0.5: every part is under LOD_SHEET_PX on screen, so it is at card level.
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="t" doc={doc} viewportSize={{ width: 1600, height: 900 }} initialViewport={{ x: 300, y: 450, zoom: 0.5 }} />
      </QueryClientProvider>,
    );
    const node = (pid: string) => screen.getByTestId(`canvas-node-${pid}`);
    // While the item loads, a part shows a neutral tile, never the parent's cover.
    for (const pid of parts) {
      expect(node(pid).dataset.lod).toBe("card");
      expect(node(pid).querySelector('[data-part-body="pending"]')).toBeTruthy();
      expect(node(pid).querySelector('img[src*="cover.png"]')).toBeNull();
    }
    release();
    const bodies = () => parts.map((pid) => node(pid).querySelector("[data-part-body]")?.getAttribute("data-part-body"));
    await waitFor(() => expect(bodies()).toEqual(["palette", "typeface", "asset", "asset"]));
    const srcs = parts.slice(2).map((pid) => node(pid).querySelector("img")?.getAttribute("src"));
    expect(srcs[0]).toContain("hero.png");
    expect(srcs[1]).toContain("detail.png");
    // Each part is captioned in plain words above its box; no raw path shows anywhere on the node.
    await waitFor(() => expect(screen.getByTestId(`canvas-node-caption-${parts[3]}`).textContent).toBe("Asset2 · shot"));
    for (const pid of parts) expect(node(pid).textContent).not.toMatch(/\w\[\d+\]/);
    // The parent itself still draws the kit card.
    expect(node(id).querySelector("[data-part-body]")).toBeNull();
  });
});
