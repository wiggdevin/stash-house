/** Library items as frame layers: the part rule, palettes and fonts the tray drop and add_layer share. */
import { describe, expect, it } from "vitest";
import { fitLayerBox, fontOf, layerSourceFor, paletteOf, type LayerSourceItem } from "../src/index.ts";

const lib = (path: string) => ({ root: "library" as const, path });
const item = (o: Partial<LayerSourceItem> & Pick<LayerSourceItem, "kind">): LayerSourceItem => ({ id: "i1", title: "T", cover: null, assets: [], payload: {}, ...o });

describe("layerSourceFor", () => {
  it("draws an image or gif file, a video's video, and another kind's cover", () => {
    expect(layerSourceFor(item({ kind: "image", payload: { media: lib("a.png"), width: 10, height: 20 } }))).toMatchObject({ media: lib("a.png"), mediaKind: "image", width: 10, height: 20 });
    expect(layerSourceFor(item({ kind: "gif", payload: { media: lib("a.gif") } }))).toMatchObject({ mediaKind: "image", width: null });
    expect(layerSourceFor(item({ kind: "video", payload: { media: lib("a.mp4") } }))).toMatchObject({ mediaKind: "video" });
    expect(layerSourceFor(item({ kind: "link", cover: { media: lib("c.jpg"), width: 5, height: 5 } }))).toMatchObject({ media: lib("c.jpg"), part: null });
    expect(layerSourceFor(item({ kind: "link" }))).toMatch(/nothing|no image/);
  });
  it("follows parts: assets[n] (poster for non-media kinds) and cover", () => {
    const it2 = item({
      kind: "design-kit",
      cover: { media: lib("c.jpg"), width: 1, height: 1 },
      assets: [
        { kind: "video", media: lib("v.mp4"), poster: lib("v.jpg"), width: 1, height: 1 },
        { kind: "svg", media: lib("s.svg"), poster: lib("s.svg.png"), width: 1, height: 1 },
        { kind: "pdf", media: lib("p.pdf"), poster: null, width: null, height: null },
      ],
    });
    expect(layerSourceFor(it2, "assets[0]")).toMatchObject({ mediaKind: "video", part: "assets[0]" });
    expect(layerSourceFor(it2, "assets[1]")).toMatchObject({ media: lib("s.svg.png"), mediaKind: "image" });
    expect(layerSourceFor(it2, "assets[2]")).toMatch(/no image or video/);
    expect(layerSourceFor(it2, "cover")).toMatchObject({ media: lib("c.jpg"), part: "cover" });
    expect(layerSourceFor(it2, "weird")).toMatch(/not assets/);
  });
  it("refuses remote media", () => {
    expect(layerSourceFor(item({ kind: "image", payload: { media: { root: "remote", url: "https://x.test/a.png" } } }))).toMatch(/remote/);
  });
});

describe("fitLayerBox", () => {
  it("fits at most 60% of the frame, centred, never scaling up", () => {
    expect(fitLayerBox({ width: 1000, height: 1000 }, 2000, 1000)).toEqual({ x: 200, y: 350, width: 600, height: 300 });
    expect(fitLayerBox({ width: 1000, height: 1000 }, 100, 50)).toEqual({ x: 450, y: 475, width: 100, height: 50 });
  });
});

describe("paletteOf and fontOf", () => {
  it("reads a palette's swatches or a kit's palette, lower-cased and deduped", () => {
    expect(paletteOf(item({ kind: "palette", payload: { swatches: [{ hex: "#AABBCC" }, { hex: "#aabbcc" }, { hex: "bad" }] } }))).toEqual(["#aabbcc"]);
    expect(paletteOf(item({ kind: "design-kit", payload: { palette: [{ hex: "#000000" }] } }))).toEqual(["#000000"]);
    expect(paletteOf(item({ kind: "image" }))).toEqual([]);
  });
  it("names a font family only when it has a file", () => {
    expect(fontOf(item({ kind: "font-family", payload: { family: "Inter", files: [{}] } }))).toEqual({ fontItemId: "i1", fontFamily: "Inter" });
    expect(fontOf(item({ kind: "font-family", payload: { family: "Inter", files: [] } }))).toBeNull();
    expect(fontOf(item({ kind: "image" }))).toBeNull();
  });
});
