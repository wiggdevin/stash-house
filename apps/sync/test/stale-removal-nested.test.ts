import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addCard, addCardRow, canvasDocName, cardView, createCanvasDoc, getCard, groupNodes, moveBy, ops, previewRestoreRemovedNodes,
  removeCardRow, removeNodesAutonomously, restoreRemovedNodes, setCardRow, setGroup,
} from "@stash/doc";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { STALE_REMOVAL_REASON, staleRemovalProblem, type SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, settled, setDefaultOrigins, until } from "./harness";

// An exact writer (?stash_exact=removals, the agent's canvas peer) that removes a node must have seen everything inside
// it, and everything else its removal writes. A person's change that reached the server first makes the removal stale:
// one nested in the node (a checklist row removed or edited, a value deleted from a nested map or list), or a value the
// removal would overwrite elsewhere (a member's group, a surviving group's box). The server refuses the removal and
// keeps the person's change. A removal made after the writer received that change is stored as usual.

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const U = "local-user" as const, A = "agent:remover" as const, EXACT = "?stash_exact=removals";
const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc;
const clockOf = (d: Y.Doc, client: number) => Y.decodeStateVector(Y.encodeStateVector(d)).get(client) ?? 0;
const rows = (d: Y.Doc, card: string) => { const c = getCard(d, card); return c ? cardView(c).rows : null; };
const clone = (d: Y.Doc) => { const c = createCanvasDoc(); Y.applyUpdate(c, Y.encodeStateAsUpdate(d)); return c; };
/** What one update does to `doc`: the update `edit` writes on a copy of it. */
function updateOf(doc: Y.Doc, edit: (d: Y.Doc) => void): Uint8Array {
  const copy = clone(doc), out: Uint8Array[] = [];
  copy.on("update", (u: Uint8Array) => out.push(u));
  edit(copy);
  copy.destroy();
  return Y.mergeUpdates(out);
}
const dropEntry = (id: string) => (d: Y.Doc) => d.getMap("artboards").delete(id);
const own = { ownerAutonomy: true } as const;
const box = (d: Y.Doc, id: string) => {
  const g = d.getMap("sections").get(id) as Y.Map<unknown> | undefined;
  return g ? { left: g.get("left"), top: g.get("top"), width: g.get("width"), height: g.get("height") } : null;
};
const parentOf = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.get("parentId");
/** A surviving auto-fit group G of X at x 0 and Z at x 1000, made by the person. */
function survivor(doc: Y.Doc) {
  const x = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const z = ops.placeItem(doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
  return { x, z, g: groupNodes(doc, [x, z], "G", U) };
}
/** Incoming messages wait until the returned release is called, as if the network held them. */
function holdIncoming(provider: HocuspocusProvider): () => void {
  const held: MessageEvent[] = [], deliver = provider.onMessage.bind(provider);
  let holding = true;
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (holding) held.push(event); else deliver(event); } });
  return () => { holding = false; for (const e of held.splice(0)) deliver(e); };
}
/** A raw entry holding a nested map and list, to reach the shapes card ops do not make. */
function rawEntry(doc: Y.Doc, id: string): { meta: Y.Map<unknown>; list: Y.Array<string> } {
  const entry = new Y.Map<unknown>(), meta = new Y.Map<unknown>(), list = new Y.Array<string>();
  doc.transact(() => {
    doc.getMap("artboards").set(id, entry);
    entry.set("meta", meta);
    entry.set("list", list);
    meta.set("k", 1);
    list.push(["a", "b", "c"]);
  });
  return { meta, list };
}

describe("staleRemovalProblem inside a removed entry", () => {
  it("names a checklist row a person removed or edited first, and passes the removal once the writer has seen it", () => {
    const doc = createCanvasDoc();
    const card = addCard(doc, { cardKind: "checklist", title: "Card", x: 0, y: 0 }, U);
    const row = addCardRow(doc, card, { text: "one" }, U), other = addCardRow(doc, card, { text: "two" }, U);
    const stale = clone(doc);
    removeCardRow(doc, card, row, U);
    expect(staleRemovalProblem(doc, updateOf(stale, (d) => removeNodesAutonomously(d, [card], A, { ownerAutonomy: true }))))
      .toBe(`artboards/${card} changed at row_${row} (already removed or replaced here)`);
    expect(staleRemovalProblem(doc, updateOf(doc, (d) => removeNodesAutonomously(d, [card], A, { ownerAutonomy: true })))).toBeNull();

    const seen = clone(doc);
    setCardRow(doc, card, other, { done: true }, U);
    expect(staleRemovalProblem(doc, updateOf(seen, dropEntry(card)))).toBe(`artboards/${card} changed at row_${other}.done`);
    setCardRow(doc, card, other, { done: false }, U);
    setCardRow(doc, card, other, { done: true }, U);
    // older values of a key, all seen by the writer, are not a change
    expect(staleRemovalProblem(doc, updateOf(doc, dropEntry(card)))).toBeNull();
  });

  it("walks a map key through its older values: a value the person replaced and then deleted is named", () => {
    const doc = createCanvasDoc();
    const { meta } = rawEntry(doc, "e");
    const stale = clone(doc);
    meta.set("k", 2);
    meta.delete("k");
    expect(staleRemovalProblem(doc, updateOf(stale, dropEntry("e")))).toBe("artboards/e changed at meta.k (already removed or replaced here)");
    expect(staleRemovalProblem(doc, updateOf(doc, dropEntry("e")))).toBeNull();
  });

  it("names a deleted list value whose struct merged with one the writer saw deleted, by any clock it covers", () => {
    const doc = createCanvasDoc();
    const { list } = rawEntry(doc, "e");
    list.delete(0, 1);
    const stale = clone(doc); // saw "a" go, not "b"
    list.delete(0, 1);
    const structs: { len: number; deleted: boolean }[] = [];
    for (let it = list._start; it; it = it.right) structs.push({ len: it.length, deleted: it.deleted });
    expect(structs).toEqual([{ len: 2, deleted: true }, { len: 1, deleted: false }]); // "a" and "b" are one deleted struct
    expect(staleRemovalProblem(doc, updateOf(stale, dropEntry("e")))).toBe("artboards/e changed at list.0 (already removed or replaced here)");
    expect(staleRemovalProblem(doc, updateOf(doc, dropEntry("e")))).toBeNull();
  });

  it("names a live list value the update deletes only in part: content appended to a struct the writer saw", () => {
    const doc = createCanvasDoc();
    const { list } = rawEntry(doc, "e");
    const stale = clone(doc);
    list.push(["d"]);
    expect(list._start?.length).toBe(4); // "d" merged into the struct the writer holds as a, b, c
    expect(staleRemovalProblem(doc, updateOf(stale, dropEntry("e")))).toBe("artboards/e changed at list.0");
    expect(staleRemovalProblem(doc, updateOf(doc, dropEntry("e")))).toBeNull();
  });

  it("names a value the removal writes outside the removed entries that a person replaced first: a member's group", () => {
    const doc = createCanvasDoc();
    // X lies on Y, so G's box does not change when X leaves it: the only stale write is X's membership
    const x = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const y = ops.placeItem(doc, { itemId: "y", itemKind: "image", x: 0, y: 0 }, U);
    const w = ops.placeItem(doc, { itemId: "w", itemKind: "image", x: 3000, y: 0 }, U);
    const g = groupNodes(doc, [x, y], "G", U), hh = groupNodes(doc, [w], "H", U);
    const stale = clone(doc), fit = box(doc, g);
    setGroup(doc, [x], hh, U); // the person moves X into H; the writer, behind, removes G and ungroups X
    expect(box(doc, g)).toEqual(fit);
    expect(parentOf(doc, x)).toBe(hh);
    expect(staleRemovalProblem(doc, updateOf(stale, (d) => removeNodesAutonomously(d, [g], A, own))))
      .toMatch(new RegExp(`^artboards/${x} changed at (type|parentId|orderIndex) \\(already removed or replaced here\\)$`));
    expect(staleRemovalProblem(doc, updateOf(doc, (d) => removeNodesAutonomously(d, [g], A, own)))).toBeNull();
  });

  it("names a surviving group's box a person refit first, and leaves an update that removes nothing alone", () => {
    const doc = createCanvasDoc();
    const { x, z, g } = survivor(doc);
    const stale = clone(doc);
    moveBy(doc, [x], -4000, 0, U); // the person's move refits G around X and Z
    expect(staleRemovalProblem(doc, updateOf(stale, (d) => removeNodesAutonomously(d, [z], A, own))))
      .toMatch(new RegExp(`^sections/${g} changed at (left|top|width|height) \\(already removed or replaced here\\)$`));
    expect(staleRemovalProblem(doc, updateOf(doc, (d) => removeNodesAutonomously(d, [z], A, own)))).toBeNull();
    // a stale move is not a removal: it is not checked, as before
    expect(staleRemovalProblem(doc, updateOf(stale, (d) => moveBy(d, [x], 10, 0, A)))).toBeNull();
  });

  it("keeps the existing names for a whole entry removed first and a moved node", () => {
    const doc = createCanvasDoc();
    const card = addCard(doc, { cardKind: "checklist", title: "Card", x: 0, y: 0 }, U);
    const stale = clone(doc);
    doc.getMap("artboards").delete(card);
    expect(staleRemovalProblem(doc, updateOf(stale, dropEntry(card)))).toBe(`artboards/${card} was already removed`);
  });
});

describe("sync server keeps a person's nested change against a stale exact removal", { timeout: 30_000 }, () => {
  it.each(["removed", "checked"] as const)("the writer behind a person's row change (%s) is refused, stores nothing, and its undo puts nothing back", async (change) => {
    const s = await h.start(), canvasId = `nested-${change}`, name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const card = addCard(person.doc, { cardKind: "checklist", title: "Card", x: 0, y: 0 }, U);
    const row = addCardRow(person.doc, card, { text: "one" }, U);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => rows(agent.doc, card)?.length === 1 && settled(person.provider), "the row on both");

    const release = holdIncoming(agent.provider); // the person's change reaches the server, not yet the writer
    if (change === "removed") removeCardRow(person.doc, card, row, U);
    else setCardRow(person.doc, card, row, { done: true }, U);
    const kept = (d: Y.Doc) => {
      const r = rows(d, card);
      return change === "removed" ? r?.length === 0 : r?.length === 1 && r[0]!.done === true;
    };
    await until(() => settled(person.provider) && kept(liveDoc(s, name)), "the person's change on the server");
    expect(rows(agent.doc, card)).toEqual([expect.objectContaining({ id: row, done: false })]);
    const before = Y.encodeStateVector(liveDoc(s, name));

    const out = removeNodesAutonomously(agent.doc, [card], A, { ownerAutonomy: true });
    expect(out.removed).toEqual([card]);
    await pause(300);
    // nothing of the writer's update reached the server: not its deletion, not its clock
    expect(Y.encodeStateVector(liveDoc(s, name))).toEqual(before);
    release(); // the refusal travels as a message on the held socket
    await until(() => agent.closes.includes(STALE_REMOVAL_REASON), "the refusal at the writer");
    agent.provider.destroy(); // the exact peer never resends a refused removal

    expect(Y.encodeStateVector(liveDoc(s, name))).toEqual(before);
    expect(clockOf(liveDoc(s, name), agent.doc.clientID)).toBeLessThan(clockOf(agent.doc, agent.doc.clientID));
    expect(kept(liveDoc(s, name))).toBe(true);
    expect(readStoredDoc(s.db, name, kept)).toBe(true);

    // the writer's record restores nothing on the server's canvas: the card is still there, as the person left it
    const server = clone(liveDoc(s, name)), sv = Y.encodeStateVector(server);
    expect(previewRestoreRemovedNodes(server, out.inverse).status).toBe("refused");
    expect(restoreRemovedNodes(server, out.inverse, A).status).toBe("refused");
    expect(Y.encodeStateVector(server)).toEqual(sv);
    expect(kept(server)).toBe(true);

    await pause(300);
    expect(kept(person.doc)).toBe(true);
    expect(readStoredDoc(s.db, name, kept)).toBe(true);
  });

  it("the writer behind a person's move of a group member is refused when its removal would refit the group, and the person's box stays", async () => {
    const s = await h.start(), canvasId = "nested-refit", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const { x, z, g } = survivor(person.doc);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => box(agent.doc, g) !== null && parentOf(agent.doc, z) === g && settled(person.provider), "the group on both");

    const release = holdIncoming(agent.provider);
    moveBy(person.doc, [x], -4000, 0, U);
    const fitted = box(person.doc, g);
    await until(() => settled(person.provider), "the person's move stored");
    expect(box(liveDoc(s, name), g)).toEqual(fitted);
    const before = Y.encodeStateVector(liveDoc(s, name));

    const out = removeNodesAutonomously(agent.doc, [z], A, own);
    expect(out.removed).toEqual([z]);
    expect(box(agent.doc, g)).not.toEqual(fitted);
    await pause(300);
    expect(Y.encodeStateVector(liveDoc(s, name))).toEqual(before);
    release();
    await until(() => agent.closes.includes(STALE_REMOVAL_REASON), "the refusal at the writer");
    agent.provider.destroy();

    for (const d of [liveDoc(s, name), person.doc]) {
      expect(box(d, g)).toEqual(fitted);
      expect(parentOf(d, z)).toBe(g);
    }
    expect(readStoredDoc(s.db, name, (d) => [box(d, g), parentOf(d, z)])).toEqual([fitted, g]);
    await pause(300);
    expect(box(person.doc, g)).toEqual(fitted);
  });

  it("a removal made after the writer received the row deletion is stored, and its undo brings the card back without the row", async () => {
    const s = await h.start(), canvasId = "nested-fresh", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const card = addCard(person.doc, { cardKind: "checklist", title: "Card", x: 0, y: 0 }, U);
    const row = addCardRow(person.doc, card, { text: "one" }, U), other = addCardRow(person.doc, card, { text: "two" }, U);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => rows(agent.doc, card)?.length === 2, "the rows at the writer");
    removeCardRow(person.doc, card, row, U);
    await until(() => rows(agent.doc, card)?.length === 1 && settled(person.provider), "the row deletion at the writer");

    const out = removeNodesAutonomously(agent.doc, [card], A, { ownerAutonomy: true });
    expect(out.removed).toEqual([card]);
    await until(() => settled(agent.provider) && getCard(liveDoc(s, name), card) === null, "the removal stored");
    expect(agent.closes).toEqual([]);
    expect(readStoredDoc(s.db, name, (d) => getCard(d, card))).toBeNull();
    await until(() => getCard(person.doc, card) === null, "the removal at the person");

    const server = clone(liveDoc(s, name));
    expect(restoreRemovedNodes(server, out.inverse, A).status).toBe("restored");
    expect(rows(server, card)).toEqual([expect.objectContaining({ id: other, text: "two" })]);
  });
});
