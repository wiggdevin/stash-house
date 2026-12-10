/**
 * N4 frame drop behaviour, fix 1 (review of 21390cd): a media card moved onto a frame becomes its layer in place (same
 * id, same box); a layer moved off its frame becomes a card in place, or the move is refused with the reason and
 * nothing is written. One refused node refuses the whole move.
 */
import { addText, createCanvasDoc, createFrame, createUndoManager, frameChildren, getFrame, listItemNodes, ops, LOCAL } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import type { StashItem } from "@stash/schema";
import type * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { layersOutside, membershipNodes, moveTargetFor, settleFrameMove } from "@/maker-canvas/frame-move";
import { beginGesture } from "@/canvas/gesture";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";

const img = { ...FIXTURES.image, id: "img-local", title: "Lemon", cover: null, payload: { media: { root: "store", path: "uploads/a.jpg" }, width: 1600, height: 1200 } } as unknown as StashItem;
const frameAt0 = (doc: Y.Doc) => createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
const card = (doc: Y.Doc, x: number, y: number, item: StashItem = img) =>
  ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y, width: 320, height: 240, cache: { title: item.title } }, LOCAL);
const items = (...list: StashItem[]) => (id: string) => list.find((i) => i.id === id);
const drawOf = (item: StashItem) => cacheFromSummary(summaryFromItem(item));
const json = (d: Y.Doc, id: string) => d.getMap<Y.Map<unknown>>("artboards").get(id)?.toJSON();

describe("settleFrameMove", () => {
  it("a card released over a frame joins it in place, and the drag plus the join undo as one step", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const c = card(doc, -3000, 0);
    const um = createUndoManager(doc, LOCAL);
    const end = beginGesture(um);
    ops.moveNodes(doc, [c], 3000.5, 0.25, LOCAL);
    expect(moveTargetFor(doc, [c], { x: 0, y: 0 }, f)).toBe(f);
    const r = settleFrameMove(doc, [c], { x: 0, y: 0 }, f, items(img), drawOf);
    end();
    expect(r).toMatchObject({ refused: false, problem: null });
    expect(frameChildren(doc, f)).toMatchObject([{ id: c, type: "layer", left: 0.5, top: 0.25, width: 320, height: 240 }]);
    um.undo();
    expect(frameChildren(doc, f)).toHaveLength(0);
    expect(listItemNodes(doc)).toMatchObject([{ id: c, left: -3000, top: 0 }]);
    um.redo();
    expect(listItemNodes(doc)).toHaveLength(0);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual([c]);
  });

  it("a palette card is refused and stays a floating card, untouched (review B7)", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const palette = FIXTURES.palette as StashItem;
    const c = card(doc, 0, 0, palette);
    const before = json(doc, c);
    const r = settleFrameMove(doc, [c], { x: 0, y: 0 }, f, items(palette), drawOf);
    expect(r).toMatchObject({ refused: true, steps: [] });
    expect(r.problem).toMatch(/a palette card stays a card; only images, videos, GIFs and motion join a frame/);
    expect(json(doc, c)).toEqual(before);
    expect(frameChildren(doc, f)).toHaveLength(0);
  });

  it("the tray still drops a palette into a frame as swatches", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const r = dropIntoFrame(doc, f, [FIXTURES.palette as StashItem], { x: 10, y: 10 });
    expect(r.ids.length).toBeGreaterThan(0);
    expect(frameChildren(doc, f).every((k) => k.type === "swatch")).toBe(true);
  });

  it("a card released off any frame floats (nothing changes)", () => {
    const doc = createCanvasDoc();
    const c = card(doc, 0, 0);
    expect(settleFrameMove(doc, [c], { x: 0, y: 0 }, null, items(img), drawOf)).toEqual({ steps: [], refused: false, problem: null });
    expect(listItemNodes(doc)).toHaveLength(1);
  });

  it("a layer released outside its frame becomes a card in place; inside it stays", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const c = card(doc, 0, 0);
    settleFrameMove(doc, [c], { x: 0, y: 0 }, f, items(img), drawOf);
    const fr = getFrame(doc, f)!;
    expect(settleFrameMove(doc, [c], { x: 0, y: 0 }, f, items(img), drawOf).steps).toHaveLength(0);
    ops.moveNodes(doc, [c], fr.width * 2, 0, LOCAL);
    expect(layersOutside(doc, [c], { x: fr.width * 2, y: 0 })).toEqual([c]);
    settleFrameMove(doc, [c], { x: fr.width * 2, y: 0 }, null, items(img), drawOf);
    expect(frameChildren(doc, f)).toHaveLength(0);
    expect(listItemNodes(doc)).toMatchObject([{ id: c, itemId: "img-local", left: fr.width * 2, top: 0, parentId: null, cache: { title: "Lemon" } }]);
  });

  it("text released outside its frame refuses the move with the reason and writes nothing", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const t = addText(doc, { frameId: f, text: "Hi", width: 100, height: 40 }, LOCAL);
    ops.moveNodes(doc, [t], 99999, 0, LOCAL);
    const before = json(doc, t);
    const r = settleFrameMove(doc, [t], { x: 99999, y: 0 }, null, items(), drawOf);
    expect(r.refused).toBe(true);
    expect(r.problem).toMatch(/a text layer has no library item, so it stays in a frame/);
    expect(json(doc, t)).toEqual(before);
  });

  it("a multi-move with one card that cannot join writes no membership at all", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const g = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 5000 }, LOCAL);
    const ok = card(doc, 0, 0);
    const loading = ops.placeItem(doc, { itemId: "not-loaded", itemKind: "image", x: 10, y: 10, cache: { title: "Slow" } }, LOCAL);
    const layer = card(doc, 0, 5000);
    settleFrameMove(doc, [layer], { x: 0, y: 5000 }, g, items(img), drawOf);
    ops.moveNodes(doc, [layer], 0, -5000, LOCAL);
    const r = settleFrameMove(doc, [ok, loading, layer], { x: 0, y: 0 }, f, items(img), drawOf);
    expect(r.refused).toBe(true);
    expect(r.problem).toMatch(/Slow: its library item is still loading/);
    expect(frameChildren(doc, f)).toHaveLength(0);
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([ok, loading].sort());
    expect(frameChildren(doc, g).map((n) => n.id)).toEqual([layer]);
  });

  it("a move that carries a frame never changes membership", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const c = card(doc, 0, 0);
    expect(moveTargetFor(doc, [f, c], { x: 0, y: 0 }, f)).toBeNull();
    expect(settleFrameMove(doc, [f, c], { x: 0, y: 0 }, f, items(img), drawOf)).toEqual({ steps: [], refused: false, problem: null });
    expect(listItemNodes(doc)).toHaveLength(1);
  });

  it("several cards join on top in their prior stack order, not the click order (review W3)", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const bottom = card(doc, 0, 0);
    const top = card(doc, 0, 0);
    settleFrameMove(doc, [top, bottom], { x: 0, y: 0 }, f, items(img), drawOf);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual([bottom, top]);
  });
  it("frame and empty drags need no frame scan; a card drag does (review W5)", () => {
    const doc = createCanvasDoc();
    const f = frameAt0(doc);
    const c = card(doc, 0, 0);
    expect(membershipNodes(doc, [])).toBeNull();
    expect(membershipNodes(doc, [f])).toBeNull();
    expect(membershipNodes(doc, [f, c])).toBeNull();
    expect(membershipNodes(doc, [c])).not.toBeNull();
  });
});
