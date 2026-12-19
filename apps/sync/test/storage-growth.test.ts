import { ensurePersonalOwner, getIdentityStore } from "@stash/data";
import { addCard, addCardRow, addText, canvasDocName, cardView, createCanvasDoc, createFrame, createSection, createUndoManager, documentBlocks, documentText, frameChildren, listCards, listFrames, ops, parseDocumentName, setCardFields, setCardRow, setDocumentText, subdocName } from "@stash/doc";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { withDoc, type SyncServerHandle } from "../src/server";
import { appendUpdate, compactDoc, loadDocState, updateCount } from "../src/store";
import { fixtureGrant } from "./fixture";
import { createHarness, readRaw, readStoredDoc, settled, until, withCanvasDb } from "./harness";

const U = "local-user" as const, h = createHarness();
afterEach(h.cleanup);
const start = (dbPath: string) => h.start({ dbPath, resolveItem: (id) => ({ id, kind: id.startsWith("link-") ? "link" : "image" }) as never });
const place = (doc: Y.Doc, itemId: string, x = 0, y = 0, cache?: { title: string; cover: null; width: number; height: number }) =>
  ops.placeItem(doc, { itemId, itemKind: "image", x, y, ...(cache ? { cache } : {}) }, U);
const note = (doc: Y.Doc, title: string, body: string, x = 0, y = 0) => addCard(doc, { cardKind: "note", title, body, x, y }, U);
const stopAll = async (s: SyncServerHandle, ...peers: { provider: { destroy(): void } }[]) => { for (const p of peers) p.provider.destroy(); await s.stop(); };
const hasBytes = (b: Uint8Array, s: string) => Buffer.from(b).includes(s);
const cardOf = (doc: Y.Doc, id: string) => listCards(doc).find((c) => c.id === id);

function registerSubdoc(canvasId: string, guid: string): string {
  const identity = getIdentityStore();
  ensurePersonalOwner(identity); fixtureGrant(canvasId);
  identity.db.prepare("INSERT OR IGNORE INTO canvas_subdocs VALUES (?,?,?)").run("personal", canvasId, guid);
  return subdocName("personal", canvasId, guid);
}

async function openSub(port: number, canvasId: string, docName: string, doc = new Y.Doc()) {
  const p = await h.synced(port, canvasId, { doc, docName }); h.track(() => doc.destroy()); return p;
}

function makeSplitUpdates(secondOp: (doc: Y.Doc, firstId: string) => string | void) {
  const src = createCanvasDoc(), idA = place(src, "img-a"), uA = Y.encodeStateAsUpdate(src), svA = Y.encodeStateVector(src);
  const idB = secondOp(src, idA), uB = Y.encodeStateAsUpdate(src, svA);
  src.destroy();
  return { idA, idB, uA, uB };
}

describe("sync storage growth and compaction safety", { timeout: 60_000 }, () => {
  it("drops deleted note card payloads on compaction (A-17)", async () => {
    const dbPath = h.tempDb(), canvasId = "compact-deleted-note", name = canvasDocName("personal", canvasId);
    const s1 = await start(dbPath), a = await h.synced(s1.port, canvasId), marker = "discard-probe-";
    const noteId = note(a.doc, "Temp", marker.repeat(700));
    await until(() => settled(a.provider), "note stored");
    ops.deleteNodes(a.doc, [noteId], U);
    await until(() => settled(a.provider), "delete stored");
    await stopAll(s1, a);
    withCanvasDb(dbPath, (db) => {
      const stored = loadDocState(db, name)!;
      expect([updateCount(db, name), hasBytes(stored, marker)]).toEqual([1, false]);
      expect(stored.byteLength).toBeLessThan(2000);
    });
  });

  it("garbage-collects overwritten payloads during compactDoc (N-21)", async () => {
    const dbPath = h.tempDb(), name = canvasDocName("personal", "compact-overwrites"), identity = parseDocumentName(name)!;
    await (await start(dbPath)).stop();
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "link-1", itemKind: "link", x: 0, y: 0, cache: { title: "Fixture", cover: null, width: 100, height: 100 } }, U);
    const updates: Uint8Array[] = [Y.encodeStateAsUpdate(doc)];
    for (let i = 0; i < 40; i++) { const vec = Y.encodeStateVector(doc); ops.setView(doc, id, { viewNote: `rev-${i}:` + "z".repeat(12_000) }, U); updates.push(Y.encodeStateAsUpdate(doc, vec)); }
    const gcDoc = new Y.Doc({ gc: true }); Y.applyUpdate(gcDoc, Y.mergeUpdates(updates));
    const gcLen = Y.encodeStateAsUpdate(gcDoc).byteLength;
    gcDoc.destroy(); doc.destroy();
    withCanvasDb(dbPath, (db) => {
      for (const u of updates) appendUpdate(db, identity, u);
      compactDoc(db, identity, loadDocState(db, name)!);
      const compacted = loadDocState(db, name)!;
      expect([updateCount(db, name), hasBytes(compacted, "rev-0:"), hasBytes(compacted, "rev-39:")]).toEqual([1, false, true]);
      expect(compacted.byteLength).toBeLessThan(gcLen * 2);
    });
  });

  it("does not append redundant rows on read-only opens with tombstones, and still persists real deletes (A-18 / N-22)", async () => {
    const dbPath = h.tempDb(), canvasId = "readonly-tombstones", name = canvasDocName("personal", canvasId);
    const s1 = await start(dbPath), a = await h.synced(s1.port, canvasId), keepId = place(a.doc, "img-keep"), delId = place(a.doc, "img-del", 200);
    ops.deleteNodes(a.doc, [delId], U); await until(() => settled(a.provider), "tombstone flushed");
    await stopAll(s1, a);
    const stats = (db: import("../src/store").CanvasDb) => ({ count: updateCount(db, name), seq: (db.prepare("SELECT MAX(seq) AS s FROM doc_updates WHERE name = ?").get(name) as { s: number | null }).s });
    const before = withCanvasDb(dbPath, stats);

    const s2 = await start(dbPath), r1 = await h.synced(s2.port, canvasId), r2 = await h.synced(s2.port, canvasId);
    expect([ops.listItemNodes(r1.doc).length, ops.listItemNodes(r2.doc).length, stats(s2.db)]).toEqual([1, 1, before]);
    expect(await withDoc(s2.hocuspocus, name, fixtureGrant(canvasId).checked, (d) => ops.listItemNodes(d).map((n) => n.id))).toEqual([keepId]);
    expect(stats(s2.db)).toEqual(before);
    await stopAll(s2, r1, r2);

    const s3 = await start(dbPath), r3 = await h.synced(s3.port, canvasId);
    expect([ops.listItemNodes(r3.doc).length, stats(s3.db)]).toEqual([1, before]);
    await stopAll(s3, r3);
    expect(withCanvasDb(dbPath, stats)).toEqual(before);

    const delCanvas = "real-delete-persists", d1 = await start(dbPath), p1 = await h.synced(d1.port, delCanvas);
    const k2 = place(p1.doc, "img-a"), x2 = place(p1.doc, "img-b", 100);
    await until(() => settled(p1.provider), "placed"); await stopAll(d1, p1);
    const d2 = await start(dbPath), p2 = await h.synced(d2.port, delCanvas);
    expect(ops.listItemNodes(p2.doc).length).toBe(2);
    ops.deleteNodes(p2.doc, [x2], U); await until(() => settled(p2.provider), "delete flushed"); await stopAll(d2, p2);
    expect(ops.listItemNodes((await h.synced((await start(dbPath)).port, delCanvas)).doc).map((n) => n.id)).toEqual([k2]);
  });

  it("preserves exact visible state across nodes, order, cards, frames, and subdocuments after compaction and reopen", async () => {
    const dbPath = h.tempDb(), canvasId = "exact-state-safety", subGuid = "subdoc001", subName = registerSubdoc(canvasId, subGuid);
    const s1 = await start(dbPath), a = await h.synced(s1.port, canvasId);
    const sectionId = createSection(a.doc, { left: -400, top: -200, name: "Group A" }, U);
    const itemA = place(a.doc, "img-1", 10, 20, { title: "One", cover: null, width: 200, height: 150 });
    const itemDrop = place(a.doc, "img-drop", 50, 50), itemB = place(a.doc, "img-2", 300, 40, { title: "Two", cover: null, width: 180, height: 120 });
    const noteId = note(a.doc, "Spec", "old-body-".repeat(400), 100, 300);
    setCardFields(a.doc, noteId, { body: "Final live note body" }, U);
    const checkId = addCard(a.doc, { cardKind: "checklist", title: "Tasks", rows: [{ text: "First step", done: true }, { text: "Second step", done: false }, { text: "Third step", done: false }], x: 420, y: 300 }, U);
    const frameId = createFrame(a.doc, { makeType: "ad", presetId: "ad-portrait", x: -600, y: 400 }, U);
    const text1 = addText(a.doc, { frameId, text: "Headline", width: 400, height: 80 }, U), text2 = addText(a.doc, { frameId, text: "Subhead", width: 320, height: 60 }, U);
    ops.deleteNodes(a.doc, [itemDrop, note(a.doc, "Gone", "remove-me-".repeat(500), 0, 600)], U);
    await until(() => settled(a.provider), "canvas flushed");

    const subA = await openSub(s1.port, canvasId, subName);
    subA.doc.transact(() => { subA.doc.getMap("meta").set("subdocGuid", subGuid); subA.doc.getMap("meta").set("id", itemA); }, U);
    setDocumentText(subA.doc, "# Draft\n\n" + "obsolete-".repeat(500), U);
    setDocumentText(subA.doc, "# Final Heading\n\nBody with **bold** and *italic*.\n\n- Alpha\n- Beta", U);
    await until(() => settled(subA.provider), "subdoc flushed");

    const snap = (c: Y.Doc, sub: Y.Doc) => ({
      items: ops.listItemNodes(c), cards: listCards(c).map(cardView), frames: listFrames(c), children: frameChildren(c, frameId),
      sections: c.getMap("sections").toJSON(), meta: c.getMap("meta").toJSON(), subMeta: sub.getMap("meta").toJSON(), subText: documentText(sub), subBlocks: documentBlocks(sub),
    });
    const expected = snap(a.doc, subA.doc);
    expect([expected.children.map((c) => c.id), expected.items.map((i) => i.id), expected.cards.map((c) => c.id)]).toEqual([[text1, text2], [itemA, itemB], [noteId, checkId]]);
    expect(expected.sections).toHaveProperty(sectionId);
    await stopAll(s1, subA, a);

    const canvasBytes = readRaw(dbPath, canvasDocName("personal", canvasId))!, subBytes = readRaw(dbPath, subName)!;
    expect([hasBytes(canvasBytes, "remove-me-"), hasBytes(canvasBytes, "old-body-"), hasBytes(subBytes, "obsolete-")]).toEqual([false, false, false]);
    const s2 = await start(dbPath), b = await h.synced(s2.port, canvasId), subB = await openSub(s2.port, canvasId, subName);
    expect(snap(b.doc, subB.doc)).toEqual(expected);
  });

  it("stays mergeable with an older offline client holding pre-compaction state without losing unsent edits", async () => {
    const dbPath = h.tempDb(), canvasId = "offline-merge-after-gc", subName = registerSubdoc(canvasId, "subdocmerge1");
    const s1 = await start(dbPath), a = await h.synced(s1.port, canvasId), b = await h.synced(s1.port, canvasId);
    const subA = await openSub(s1.port, canvasId, subName), subB = await openSub(s1.port, canvasId, subName);
    const delNoteId = note(a.doc, "Delete Me", "gone-".repeat(400)), sharedNoteId = note(a.doc, "Initial Title", "v0-".repeat(300), 300);
    const checkId = addCard(a.doc, { cardKind: "checklist", title: "Shared List", rows: [{ text: "Row 1", done: false }], x: 600, y: 0 }, U);
    setDocumentText(subA.doc, "Opening paragraph\n\nSecond paragraph", U);
    await until(() => listCards(b.doc).length === 3 && documentText(subB.doc).includes("Second paragraph"), "B synced");
    const row1Id = cardView(cardOf(b.doc, checkId)!).rows[0]!.id;
    b.provider.destroy(); subB.provider.destroy();

    ops.deleteNodes(a.doc, [delNoteId], U);
    for (let i = 0; i < 10; i++) setCardFields(a.doc, sharedNoteId, { body: `server-rev-${i}-` + "k".repeat(1500) }, U);
    setCardFields(a.doc, sharedNoteId, { body: "Server Final Body" }, U);
    setCardRow(a.doc, checkId, row1Id, { text: "Row 1 edited by A" }, U);
    setDocumentText(subA.doc, "Server rewritten paragraph", U);
    await until(() => settled(a.provider) && settled(subA.provider), "A flushed");
    await stopAll(s1, a, subA);

    const compactedBytes = readRaw(dbPath, canvasDocName("personal", canvasId))!;
    expect([hasBytes(compactedBytes, "gone-"), hasBytes(compactedBytes, "server-rev-0-")]).toEqual([false, false]);

    setCardFields(b.doc, sharedNoteId, { title: "Title From Offline B" }, U);
    setCardRow(b.doc, checkId, row1Id, { done: true }, U);
    const offlineRowId = addCardRow(b.doc, checkId, { text: "Row 2 from B", done: false }, U);
    const offlineNoteId = note(b.doc, "Offline Note", "Keep unsent B body", 0, 400), offlineItemId = place(b.doc, "img-offline", 250, 400);
    subB.doc.transact(() => { const p = new Y.XmlElement("paragraph"); p.insert(0, [new Y.XmlText("Appended by offline B")]); subB.doc.getXmlFragment("content").insert(subB.doc.getXmlFragment("content").length, [p]); }, U);

    const mergedDoc = createCanvasDoc();
    Y.applyUpdate(mergedDoc, Y.mergeUpdates([compactedBytes, Y.encodeStateAsUpdate(b.doc)]));
    expect([mergedDoc.store.pendingStructs, mergedDoc.store.pendingDs, !!cardOf(mergedDoc, offlineNoteId)]).toEqual([null, null, true]);
    mergedDoc.destroy();

    const s2 = await start(dbPath), b2 = await h.synced(s2.port, canvasId, { doc: b.doc }), subB2 = await openSub(s2.port, canvasId, subName, subB.doc);
    const obs = await h.synced(s2.port, canvasId), subObs = await openSub(s2.port, canvasId, subName);
    await until(() => settled(b2.provider) && settled(subB2.provider) && !!cardOf(obs.doc, offlineNoteId) &&
      ops.listItemNodes(obs.doc).some((n) => n.id === offlineItemId) && documentText(subObs.doc).includes("Appended by offline B"), "merged");

    const cards = listCards(obs.doc).map(cardView), checklist = cards.find((c) => c.id === checkId)!;
    expect(cards.find((c) => c.id === delNoteId)).toBeUndefined();
    expect(cards.find((c) => c.id === sharedNoteId)).toMatchObject({ title: "Title From Offline B", body: "Server Final Body" });
    expect(checklist.rows.find((r) => r.id === row1Id)).toMatchObject({ text: "Row 1 edited by A", done: true });
    expect(checklist.rows.find((r) => r.id === offlineRowId)).toMatchObject({ text: "Row 2 from B", done: false });
    expect(cards.find((c) => c.id === offlineNoteId)).toMatchObject({ title: "Offline Note", body: "Keep unsent B body" });
    expect([documentText(subObs.doc).includes("Server rewritten paragraph"), documentText(subObs.doc).includes("Appended by offline B")]).toEqual([true, true]);
  });

  it("keeps live content intact and remains compatible with a reconnecting client's UndoManager", async () => {
    const dbPath = h.tempDb(), canvasId = "undo-and-live-safety", s1 = await start(dbPath), a = await h.synced(s1.port, canvasId);
    const um = createUndoManager(a.doc, U); h.track(() => um.destroy());
    const liveNoteId = note(a.doc, "Live", "Always stays live"); um.stopCapturing();
    const editedNoteId = note(a.doc, "Editable", "v1-before-overwrite", 320); um.stopCapturing();
    setCardFields(a.doc, editedNoteId, { body: "v2-live-after-overwrite" }, U); um.stopCapturing();
    await until(() => settled(a.provider), "edits flushed"); await stopAll(s1, a);

    const s2 = await start(dbPath), fresh = await h.synced(s2.port, canvasId);
    expect([cardOf(fresh.doc, liveNoteId)?.body, cardOf(fresh.doc, editedNoteId)?.body]).toEqual(["Always stays live", "v2-live-after-overwrite"]);
    await h.synced(s2.port, canvasId, { doc: a.doc });
    um.undo();
    await until(() => cardOf(fresh.doc, editedNoteId)?.body === "v1-before-overwrite", "undo synced");
    expect(cardOf(fresh.doc, liveNoteId)?.body).toBe("Always stays live");
  });

  it("does not drop updates with incomplete causal dependencies during compactDoc", async () => {
    const dbPath = h.tempDb(), name = canvasDocName("personal", "incomplete-deps"), identity = parseDocumentName(name)!;
    await (await start(dbPath)).stop();
    const { idA: n1, idB: n2, uA: u1, uB: u2Only } = makeSplitUpdates((d) => place(d, "img-second", 100));
    const u1Only = createCanvasDoc(); Y.applyUpdate(u1Only, u1);
    expect(ops.listItemNodes(u1Only).map((n) => n.id)).toEqual([n1]); u1Only.destroy();
    withCanvasDb(dbPath, (db) => {
      appendUpdate(db, identity, u2Only); compactDoc(db, identity, loadDocState(db, name)!); appendUpdate(db, identity, u1);
      readStoredDoc(db, name, (d) => expect(ops.listItemNodes(d).map((n) => n.id).sort()).toEqual([n1, n2!].sort()));
    });
  });

  it.each(["insert", "delete"] as const)("withDoc preserves pending %s (B before A) in SQLite after reload", async (mode) => {
    const dbPath = h.tempDb(), canvasId = "withdoc-pending-" + mode, s1 = await start(dbPath), grant = fixtureGrant(canvasId);
    const { idA, idB, uA, uB } = makeSplitUpdates((d, first) => (mode === "insert" ? place(d, "img-b", 200) : ops.deleteNodes(d, [first], U)));
    await withDoc(s1.hocuspocus, grant.name, grant.checked, (d) => Y.applyUpdate(d, uB));
    await withDoc(s1.hocuspocus, grant.name, grant.checked, (d) => Y.applyUpdate(d, uA));
    await s1.stop();
    readStoredDoc(dbPath, grant.name, (d) => expect(ops.listItemNodes(d).map((n) => n.id).sort()).toEqual(mode === "insert" ? [idA, idB!].sort() : []));
  });
});
