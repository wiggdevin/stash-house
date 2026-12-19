import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { CARD_LIMITS, cardRows } from "@stash/schema";
import {
  addCard, addCardRow, addText, agentCreateSection, agentOrigin, cardView, createCanvasDoc,
  createFrame, createUndoManager, duplicate, entityProblem, getCard, listCards, listItemNodes,
  membershipUndoProblem, moveBy, remove, removeCardRow, reorder, setCardFields,
  setCardRow, setLocked, updateProblem,
} from "../src/index.ts";
import { arts, cloneDoc, delta, pull, U } from "./helpers.ts";

const rows = (d: Y.Doc, id: string) => cardRows(getCard(d, id)!).map((r) => [r.text, r.done]);
function setup(n: number, clients: [number, number]) {
  const server = createCanvasDoc(); server.clientID = 1;
  const id = addCard(server, { cardKind: "checklist", rows: Array.from({ length: n }, () => ({ text: "Original" })), x: 0, y: 0 }, U);
  return { server, id, a: cloneDoc(server, clients[0]), b: cloneDoc(server, clients[1]) };
}

describe("card ops & validation", () => {
  it("creates, edits, ticks, removes, moves, duplicates, reorders, deletes and validates cards", () => {
    const doc = createCanvasDoc();
    const s = agentCreateSection(doc, { name: "S", x: 0, y: 0 }, U);
    const n = addCard(doc, { cardKind: "note", title: "Idea", body: "Try a grid", parentId: s, x: 100, y: 100 }, U);
    const c = addCard(doc, { cardKind: "checklist", title: "Shoot", rows: [{ text: "lights" }, { text: "lens", done: true }], x: 400, y: 0 }, U);
    expect(getCard(doc, n)).toMatchObject({ cardKind: "note", title: "Idea", body: "Try a grid", left: 100, top: 100 });
    expect(cardView(getCard(doc, c)!).rows.map((r) => [r.text, r.done])).toEqual([["lights", false], ["lens", true]]);
    expect(listCards(doc).map((x) => x.id)).toEqual([n, c]);
    expect(listItemNodes(doc)).toEqual([]);
    expect(updateProblem(createCanvasDoc(), Y.encodeStateAsUpdate(doc))).toBeNull();
    expect(setCardFields(doc, n, { title: "T", body: "B" }, U)).toBe(true);
    expect(setCardFields(doc, n, { title: "T" }, U)).toBe(false);
    const r1 = addCardRow(doc, c, { text: "one" }, U), r2 = addCardRow(doc, c, { text: "two" }, U);
    expect(setCardRow(doc, c, r1, { done: true }, U)).toBe(true);
    expect(setCardRow(doc, c, r2, { text: "TWO" }, U)).toBe(true);
    expect(setCardRow(doc, c, r1, { done: false }, U)).toBe(true);
    expect(removeCardRow(doc, c, r1, U)).toBe(true);
    expect(removeCardRow(doc, c, r1, U)).toBe(false);
    expect(() => addCardRow(doc, n, { text: "x" }, U)).toThrow(/only a checklist/);
    expect(() => setCardFields(doc, c, { body: "x" }, U)).toThrow(/only a note/);
    expect(() => setCardFields(doc, n, { title: "x".repeat(201) }, U)).toThrow();
    expect(() => setCardRow(doc, c, "nope", { done: true }, U)).toThrow(/no row/);
    expect(() => setCardRow(doc, c, "bad id!", { done: true }, U)).toThrow();
    expect(() => addCard(doc, { cardKind: "note", rows: [{ text: "x" }] }, U)).toThrow(/no rows/);
    expect(() => addCard(doc, { cardKind: "checklist", rows: Array.from({ length: CARD_LIMITS.rows + 1 }, () => ({ text: "x" })) }, U)).toThrow(/at most 100 rows/);
    moveBy(doc, [n], 10, 5, U); expect(getCard(doc, n)).toMatchObject({ left: 110, top: 105 });
    const [dupC] = duplicate(doc, [c], U), dr = cardRows(getCard(doc, dupC!)!)[0]!.id;
    expect(arts(doc).get(dupC!)!.get(`row_${dr}`)).toBeInstanceOf(Y.Map);
    setCardRow(doc, dupC!, dr, { done: true }, U);
    expect(updateProblem(createCanvasDoc(), Y.encodeStateAsUpdate(doc))).toBeNull();
    reorder(doc, n, "front", U); expect(listCards(doc).at(-1)?.id).toBe(n);
    setLocked(doc, [n], true, U);
    expect(() => setCardFields(doc, n, { title: "x" }, U)).toThrow(/locked/);
    setLocked(doc, [n], false, U);
    remove(doc, [n, c, dupC!], U);
    expect(listCards(doc)).toEqual([]);
    const base = { id: "k1", type: "canvas-card", name: "Note", orderIndex: "a0", parentId: null, left: 0, top: 0, width: 280, height: 200, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, cardKind: "checklist", title: "" };
    expect(entityProblem("artboards", "k1", base)).toBeNull();
    expect(entityProblem("artboards", "k1", { ...base, orderIndex: "!!" })).toMatch(/orderIndex/);
    expect(entityProblem("artboards", "k1", { ...base, row_a: { text: "", done: false, order: "!!" } })).toMatch(/row_a.order/);
    expect(entityProblem("artboards", "k1", { ...base, junk: "x" })).not.toBeNull();
    const peer = new Y.Doc(), m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({ ...base, parentId: "nowhere" })) m.set(k, v);
    peer.getMap("artboards").set("k1", m);
    expect(updateProblem(createCanvasDoc(), Y.encodeStateAsUpdate(peer))).toMatch(/card's parent must be a section/);
  });
  it("refuses __proto__ and plain-object rows at sync gate, stamps agent createdBy, and supports undo/redo", () => {
    const doc = createCanvasDoc(), id = addCard(doc, { cardKind: "checklist", rows: [{ text: "one" }], x: 0, y: 0 }, U);
    const server = cloneDoc(doc);
    const p1 = cloneDoc(doc); arts(p1).get(id)!.set("__proto__", {});
    expect(updateProblem(server, delta(p1, server))).toMatch(/__proto__/);
    const p2 = cloneDoc(doc), row = cardRows(getCard(doc, id)!)[0]!.id;
    arts(p2).get(id)!.set(`row_${row}`, { text: "one", done: true, order: "a0" });
    expect(updateProblem(server, delta(p2, server))).toMatch(/row_.* is not a shared map/);
    const agent = agentOrigin("chat"), d2 = createCanvasDoc(), ac = addCard(d2, { cardKind: "checklist", title: "A" }, agent);
    expect(getCard(d2, ac)?.createdBy).toBe(agent);
    const um = createUndoManager(d2);
    setCardFields(d2, ac, { title: "Mine" }, U); um.stopCapturing();
    addCardRow(d2, ac, { text: "agent row" }, agent);
    um.undo();
    expect(getCard(d2, ac)?.title).toBe("A");
    expect(rows(d2, ac)).toEqual([["agent row", false]]);
    const d3 = createCanvasDoc(), u3 = createUndoManager(d3);
    const cid = addCard(d3, { cardKind: "checklist", x: 0, y: 0 }, U); u3.stopCapturing();
    const r = addCardRow(d3, cid, { text: "x" }, U); u3.stopCapturing();
    setCardRow(d3, cid, r, { done: true }, U);
    u3.undo(); expect(cardRows(getCard(d3, cid)!)[0]?.done).toBe(false);
    u3.undo(); expect(cardRows(getCard(d3, cid)!)).toEqual([]);
    u3.redo(); u3.redo(); expect(cardRows(getCard(d3, cid)!)[0]?.done).toBe(true);
  });
});

describe("concurrent checklist rows, row caps, order rebalancing & peer-safe undo", () => {
  it.each([[2, 3], [3, 2]] as [number, number][])("merges tick + text edit & delete vs edit across delivery orders (clients %j)", (c1, c2) => {
    for (const aFirst of [true, false]) {
      const { server, id, a, b } = setup(1, [c1, c2]);
      const row = cardRows(getCard(a, id)!)[0]!.id, ua = createUndoManager(a), ub = createUndoManager(b);
      setCardRow(a, id, row, { text: "Edited" }, U);
      setCardRow(b, id, row, { done: true }, U);
      for (const u of aFirst ? [delta(a, server), delta(b, server)] : [delta(b, server), delta(a, server)]) {
        expect(updateProblem(server, u)).toBeNull(); Y.applyUpdate(server, u);
      }
      pull(a, server); pull(b, server);
      for (const d of [server, a, b]) expect(rows(d, id)).toEqual([["Edited", true]]);
      expect(membershipUndoProblem(a, ua, "undo")).toBeNull(); ua.undo(); expect(rows(a, id)).toEqual([["Original", true]]);
      pull(b, a);
      expect(membershipUndoProblem(b, ub, "undo")).toBeNull(); ub.undo(); expect(rows(b, id)).toEqual([["Original", false]]);
      const s2 = setup(2, [c1, c2]);
      const [r1, keep] = cardRows(getCard(s2.a, s2.id)!).map((r) => r.id), u2 = createUndoManager(s2.a);
      removeCardRow(s2.a, s2.id, r1!, U); setCardRow(s2.b, s2.id, r1!, { text: "Edited" }, U);
      for (const u of aFirst ? [delta(s2.a, s2.server), delta(s2.b, s2.server)] : [delta(s2.b, s2.server), delta(s2.a, s2.server)]) {
        expect(updateProblem(s2.server, u)).toBeNull(); Y.applyUpdate(s2.server, u);
      }
      pull(s2.a, s2.server); pull(s2.b, s2.server);
      for (const d of [s2.server, s2.a, s2.b]) expect(cardRows(getCard(d, s2.id)!).map((r) => r.id)).toEqual([keep]);
      u2.undo();
      expect(cardRows(getCard(s2.a, s2.id)!).map((r) => r.id)).toEqual([r1, keep]);
      expect(updateProblem(s2.server, delta(s2.a, s2.server))).toBeNull();
    }
  });
  it("merges 99+2 rows to 101, keeps editing, blocks adding past 100, and rebalances 200-char order keys", () => {
    const { server, id, a, b } = setup(99, [2, 3]);
    const note = addCard(server, { cardKind: "note", x: 600, y: 0 }, U);
    pull(b, server);
    addCardRow(a, id, { text: "A" }, U); addCardRow(b, id, { text: "B" }, U);
    setCardFields(b, note, { body: "B's offline note" }, U);
    for (const u of [delta(a, server), delta(b, server)]) { expect(updateProblem(server, u)).toBeNull(); Y.applyUpdate(server, u); }
    expect(getCard(server, note)?.body).toBe("B's offline note");
    expect(cardRows(getCard(server, id)!)).toHaveLength(101);
    const last = cardRows(getCard(server, id)!).at(-1)!.id;
    expect(setCardRow(server, id, last, { done: true, text: "ticked" }, U)).toBe(true);
    expect(setCardFields(server, id, { title: "Over" }, U)).toBe(true);
    expect(() => addCardRow(server, id, { text: "102" }, U)).toThrow(/already has 100 rows/);
    expect(removeCardRow(server, id, last, U)).toBe(true);
    expect(() => addCardRow(server, id, { text: "101" }, U)).toThrow(/already has 100 rows/);
    const d = createCanvasDoc(), c = addCard(d, { cardKind: "checklist", rows: [{ text: "first" }, { text: "second" }], x: 0, y: 0 }, U);
    const [r1, r2] = cardRows(getCard(d, c)!).map((r) => r.id), peer = cloneDoc(d);
    (arts(d).get(c)!.get(`row_${r2}`) as Y.Map<unknown>).set("order", "z".repeat(200));
    const srv = createCanvasDoc();
    expect(updateProblem(srv, Y.encodeStateAsUpdate(d))).toBeNull();
    Y.applyUpdate(srv, Y.encodeStateAsUpdate(d));
    const r3 = addCardRow(srv, c, { text: "third" }, U);
    const after = cardRows(getCard(srv, c)!);
    expect(after.map((r) => r.id)).toEqual([r1, r2, r3]);
    expect(after.every((r) => r.order.length < 10)).toBe(true);
    expect(updateProblem(peer, Y.encodeStateAsUpdate(srv))).toBeNull();
  });
  it("refuses undoing card/row/frame creation after peer content edit, but allows after peer move or own edits", () => {
    const a = createCanvasDoc(), ua = createUndoManager(a);
    const f = createFrame(a, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U); ua.stopCapturing();
    const b = cloneDoc(a); addText(b, { frameId: f, width: 100, height: 40, text: "peer" }, U); pull(a, b);
    expect(membershipUndoProblem(a, ua, "undo")).not.toBeNull();
    for (const editPeer of [
      (d: Y.Doc, id: string) => addCardRow(d, id, { text: "Peer" }, U),
      (d: Y.Doc, id: string) => setCardFields(d, id, { title: "Theirs" }, U),
    ]) {
      const d = createCanvasDoc(), um = createUndoManager(d);
      const id = addCard(d, { cardKind: "checklist", x: 0, y: 0 }, U); um.stopCapturing();
      const p = cloneDoc(d); editPeer(p, id); pull(d, p);
      expect(membershipUndoProblem(d, um, "undo")).toMatch(/someone else changed this card/);
    }
    for (const make of [(d: Y.Doc) => createFrame(d, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U), (d: Y.Doc) => addCard(d, { cardKind: "note", title: "m", x: 0, y: 0 }, U)]) {
      const d = createCanvasDoc(), um = createUndoManager(d), id = make(d); um.stopCapturing();
      const p = cloneDoc(d); moveBy(p, [id], 50, 0, U); pull(d, p);
      expect(membershipUndoProblem(d, um, "undo")).toBeNull();
    }
    const d = createCanvasDoc(), id = addCard(d, { cardKind: "checklist", x: 0, y: 0 }, U), um = createUndoManager(d);
    const r = addCardRow(d, id, { text: "mine" }, U); um.stopCapturing();
    const p = cloneDoc(d); setCardRow(p, id, r, { done: true }, U); pull(d, p);
    expect(membershipUndoProblem(d, um, "undo")).toMatch(/someone else changed this row/);
  });
});
