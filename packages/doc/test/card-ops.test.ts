/** W3 cards slice 1: note and checklist card ops, the sync check, and how existing ops treat a card. */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { cardRows } from "@stash/schema";
import {
  addCard,
  addCardRow,
  agentCreateSection,
  agentOrigin,
  cardView,
  createCanvasDoc,
  createUndoManager,
  duplicate,
  entityProblem,
  getCard,
  listCards,
  listItemNodes,
  LOCAL,
  moveBy,
  remove,
  removeCardRow,
  reorder,
  setCardFields,
  setCardRow,
  setLocked,
  updateProblem,
} from "../src/index.ts";

const sync = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

describe("card ops", () => {
  it("refuses a card with a __proto__ key in its shared map", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", x: 0, y: 0 }, LOCAL);
    const server = createCanvasDoc();
    sync(doc, server);
    const card = doc.getMap("artboards").get(id) as Y.Map<unknown>;
    card.set("__proto__", {});
    const update = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(server));
    expect(updateProblem(server, update)).toEqual(expect.stringContaining("__proto__"));
  });

  it("adds a note and a checklist that pass the sync check", () => {
    const doc = createCanvasDoc();
    const n = addCard(doc, { cardKind: "note", title: "Idea", body: "Try a grid", x: 0, y: 0 }, LOCAL);
    const c = addCard(doc, { cardKind: "checklist", title: "Shoot", rows: [{ text: "lights" }, { text: "lens", done: true }] }, LOCAL);
    expect(getCard(doc, n)).toMatchObject({ cardKind: "note", title: "Idea", body: "Try a grid", left: 0, top: 0 });
    expect(cardView(getCard(doc, c)!).rows.map((r) => [r.text, r.done])).toEqual([["lights", false], ["lens", true]]);
    expect(listCards(doc).map((x) => x.id)).toEqual([n, c]);
    expect(listItemNodes(doc)).toEqual([]);
    for (const id of [n, c]) expect(entityProblem("artboards", id, doc.getMap("artboards").get(id) instanceof Y.Map ? (doc.getMap("artboards").get(id) as Y.Map<unknown>).toJSON() : null)).toBeNull();
    // A fresh peer receiving the whole doc passes the gate.
    const server = createCanvasDoc();
    expect(updateProblem(server, Y.encodeStateAsUpdate(doc))).toBeNull();
  });

  it("edits title, body and rows; ticks, unticks and removes a row", () => {
    const doc = createCanvasDoc();
    const n = addCard(doc, { cardKind: "note", x: 0, y: 0 }, LOCAL);
    expect(setCardFields(doc, n, { title: "T", body: "B" }, LOCAL)).toBe(true);
    expect(setCardFields(doc, n, { title: "T" }, LOCAL)).toBe(false);
    expect(getCard(doc, n)).toMatchObject({ title: "T", body: "B" });

    const c = addCard(doc, { cardKind: "checklist", x: 400, y: 0 }, LOCAL);
    const r1 = addCardRow(doc, c, { text: "one" }, LOCAL);
    const r2 = addCardRow(doc, c, { text: "two" }, LOCAL);
    expect(setCardRow(doc, c, r1, { done: true }, LOCAL)).toBe(true);
    expect(setCardRow(doc, c, r2, { text: "TWO" }, LOCAL)).toBe(true);
    expect(cardRows(getCard(doc, c)!).map((r) => [r.id, r.text, r.done])).toEqual([[r1, "one", true], [r2, "TWO", false]]);
    expect(setCardRow(doc, c, r1, { done: false }, LOCAL)).toBe(true);
    expect(removeCardRow(doc, c, r1, LOCAL)).toBe(true);
    expect(removeCardRow(doc, c, r1, LOCAL)).toBe(false);
    expect(cardRows(getCard(doc, c)!).map((r) => r.id)).toEqual([r2]);
  });

  it("refuses wrong-kind edits, bad sizes and edits on a locked card", () => {
    const doc = createCanvasDoc();
    const n = addCard(doc, { cardKind: "note", x: 0, y: 0 }, LOCAL);
    const c = addCard(doc, { cardKind: "checklist", x: 400, y: 0 }, LOCAL);
    expect(() => addCardRow(doc, n, { text: "x" }, LOCAL)).toThrow(/only a checklist/);
    expect(() => setCardFields(doc, c, { body: "x" }, LOCAL)).toThrow(/only a note/);
    expect(() => setCardFields(doc, n, { title: "x".repeat(201) }, LOCAL)).toThrow();
    expect(() => setCardRow(doc, c, "nope", { done: true }, LOCAL)).toThrow(/no row/);
    expect(() => setCardRow(doc, c, "bad id!", { done: true }, LOCAL)).toThrow();
    expect(() => addCard(doc, { cardKind: "note", rows: [{ text: "x" }] }, LOCAL)).toThrow(/no rows/);
    setLocked(doc, [n], true, LOCAL);
    expect(() => setCardFields(doc, n, { title: "x" }, LOCAL)).toThrow(/locked/);
  });

  it("stamps createdBy for an agent, and agent edits are not in the person's undo", () => {
    const doc = createCanvasDoc();
    const agent = agentOrigin("chat");
    const id = addCard(doc, { cardKind: "checklist", title: "A" }, agent);
    expect(getCard(doc, id)?.createdBy).toBe(agent);
    const um = createUndoManager(doc);
    setCardFields(doc, id, { title: "Mine" }, LOCAL);
    um.stopCapturing();
    addCardRow(doc, id, { text: "agent row" }, agent);
    um.undo();
    expect(getCard(doc, id)?.title).toBe("A");
    expect(cardRows(getCard(doc, id)!).map((r) => r.text)).toEqual(["agent row"]);
  });

  it("undo and redo a person's card edits", () => {
    const doc = createCanvasDoc();
    const um = createUndoManager(doc);
    const id = addCard(doc, { cardKind: "checklist", x: 0, y: 0 }, LOCAL);
    um.stopCapturing();
    const r = addCardRow(doc, id, { text: "x" }, LOCAL);
    um.stopCapturing();
    setCardRow(doc, id, r, { done: true }, LOCAL);
    um.undo();
    expect(cardRows(getCard(doc, id)!)[0]?.done).toBe(false);
    um.undo();
    expect(cardRows(getCard(doc, id)!)).toEqual([]);
    um.redo();
    um.redo();
    expect(cardRows(getCard(doc, id)!)[0]?.done).toBe(true);
  });

  it("two peers: one ticks a row while the other adds a row; both survive", () => {
    const a = createCanvasDoc();
    const id = addCard(a, { cardKind: "checklist", rows: [{ text: "one" }], x: 0, y: 0 }, LOCAL);
    const b = createCanvasDoc();
    sync(a, b);
    const r1 = cardRows(getCard(a, id)!)[0]!.id;
    setCardRow(a, id, r1, { done: true }, LOCAL);
    addCardRow(b, id, { text: "two" }, LOCAL);
    sync(a, b);
    sync(b, a);
    for (const d of [a, b]) expect(cardRows(getCard(d, id)!).map((r) => [r.text, r.done])).toEqual([["one", true], ["two", false]]);
  });

  it("works with move, duplicate, reorder, a section parent and delete", () => {
    const doc = createCanvasDoc();
    const s = agentCreateSection(doc, { name: "S", x: 0, y: 0 }, LOCAL);
    const id = addCard(doc, { cardKind: "note", title: "In section", parentId: s, x: 100, y: 100 }, LOCAL);
    const other = addCard(doc, { cardKind: "note", x: 900, y: 100 }, LOCAL);
    moveBy(doc, [id], 10, 5, LOCAL);
    expect(getCard(doc, id)).toMatchObject({ left: 110, top: 105 });
    const [copy] = duplicate(doc, [id], LOCAL);
    expect(getCard(doc, copy!)).toMatchObject({ title: "In section", cardKind: "note" });
    reorder(doc, id, "front", LOCAL);
    expect(listCards(doc).at(-1)?.id).toBe(id);
    remove(doc, [id, other], LOCAL);
    expect(getCard(doc, id)).toBeNull();
  });
});

describe("cards in validate.ts", () => {
  const base = {
    id: "k1", type: "canvas-card", name: "Note", orderIndex: "a0", parentId: null, left: 0, top: 0, width: 280, height: 200,
    scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, cardKind: "checklist", title: "",
  };
  it("refuses a bad card, a bad row order and a parent that is not a section", () => {
    expect(entityProblem("artboards", "k1", base)).toBeNull();
    expect(entityProblem("artboards", "k1", { ...base, orderIndex: "!!" })).toMatch(/orderIndex/);
    expect(entityProblem("artboards", "k1", { ...base, row_a: { text: "", done: false, order: "!!" } })).toMatch(/row_a.order/);
    expect(entityProblem("artboards", "k1", { ...base, junk: "x" })).not.toBeNull();
    const server = createCanvasDoc();
    const peer = new Y.Doc();
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({ ...base, parentId: "nowhere" })) m.set(k, v);
    peer.getMap("artboards").set("k1", m);
    expect(updateProblem(server, Y.encodeStateAsUpdate(peer))).toMatch(/card's parent must be a section/);
  });
});
