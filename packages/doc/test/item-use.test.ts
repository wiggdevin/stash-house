import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addLayer, addText, createCanvasDoc, createFrame, itemUseView, NODE_ITEM_BINDINGS, ops, updateProblem, type ItemUse, type LayerSourceItem,
} from "../src/index.ts";
import { U, cloneDoc, delta } from "./helpers.ts";

// Review of e44987f: a sync server compares a check's item read with a read inside the store transaction, and only for
// what each binding read of the item (a title change must not refuse a placement). The gate says which binding asks.
const image = (more: Partial<LayerSourceItem> = {}): LayerSourceItem => ({ id: "img", kind: "image", payload: { media: { root: "library", path: "media/a.jpg" } }, ...more });
const font: LayerSourceItem = { id: "font", kind: "font-family", payload: { family: "Serif", files: [{ path: "f.woff2" }] } };

describe("the gate names what each binding reads of an item", () => {
  it("asks for a font, an item node (with or without its cover) and a layer of a part", () => {
    const base = createCanvasDoc(), peer = cloneDoc(base, 7), uses: [string, ItemUse][] = [];
    const f = createFrame(peer, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    addLayer(peer, { frameId: f, itemId: "img", itemKind: "image", media: { root: "library", path: "media/a.jpg" }, mediaKind: "image", width: 100, height: 100 }, U);
    addLayer(peer, { frameId: f, itemId: "img", itemKind: "image", part: "cover", media: { root: "library", path: "media/c.jpg" }, mediaKind: "image", width: 100, height: 100 }, U);
    const t = addText(peer, { frameId: f, text: "Hi", width: 100, height: 40 }, U);
    peer.transact(() => (peer.getMap("artboards").get(t) as Y.Map<unknown>).set("fontItemId", "font"), U);
    ops.placeItem(peer, { itemId: "img", itemKind: "image", x: 2000, y: 0 }, U);
    ops.placeItem(peer, { itemId: "img", itemKind: "image", x: 3000, y: 0, cache: { cover: "/media/library/media/c.jpg" } }, U);
    const item = image({ cover: { media: { root: "library", path: "media/c.jpg" }, width: 10, height: 10 } });
    expect(updateProblem(base, delta(peer, base), { resolveItem: (id, use) => { uses.push([id, use]); return id === "font" ? font : item; } })).toBeNull();
    expect(uses).toEqual(expect.arrayContaining([
      ["img", { binding: "layer", part: null }], ["img", { binding: "layer", part: "cover" }], ["font", { binding: "font" }],
      ["img", { binding: "item", cover: false }], ["img", { binding: "item", cover: true }],
    ]));
    expect(uses).toHaveLength(5);
  });

  it("resolves items only through the fields NODE_ITEM_BINDINGS lists, and through every one of them", () => {
    const base = createCanvasDoc(), peer = cloneDoc(base, 7), resolved = new Set<string>();
    const f = createFrame(peer, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    addLayer(peer, { frameId: f, itemId: "layer-img", itemKind: "image", media: { root: "library", path: "media/a.jpg" }, mediaKind: "image", width: 100, height: 100 }, U);
    const t = addText(peer, { frameId: f, text: "Hi", width: 100, height: 40 }, U);
    peer.transact(() => (peer.getMap("artboards").get(t) as Y.Map<unknown>).set("fontItemId", "font"), U);
    ops.placeItem(peer, { itemId: "node-img", itemKind: "image", x: 2000, y: 0 }, U);
    expect(updateProblem(base, delta(peer, base), { resolveItem: (id) => { resolved.add(id); return id === "font" ? font : image({ id }); } })).toBeNull();
    const bound = new Map<string, Set<string>>();
    for (const v of peer.getMap("artboards").values()) {
      if (!(v instanceof Y.Map)) continue;
      for (const field of NODE_ITEM_BINDINGS) { const id = v.get(field); if (typeof id === "string") (bound.get(field) ?? bound.set(field, new Set()).get(field)!).add(id); }
    }
    expect([...resolved].sort()).toEqual([...new Set([...bound.values()].flatMap((s) => [...s]))].sort());
    expect([...bound.keys()].sort()).toEqual([...NODE_ITEM_BINDINGS].sort());
  });

  it("gives the same view for an item that changed only where the binding does not read", () => {
    const a = image(), cover = { media: { root: "library" as const, path: "media/c.jpg" }, width: 10, height: 10 };
    const same = (x: LayerSourceItem | null, y: LayerSourceItem | null, use: ItemUse) => itemUseView(x, use) === itemUseView(y, use);
    // A title, a size or another payload field: no binding reads them.
    for (const use of [{ binding: "font" }, { binding: "item", cover: true }, { binding: "layer", part: null }] as ItemUse[]) {
      expect(same(a, { ...a, title: "Renamed" }, use)).toBe(true);
      expect(same(a, { ...a, payload: { ...(a.payload as object), width: 640 } }, use)).toBe(true);
      expect(same(a, { ...a, kind: "video" }, use)).toBe(false);
      expect(same(a, null, use)).toBe(false);
    }
    // A cover: read by an item node that shows one and by a layer of the whole item or of its cover, not by the rest.
    expect(same(a, { ...a, cover }, { binding: "item", cover: false })).toBe(true);
    expect(same(a, { ...a, cover }, { binding: "item", cover: true })).toBe(false);
    expect(same(a, { ...a, cover }, { binding: "layer", part: null })).toBe(false);
    expect(same(a, { ...a, cover }, { binding: "font" })).toBe(true);
    // The media of one part: read by a layer of that part only.
    const asset = (path: string): LayerSourceItem => ({ ...a, assets: [{ kind: "image", media: { root: "library", path }, poster: null, width: 1, height: 1 }] });
    expect(same(asset("media/x.jpg"), asset("media/y.jpg"), { binding: "layer", part: "assets[0]" })).toBe(false);
    expect(same(asset("media/x.jpg"), asset("media/y.jpg"), { binding: "layer", part: null })).toBe(true);
    expect(same(a, { ...a, payload: { media: { root: "library", path: "media/b.jpg" } } }, { binding: "layer", part: null })).toBe(false);
    expect(same(a, { ...a, payload: { media: { root: "library", path: "media/b.jpg" } } }, { binding: "item", cover: true })).toBe(true);
    // A layer reads the item's id too; without a use, all of the item counts.
    expect(same(a, { ...a, id: "other" }, { binding: "layer", part: null })).toBe(false);
    expect(itemUseView(a)).toBe(JSON.stringify(a));
    expect(itemUseView({ ...a, title: "Renamed" })).not.toBe(itemUseView(a));
  });
});
