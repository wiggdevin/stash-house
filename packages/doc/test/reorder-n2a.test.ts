/**
 * N2a: top-level stack order and lock for cards and frames. Cards, frames and pinned panels draw as separate bands
 * (CanvasHost renders every frame, then every card, then every panel), so a step forward or backward passes the next
 * node of the same band, not a frame layer or a frame sitting between two cards in key order.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addText, agentCreateSection, agentOrigin, agentPlaceItem, LOCAL, createCanvasDoc, createFrame, createUndoManager, get, listFrames, loadSnapshot, ops, removeOwnNodes, reorder, setLocked, setParent, topLevel } from "../src/index.ts";

const U = "local-user" as const;
const card = (doc: Y.Doc, x = 0) => ops.placeItem(doc, { itemId: `img-${x}`, itemKind: "image", x, y: 0 }, U);
const frame = (doc: Y.Doc, x = 0) => createFrame(doc, { makeType: "ad", presetId: "ad-square", x, y: 0 }, U);
const cards = (doc: Y.Doc) => ops.listItemNodes(doc).map((n) => n.id);
const frames = (doc: Y.Doc) => listFrames(doc).map((f) => f.id);
const key = (doc: Y.Doc, id: string) => get<{ orderIndex: string }>(doc, "artboards", id)!.orderIndex;

describe("reorder on the open canvas (N2a)", () => {
  it("steps a card past the next card, not past a frame or a frame layer between them in key order", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0);
    const f = frame(doc, 2000);
    addText(doc, { frameId: f, text: "between", width: 100, height: 40 }, U);
    const b = card(doc, 400);
    expect(cards(doc)).toEqual([a, b]);
    reorder(doc, a, "forward", U);
    expect(cards(doc)).toEqual([b, a]);
    reorder(doc, a, "backward", U);
    expect(cards(doc)).toEqual([a, b]);
  });

  it("front, back, forward and backward for cards", () => {
    const doc = createCanvasDoc();
    const [a, b, c] = [card(doc, 0), card(doc, 100), card(doc, 200)];
    reorder(doc, a, "front", U);
    expect(cards(doc)).toEqual([b, c, a]);
    reorder(doc, a, "back", U);
    expect(cards(doc)).toEqual([a, b, c]);
    reorder(doc, c, "backward", U);
    expect(cards(doc)).toEqual([a, c, b]);
    reorder(doc, a, "forward", U);
    expect(cards(doc)).toEqual([c, a, b]);
  });

  it("front, back, forward and backward for frames, past cards between them", () => {
    const doc = createCanvasDoc();
    const f1 = frame(doc, 0);
    card(doc, 5000);
    const f2 = frame(doc, 2000);
    card(doc, 6000);
    const f3 = frame(doc, 4000);
    reorder(doc, f1, "forward", U);
    expect(frames(doc)).toEqual([f2, f1, f3]);
    reorder(doc, f3, "back", U);
    expect(frames(doc)).toEqual([f3, f2, f1]);
    reorder(doc, f3, "front", U);
    expect(frames(doc)).toEqual([f2, f1, f3]);
    reorder(doc, f2, "forward", U);
    expect(frames(doc)).toEqual([f1, f2, f3]);
    reorder(doc, f3, "backward", U);
    expect(frames(doc)).toEqual([f1, f3, f2]);
  });

  it("a frame reorder keeps its layers' own order", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0);
    const t1 = addText(doc, { frameId: f, text: "one", width: 100, height: 40 }, U);
    const t2 = addText(doc, { frameId: f, text: "two", width: 100, height: 40 }, U);
    frame(doc, 3000);
    reorder(doc, f, "front", U);
    const kids = [...doc.getMap<Y.Map<unknown>>("artboards").values()]
      .map((m) => m.toJSON() as { id: string; parentId: string; orderIndex: string })
      .filter((n) => n.parentId === f)
      .sort((x, y) => (x.orderIndex < y.orderIndex ? -1 : 1))
      .map((n) => n.id);
    expect(kids).toEqual([t1, t2]);
  });

  it("an end-of-stack step writes nothing", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0), card(doc, 100)];
    const before = key(doc, b);
    let writes = 0;
    doc.on("afterTransaction", (t: Y.Transaction) => void (t.changed.size && writes++));
    reorder(doc, b, "front", U);
    reorder(doc, b, "forward", U);
    reorder(doc, a, "back", U);
    reorder(doc, a, "backward", U);
    expect(writes).toBe(0);
    expect(key(doc, b)).toBe(before);
  });

  it("a locked card or frame does not reorder, as a locked layer does not (ruling 4)", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0), card(doc, 100)];
    const [f1, f2] = [frame(doc, 0), frame(doc, 3000)];
    setLocked(doc, [a, f1], true, U);
    expect(() => reorder(doc, a, "front", U)).toThrow(/locked/);
    expect(() => reorder(doc, f1, "front", U)).toThrow(/locked/);
    expect(cards(doc)).toEqual([a, b]);
    expect(frames(doc)).toEqual([f1, f2]);
    // An unlocked neighbour still moves past a locked one.
    reorder(doc, b, "back", U);
    expect(cards(doc)).toEqual([b, a]);
  });

  it("refuses a frame layer (reorderInFrame owns those)", () => {
    const doc = createCanvasDoc();
    const f = frame(doc, 0);
    const t = addText(doc, { frameId: f, text: "x", width: 100, height: 40 }, U);
    expect(() => reorder(doc, t, "front", U)).toThrow(/frame layer/);
  });

  it("a tie across bands next to the step's anchor still lands the card one step on", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0);
    const f = frame(doc, 2000);
    const b = card(doc, 400);
    const c = card(doc, 800);
    // Two offline peers minted the same key for the frame and card c. Which of the two sorts first depends on their
    // ids, so the step either mints between b and c or rewrites the stack; both must land a between b and c.
    doc.transact(() => (doc.getMap("artboards").get(f) as Y.Map<unknown>).set("orderIndex", key(doc, c)), U);
    reorder(doc, a, "forward", U);
    expect(cards(doc)).toEqual([b, a, c]);
    expect(frames(doc)).toEqual([f]);
  });

  it("a tie inside the band rewrites every top-level key, layers and frames included, keeping their relative order", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0);
    const f = frame(doc, 2000);
    const t1 = addText(doc, { frameId: f, text: "one", width: 100, height: 40 }, U);
    const t2 = addText(doc, { frameId: f, text: "two", width: 100, height: 40 }, U);
    const b = card(doc, 400);
    const c = card(doc, 800);
    doc.transact(() => (doc.getMap("artboards").get(c) as Y.Map<unknown>).set("orderIndex", key(doc, b)), U);
    reorder(doc, a, "forward", U);
    expect(cards(doc)[1]).toBe(a);
    const keys = topLevel(doc).map((n) => n.orderIndex);
    expect(new Set(keys).size).toBe(keys.length);
    expect(key(doc, t1) < key(doc, t2)).toBe(true);
    expect(frames(doc)).toEqual([f]);
  });

  it("lock and each reorder are one undo step that undo restores", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0), card(doc, 100)];
    const um = createUndoManager(doc, U);
    reorder(doc, a, "front", U);
    expect(cards(doc)).toEqual([b, a]);
    um.undo();
    expect(cards(doc)).toEqual([a, b]);
    um.stopCapturing();
    setLocked(doc, [a], true, U);
    expect(get<{ locked: boolean }>(doc, "artboards", a)!.locked).toBe(true);
    um.undo();
    expect(get<{ locked: boolean }>(doc, "artboards", a)!.locked).toBe(false);
  });
});

describe("N2a review fix batch 1", () => {
  it("W1: a neighbour without an orderIndex (legacy snapshot) forces the whole-stack rewrite, in the shown order", () => {
    const seed = createCanvasDoc();
    const ids = [card(seed, 0), card(seed, 400), card(seed, 800)];
    const doc = createCanvasDoc();
    loadSnapshot(doc, { artboards: Object.fromEntries(["a", "b", "c"].map((id, i) => [id, { ...get<object>(seed, "artboards", ids[i]!)!, id }])) });
    (doc.getMap("artboards").get("b") as Y.Map<unknown>).delete("orderIndex");
    expect(cards(doc)).toEqual(["a", "b", "c"]);
    reorder(doc, "a", "forward", U);
    expect(cards(doc)).toEqual(["b", "a", "c"]);
    const keys = cards(doc).map((id) => key(doc, id));
    expect(keys.every((k) => typeof k === "string" && k.length > 0)).toBe(true);
    expect([...keys].sort()).toEqual(keys);
    expect(new Set(keys).size).toBe(3);
  });

  it("W1: no neighbour at an end is an open end, not a broken key (one write, no rewrite)", () => {
    const doc = createCanvasDoc();
    const [a, b] = [card(doc, 0), card(doc, 400)];
    const kb = key(doc, b);
    reorder(doc, a, "front", U);
    expect(cards(doc)).toEqual([b, a]);
    expect(key(doc, b)).toBe(kb);
  });

  it("B1: setDisplay refuses a locked card in both directions and writes nothing", () => {
    const doc = createCanvasDoc();
    const a = card(doc, 0);
    const shape = () => { const n = ops.listItemNodes(doc)[0]!; return [n.display, n.width, n.height]; };
    setLocked(doc, [a], true, U);
    const before = shape();
    expect(() => ops.setDisplay(doc, a, "sheet", U)).toThrow(`${a} is locked`);
    expect(shape()).toEqual(before);
    setLocked(doc, [a], false, U);
    ops.setDisplay(doc, a, "sheet", U);
    setLocked(doc, [a], true, U);
    const sheet = shape();
    expect(() => ops.setDisplay(doc, a, "card", U)).toThrow(`${a} is locked`);
    expect(shape()).toEqual(sheet);
  });

  it("B4: deleting a card with a locked attached part keeps both; unlocked, the part goes with it", () => {
    const doc = createCanvasDoc();
    const kit = ops.placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: 0, y: 0, parts: ["palette"] }, U);
    const [p] = ops.explode(doc, kit, U);
    setLocked(doc, [p!], true, U);
    ops.deleteNodes(doc, [kit], U);
    expect(cards(doc).sort()).toEqual([kit, p].sort());
    setLocked(doc, [p!], false, U);
    ops.deleteNodes(doc, [kit], U);
    expect(cards(doc)).toEqual([]);
  });

  it("B4: the agent's remove_nodes refuses its own card with a locked part and reports it as refused", () => {
    const doc = createCanvasDoc();
    const agent = agentOrigin("test");
    const kit = agentPlaceItem(doc, { itemId: "kit", itemKind: "design-kit", parts: ["palette"] }, agent);
    const [p] = ops.explode(doc, kit, U);
    setLocked(doc, [p!], true, U);
    expect(removeOwnNodes(doc, [kit], agent)).toEqual({ removed: [], refused: [kit], cascaded: [] });
    expect(cards(doc).sort()).toEqual([kit, p].sort());
    setLocked(doc, [p!], false, U);
    expect(removeOwnNodes(doc, [kit], agent)).toEqual({ removed: [kit], refused: [], cascaded: [p] });
    expect(cards(doc)).toEqual([]);
  });
});

describe("N2a fix batch 2: a section holding a locked part is not a kit (review BLOCK 1)", () => {
  const setup = () => {
    const d = createCanvasDoc();
    const origin = agentOrigin("chat");
    const kit = agentPlaceItem(d, { itemId: "kit", itemKind: "design-kit", parts: ["palette"] }, origin);
    const [part] = ops.explode(d, kit, origin);
    // Groups refuse an attached part since 2026-12-12; setParent (and canvases saved before) can still make this state.
    const section = agentCreateSection(d, { name: "Keep" }, origin);
    setParent(d, [part!], section, origin);
    setLocked(d, [part!], true, LOCAL);
    return { d, origin, kit, part: part!, section };
  };

  it("deleteNodes dissolves the section; the locked member stays, locked, with no parent", () => {
    const { d, kit, part, section } = setup();
    ops.deleteNodes(d, [section], LOCAL);
    expect(d.getMap("sections").has(section)).toBe(false);
    expect(get<{ parentId: string | null; locked: boolean }>(d, "artboards", part)).toMatchObject({ parentId: null, locked: true });
    expect(d.getMap("artboards").has(kit)).toBe(true);
  });

  it("the agent removes its own section again; the locked member stays", () => {
    const { d, origin, part, section } = setup();
    const receipt = removeOwnNodes(d, [section], origin);
    expect(receipt.removed).toEqual([section]);
    expect(receipt.refused).toEqual([]);
    expect(d.getMap("sections").has(section)).toBe(false);
    expect(get<{ locked: boolean }>(d, "artboards", part)?.locked).toBe(true);
  });

  it("a kit with a locked attached part is still refused, by the doc op and the agent (B4 stays)", () => {
    const d = createCanvasDoc();
    const origin = agentOrigin("chat");
    const kit = agentPlaceItem(d, { itemId: "kit", itemKind: "design-kit", parts: ["palette"] }, origin);
    const [part] = ops.explode(d, kit, origin);
    setLocked(d, [part!], true, LOCAL);
    ops.deleteNodes(d, [kit], LOCAL);
    expect(d.getMap("artboards").has(kit)).toBe(true);
    expect(removeOwnNodes(d, [kit], origin)).toMatchObject({ removed: [], refused: [kit] });
    expect(d.getMap("artboards").has(part!)).toBe(true);
  });
});
