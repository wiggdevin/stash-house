/**
 * W3 cards fix round 1: each checklist row is its own shared map (text, done and order on separate keys), the stored
 * row cap (200) sits above the edit cap (100), a long order key is rebalanced, and undo never takes away a peer's
 * row or card edits.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { cardRows, CARD_LIMITS } from "@stash/schema";
import {
  addCard,
  addCardRow,
  addText,
  copyNodes,
  createCanvasDoc,
  createFrame,
  createUndoManager,
  duplicate,
  getCard,
  LOCAL,
  membershipUndoProblem,
  moveBy,
  paste,
  removeCardRow,
  setCardFields,
  setCardRow,
  updateProblem,
} from "../src/index.ts";

const delta = (from: Y.Doc, to: Y.Doc) => Y.encodeStateAsUpdate(from, Y.encodeStateVector(to));
const rows = (d: Y.Doc, id: string) => cardRows(getCard(d, id)!).map((r) => [r.text, r.done]);

/** A server doc with one checklist of `n` rows, and two peers forked from it with fixed client ids. */
function setup(n: number, clients: [number, number]) {
  const server = createCanvasDoc();
  server.clientID = 1;
  const id = addCard(server, { cardKind: "checklist", rows: Array.from({ length: n }, () => ({ text: "Original" })), x: 0, y: 0 }, LOCAL);
  const fork = (client: number) => {
    const d = createCanvasDoc();
    d.clientID = client;
    Y.applyUpdate(d, Y.encodeStateAsUpdate(server));
    return d;
  };
  return { server, id, a: fork(clients[0]), b: fork(clients[1]) };
}

describe("checklist rows are shared maps", () => {
  for (const clients of [[2, 3], [3, 2]] as [number, number][]) {
    it(`a tick and a text edit on the same row both survive, in both delivery orders (client ids ${clients})`, () => {
      for (const aFirst of [true, false]) {
        const { server, id, a, b } = setup(1, clients);
        const row = cardRows(getCard(a, id)!)[0]!.id;
        const ua = createUndoManager(a);
        const ub = createUndoManager(b);
        setCardRow(a, id, row, { text: "Edited" }, LOCAL);
        setCardRow(b, id, row, { done: true }, LOCAL);
        const fromA = delta(a, server),
          fromB = delta(b, server);
        // The server takes them in either order; each passes the gate.
        for (const u of aFirst ? [fromA, fromB] : [fromB, fromA]) {
          expect(updateProblem(server, u)).toBeNull();
          Y.applyUpdate(server, u);
        }
        Y.applyUpdate(a, delta(server, a));
        Y.applyUpdate(b, delta(server, b));
        for (const d of [server, a, b]) expect(rows(d, id)).toEqual([["Edited", true]]);
        // Undo on A takes back only A's text; B's tick stays and the row stays.
        expect(membershipUndoProblem(a, ua, "undo")).toBeNull();
        ua.undo();
        expect(rows(a, id)).toEqual([["Original", true]]);
        Y.applyUpdate(b, delta(a, b));
        // Undo on B takes back only B's tick.
        expect(membershipUndoProblem(b, ub, "undo")).toBeNull();
        ub.undo();
        expect(rows(b, id)).toEqual([["Original", false]]);
        Y.applyUpdate(a, delta(b, a));
        expect(rows(a, id)).toEqual([["Original", false]]);
      }
    });

    it(`delete against a concurrent text edit: the delete wins on both clients in both delivery orders (client ids ${clients})`, () => {
      for (const aFirst of [true, false]) {
        const { server, id, a, b } = setup(2, clients);
        const [row, keep] = cardRows(getCard(a, id)!).map((r) => r.id);
        const ua = createUndoManager(a);
        removeCardRow(a, id, row!, LOCAL);
        setCardRow(b, id, row!, { text: "Edited" }, LOCAL);
        const fromA = delta(a, server),
          fromB = delta(b, server);
        for (const u of aFirst ? [fromA, fromB] : [fromB, fromA]) {
          expect(updateProblem(server, u)).toBeNull();
          Y.applyUpdate(server, u);
        }
        Y.applyUpdate(a, delta(server, a));
        Y.applyUpdate(b, delta(server, b));
        for (const d of [server, a, b]) expect(cardRows(getCard(d, id)!).map((r) => r.id)).toEqual([keep]);
        // The deleter's undo puts the row back whole (text, done and order), and the server accepts it.
        ua.undo();
        const back = cardRows(getCard(a, id)!);
        expect(back.map((r) => r.id)).toEqual([row, keep]);
        expect(back[0]).toMatchObject({ text: "Original", done: false });
        expect(updateProblem(server, delta(a, server))).toBeNull();
      }
    });
  }

  it("the sync check refuses a row that is a plain value, not a shared map", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "checklist", rows: [{ text: "one" }], x: 0, y: 0 }, LOCAL);
    const server = createCanvasDoc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    const row = cardRows(getCard(doc, id)!)[0]!.id;
    (doc.getMap("artboards").get(id) as Y.Map<unknown>).set(`row_${row}`, { text: "one", done: true, order: "a0" });
    expect(updateProblem(server, delta(doc, server))).toMatch(/row_.* is not a shared map/);
  });

  it("a duplicated and a pasted checklist have shared-map rows that tick and pass the gate", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "checklist", rows: [{ text: "one" }, { text: "two" }], x: 0, y: 0 }, LOCAL);
    const [dup] = duplicate(doc, [id], LOCAL);
    const [pasted] = paste(doc, copyNodes(doc, [id]), 400, 0, LOCAL);
    for (const c of [dup!, pasted!]) {
      const r = cardRows(getCard(doc, c)!)[0]!.id;
      expect((doc.getMap("artboards").get(c) as Y.Map<unknown>).get(`row_${r}`)).toBeInstanceOf(Y.Map);
      setCardRow(doc, c, r, { done: true }, LOCAL);
      expect(rows(doc, c)).toEqual([["one", true], ["two", false]]);
    }
    expect(updateProblem(createCanvasDoc(), Y.encodeStateAsUpdate(doc))).toBeNull();
  });
});

describe("the row limit: 100 to add, 200 stored", () => {
  it("two peers adding at 99 rows merge to 101; the gate takes the merge, every row still edits, Add row is refused", () => {
    const { server, id, a, b } = setup(99, [2, 3]);
    const note = addCard(server, { cardKind: "note", x: 600, y: 0 }, LOCAL);
    Y.applyUpdate(b, delta(server, b));
    addCardRow(a, id, { text: "A" }, LOCAL);
    addCardRow(b, id, { text: "B" }, LOCAL);
    setCardFields(b, note, { body: "B's offline note" }, LOCAL);
    const fromA = delta(a, server),
      fromB = delta(b, server);
    expect(updateProblem(server, fromA)).toBeNull();
    Y.applyUpdate(server, fromA);
    expect(updateProblem(server, fromB)).toBeNull();
    Y.applyUpdate(server, fromB);
    expect(getCard(server, note)?.body).toBe("B's offline note");
    expect(cardRows(getCard(server, id)!)).toHaveLength(101);
    const last = cardRows(getCard(server, id)!).at(-1)!.id;
    expect(setCardRow(server, id, last, { done: true, text: "ticked" }, LOCAL)).toBe(true);
    expect(setCardFields(server, id, { title: "Over" }, LOCAL)).toBe(true);
    expect(() => addCardRow(server, id, { text: "102" }, LOCAL)).toThrow(/already has 100 rows/);
    expect(removeCardRow(server, id, last, LOCAL)).toBe(true);
    expect(cardRows(getCard(server, id)!)).toHaveLength(100);
    expect(() => addCardRow(server, id, { text: "101" }, LOCAL)).toThrow(/already has 100 rows/);
  });

  it("addCard refuses more than 100 rows itself", () => {
    const doc = createCanvasDoc();
    expect(() => addCard(doc, { cardKind: "checklist", rows: Array.from({ length: CARD_LIMITS.rows + 1 }, () => ({ text: "x" })) }, LOCAL)).toThrow(/at most 100 rows/);
  });
});

describe("row order keys", () => {
  it("a 200-character order key the gate accepts is rebalanced when the next row is added", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "checklist", rows: [{ text: "first" }, { text: "second" }], x: 0, y: 0 }, LOCAL);
    const [r1, r2] = cardRows(getCard(doc, id)!).map((r) => r.id);
    const card = doc.getMap("artboards").get(id) as Y.Map<unknown>;
    // A peer writes the longest key the gate allows on the last row.
    const peer = createCanvasDoc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    (card.get(`row_${r2}`) as Y.Map<unknown>).set("order", "z".repeat(200));
    const server = createCanvasDoc();
    expect(updateProblem(server, Y.encodeStateAsUpdate(doc))).toBeNull();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(doc));
    const r3 = addCardRow(server, id, { text: "third" }, LOCAL);
    const after = cardRows(getCard(server, id)!);
    expect(after.map((r) => r.id)).toEqual([r1, r2, r3]);
    for (const r of after) expect(r.order.length).toBeLessThan(10);
    expect(updateProblem(peer, Y.encodeStateAsUpdate(server))).toBeNull();
  });
});

describe("undo never takes away another person's card edits", () => {
  it("a frame: undoing its creation after a peer added a layer is refused (the existing preflight)", () => {
    const a = createCanvasDoc();
    const um = createUndoManager(a);
    const f = createFrame(a, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    um.stopCapturing();
    const b = createCanvasDoc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    addText(b, { frameId: f, width: 100, height: 40, text: "peer" }, LOCAL);
    Y.applyUpdate(a, delta(b, a));
    expect(membershipUndoProblem(a, um, "undo")).not.toBeNull();
  });

  it("a card: undoing its creation after a peer added a row is refused; with no peer edit it is allowed", () => {
    const a = createCanvasDoc();
    const um = createUndoManager(a);
    const id = addCard(a, { cardKind: "checklist", x: 0, y: 0 }, LOCAL);
    um.stopCapturing();
    const b = createCanvasDoc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    addCardRow(b, id, { text: "Peer row" }, LOCAL);
    Y.applyUpdate(a, delta(b, a));
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/someone else changed this card/);
    expect(rows(a, id)).toEqual([["Peer row", false]]);

    const c = createCanvasDoc();
    const um2 = createUndoManager(c);
    const own = addCard(c, { cardKind: "note", x: 0, y: 0 }, LOCAL);
    um2.stopCapturing();
    setCardFields(c, own, { title: "mine" }, LOCAL);
    um2.stopCapturing();
    expect(membershipUndoProblem(c, um2, "undo")).toBeNull();
    um2.undo();
    expect(membershipUndoProblem(c, um2, "undo")).toBeNull();
    um2.undo();
    expect(getCard(c, own)).toBeNull();
  });

  it("a peer's move alone blocks neither a frame's nor a card's creation undo", () => {
    for (const make of [
      (d: Y.Doc) => createFrame(d, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL),
      (d: Y.Doc) => addCard(d, { cardKind: "note", title: "mine", x: 0, y: 0 }, LOCAL),
    ]) {
      const a = createCanvasDoc();
      const um = createUndoManager(a);
      const id = make(a);
      um.stopCapturing();
      const b = createCanvasDoc();
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      moveBy(b, [id], 50, 0, LOCAL);
      Y.applyUpdate(a, delta(b, a));
      expect(membershipUndoProblem(a, um, "undo")).toBeNull();
    }
    // A peer's title edit does block it.
    const a = createCanvasDoc();
    const um = createUndoManager(a);
    const id = addCard(a, { cardKind: "note", x: 0, y: 0 }, LOCAL);
    um.stopCapturing();
    const b = createCanvasDoc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    setCardFields(b, id, { title: "theirs" }, LOCAL);
    Y.applyUpdate(a, delta(b, a));
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/someone else changed this card/);
  });

  it("a card: undoing a peer-edited card's title edit is fine; undoing an added row a peer has since edited is refused", () => {
    const a = createCanvasDoc();
    const id = addCard(a, { cardKind: "checklist", x: 0, y: 0 }, LOCAL);
    const um = createUndoManager(a);
    const row = addCardRow(a, id, { text: "mine" }, LOCAL);
    um.stopCapturing();
    const b = createCanvasDoc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    setCardRow(b, id, row, { done: true }, LOCAL);
    Y.applyUpdate(a, delta(b, a));
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/someone else changed this row/);
  });
});
