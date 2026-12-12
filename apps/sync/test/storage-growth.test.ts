import { ensurePersonalOwner, getIdentityStore } from "@stash/data";
import {
  addCard,
  addCardRow,
  addText,
  canvasDocName,
  cardView,
  createCanvasDoc,
  createFrame,
  createSection,
  createUndoManager,
  documentBlocks,
  documentText,
  frameChildren,
  listCards,
  listFrames,
  ops,
  parseDocumentName,
  setCardFields,
  setCardRow,
  setDocumentText,
  subdocName,
} from "@stash/doc";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { withDoc, type SyncServerHandle } from "../src/server";
import { appendUpdate, compactDoc, loadDocState, openCanvasDb, updateCount } from "../src/store";
import { fixtureGrant, startTestSync } from "./fixture";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "stash-sync-storage-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "canvas.db");
}

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const settled = (p: HocuspocusProvider) => p.isSynced && p.unsyncedChanges === 0;

async function start(dbPath: string): Promise<SyncServerHandle> {
  const identity = getIdentityStore();
  ensurePersonalOwner(identity);
  const s = await startTestSync({
    identity,
    dbPath,
    resolveItem: (id) => ({ id, kind: id.startsWith("link-") ? "link" : "image" }),
  });
  cleanups.push(() => s.stop());
  return s;
}

function connect(port: number, canvasId: string, doc = createCanvasDoc(), docName?: string): { provider: HocuspocusProvider; doc: Y.Doc } {
  const grant = fixtureGrant(canvasId);
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}`,
    name: docName ?? grant.name,
    token: grant.token,
    document: doc,
  });
  cleanups.push(() => provider.destroy());
  return { provider, doc };
}

function registerSubdoc(canvasId: string, guid: string): string {
  const identity = getIdentityStore();
  ensurePersonalOwner(identity);
  fixtureGrant(canvasId);
  identity.db.prepare("INSERT OR IGNORE INTO canvas_subdocs VALUES (?,?,?)").run("personal", canvasId, guid);
  return subdocName("personal", canvasId, guid);
}

describe("sync storage growth and compaction safety", { timeout: 60000 }, () => {
  it("drops deleted note card payloads on compaction (A-17)", async () => {
    const dbPath = tempDb();
    const s1 = await start(dbPath);
    const canvasId = "compact-deleted-note";
    const name = canvasDocName("personal", canvasId);

    const a = connect(s1.port, canvasId);
    await until(() => settled(a.provider), "initial sync");
    const marker = "discard-probe-";
    const noteId = addCard(a.doc, { cardKind: "note", title: "Temp", body: marker.repeat(700), x: 0, y: 0 }, "local-user");
    await until(() => settled(a.provider), "note stored");
    ops.deleteNodes(a.doc, [noteId], "local-user");
    await until(() => settled(a.provider), "delete stored");
    a.provider.destroy();
    await s1.stop();

    const db = openCanvasDb(dbPath);
    try {
      expect(updateCount(db, name)).toBe(1);
      const stored = loadDocState(db, name)!;
      expect(Buffer.from(stored).includes(marker)).toBe(false);
      expect(stored.byteLength).toBeLessThan(2000);
    } finally {
      db.close();
    }
  });

  it("garbage-collects overwritten payloads during compactDoc (N-21)", async () => {
    const dbPath = tempDb();
    // Bootstrap canvas.db schema via startTestSync
    const s1 = await start(dbPath);
    await s1.stop();

    const canvasId = "compact-overwrites";
    const name = canvasDocName("personal", canvasId);
    const identity = parseDocumentName(name)!;

    const doc = createCanvasDoc();
    const id = ops.placeItem(
      doc,
      { itemId: "link-1", itemKind: "link", x: 0, y: 0, cache: { title: "Fixture", cover: null, width: 100, height: 100 } },
      "local-user",
    );
    const updates: Uint8Array[] = [Y.encodeStateAsUpdate(doc)];
    for (let i = 0; i < 40; i++) {
      const vec = Y.encodeStateVector(doc);
      ops.setView(doc, id, { viewNote: `rev-${i}:` + "z".repeat(12_000) }, "local-user");
      updates.push(Y.encodeStateAsUpdate(doc, vec));
    }
    const merged = Y.mergeUpdates(updates);
    const gcDoc = new Y.Doc({ gc: true });
    Y.applyUpdate(gcDoc, merged);
    const gcEncoded = Y.encodeStateAsUpdate(gcDoc);
    gcDoc.destroy();
    doc.destroy();

    const db = openCanvasDb(dbPath);
    try {
      for (const u of updates) appendUpdate(db, identity, u);
      const rawMerged = loadDocState(db, name)!;
      compactDoc(db, identity, rawMerged);

      expect(updateCount(db, name)).toBe(1);
      const compacted = loadDocState(db, name)!;
      expect(compacted.byteLength).toBeLessThan(gcEncoded.byteLength * 2);
      expect(Buffer.from(compacted).includes("rev-0:")).toBe(false);
      expect(Buffer.from(compacted).includes("rev-39:")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("does not append redundant rows on read-only cold or warm opens of a doc with tombstones (A-18 / N-22)", async () => {
    const dbPath = tempDb();
    const canvasId = "readonly-tombstones";
    const name = canvasDocName("personal", canvasId);

    const s1 = await start(dbPath);
    const a = connect(s1.port, canvasId);
    await until(() => settled(a.provider), "initial sync");
    const keepId = ops.placeItem(a.doc, { itemId: "img-keep", itemKind: "image", x: 0, y: 0 }, "local-user");
    const delId = ops.placeItem(a.doc, { itemId: "img-del", itemKind: "image", x: 200, y: 0 }, "local-user");
    ops.deleteNodes(a.doc, [delId], "local-user");
    await until(() => settled(a.provider), "tombstone flushed");
    a.provider.destroy();
    await s1.stop();

    const maxSeq = (db: ReturnType<typeof openCanvasDb>) =>
      (db.prepare("SELECT MAX(seq) AS s FROM doc_updates WHERE name = ?").get(name) as { s: number | null }).s;

    const dbBefore = openCanvasDb(dbPath);
    const countBefore = updateCount(dbBefore, name);
    const seqBefore = maxSeq(dbBefore);
    dbBefore.close();

    // First read-only cold open + second warm read-only client + read-only withDoc
    const s2 = await start(dbPath);
    const r1 = connect(s2.port, canvasId);
    await until(() => settled(r1.provider) && ops.listItemNodes(r1.doc).length === 1, "cold open 1 synced");
    const r2 = connect(s2.port, canvasId);
    await until(() => settled(r2.provider) && ops.listItemNodes(r2.doc).length === 1, "warm open synced");
    expect(updateCount(s2.db, name)).toBe(countBefore);
    expect(maxSeq(s2.db)).toBe(seqBefore);

    const grant = fixtureGrant(canvasId);
    const seen = await withDoc(s2.hocuspocus, name, grant.checked, (d) => ops.listItemNodes(d).map((n) => n.id));
    expect(seen).toEqual([keepId]);
    expect(updateCount(s2.db, name)).toBe(countBefore);
    expect(maxSeq(s2.db)).toBe(seqBefore);

    r1.provider.destroy();
    r2.provider.destroy();
    await s2.stop();

    // Second read-only cold open on a fresh server
    const s3 = await start(dbPath);
    const r3 = connect(s3.port, canvasId);
    await until(() => settled(r3.provider) && ops.listItemNodes(r3.doc).length === 1, "cold open 2 synced");
    expect(updateCount(s3.db, name)).toBe(countBefore);
    expect(maxSeq(s3.db)).toBe(seqBefore);
    r3.provider.destroy();
    await s3.stop();

    const dbAfter = openCanvasDb(dbPath);
    try {
      expect(updateCount(dbAfter, name)).toBe(countBefore);
      expect(maxSeq(dbAfter)).toBe(seqBefore);
    } finally {
      dbAfter.close();
    }
  });

  it("still persists a real delete-only update after read-only dedupe (A-18 / N-22 guard)", async () => {
    const dbPath = tempDb();
    const canvasId = "real-delete-persists";
    const s1 = await start(dbPath);
    const a = connect(s1.port, canvasId);
    await until(() => settled(a.provider), "initial sync");
    const keepId = ops.placeItem(a.doc, { itemId: "img-a", itemKind: "image", x: 0, y: 0 }, "local-user");
    const delId = ops.placeItem(a.doc, { itemId: "img-b", itemKind: "image", x: 100, y: 0 }, "local-user");
    await until(() => settled(a.provider), "placed");
    a.provider.destroy();
    await s1.stop();

    // Reopen and delete delId only
    const s2 = await start(dbPath);
    const b = connect(s2.port, canvasId);
    await until(() => settled(b.provider) && ops.listItemNodes(b.doc).length === 2, "reloaded");
    ops.deleteNodes(b.doc, [delId], "local-user");
    await until(() => settled(b.provider), "delete flushed");
    b.provider.destroy();
    await s2.stop();

    const s3 = await start(dbPath);
    const c = connect(s3.port, canvasId);
    await until(() => settled(c.provider), "verified");
    expect(ops.listItemNodes(c.doc).map((n) => n.id)).toEqual([keepId]);
    c.provider.destroy();
    await s3.stop();
  });

  it("preserves exact visible state across nodes, order, cards, frames, and subdocuments after compaction and reopen", async () => {
    const dbPath = tempDb();
    const canvasId = "exact-state-safety";
    const subGuid = "subdoc001";
    const subName = registerSubdoc(canvasId, subGuid);

    const s1 = await start(dbPath);
    const a = connect(s1.port, canvasId);
    await until(() => settled(a.provider), "canvas initial sync");

    const sectionId = createSection(a.doc, { left: -400, top: -200, name: "Group A" }, "local-user");
    const itemA = ops.placeItem(a.doc, { itemId: "img-1", itemKind: "image", x: 10, y: 20, cache: { title: "One", cover: null, width: 200, height: 150 } }, "local-user");
    const itemDrop = ops.placeItem(a.doc, { itemId: "img-drop", itemKind: "image", x: 50, y: 50 }, "local-user");
    const itemB = ops.placeItem(a.doc, { itemId: "img-2", itemKind: "image", x: 300, y: 40, cache: { title: "Two", cover: null, width: 180, height: 120 } }, "local-user");
    const noteId = addCard(a.doc, { cardKind: "note", title: "Spec", body: "old-body-".repeat(400), x: 100, y: 300 }, "local-user");
    setCardFields(a.doc, noteId, { body: "Final live note body" }, "local-user");
    const checkId = addCard(
      a.doc,
      {
        cardKind: "checklist",
        title: "Tasks",
        rows: [
          { text: "First step", done: true },
          { text: "Second step", done: false },
          { text: "Third step", done: false },
        ],
        x: 420,
        y: 300,
      },
      "local-user",
    );
    const frameId = createFrame(a.doc, { makeType: "ad", presetId: "ad-portrait", x: -600, y: 400 }, "local-user");
    const text1 = addText(a.doc, { frameId, text: "Headline", width: 400, height: 80 }, "local-user");
    const text2 = addText(a.doc, { frameId, text: "Subhead", width: 320, height: 60 }, "local-user");
    const tempNote = addCard(a.doc, { cardKind: "note", title: "Gone", body: "remove-me-".repeat(500), x: 0, y: 600 }, "local-user");
    ops.deleteNodes(a.doc, [itemDrop, tempNote], "local-user");
    await until(() => settled(a.provider), "canvas edits flushed");

    // Subdocument with headings, formatted spans, list, and overwritten/deleted content
    const subDoc1 = new Y.Doc();
    const subA = connect(s1.port, canvasId, subDoc1, subName);
    await until(() => settled(subA.provider), "subdoc initial sync");
    subDoc1.transact(() => {
      subDoc1.getMap("meta").set("subdocGuid", subGuid);
      subDoc1.getMap("meta").set("id", itemA);
    }, "local-user");
    setDocumentText(subDoc1, "# Draft\n\n" + "obsolete-".repeat(500), "local-user");
    setDocumentText(subDoc1, "# Final Heading\n\nBody with **bold** and *italic*.\n\n- Alpha\n- Beta", "local-user");
    await until(() => settled(subA.provider), "subdoc edits flushed");

    const expectedSnapshot = {
      items: ops.listItemNodes(a.doc),
      cards: listCards(a.doc).map(cardView),
      frames: listFrames(a.doc),
      children: frameChildren(a.doc, frameId),
      sections: a.doc.getMap("sections").toJSON(),
      meta: a.doc.getMap("meta").toJSON(),
      subMeta: subDoc1.getMap("meta").toJSON(),
      subText: documentText(subDoc1),
      subBlocks: documentBlocks(subDoc1),
    };
    expect(expectedSnapshot.children.map((c) => c.id)).toEqual([text1, text2]);
    expect(expectedSnapshot.sections).toHaveProperty(sectionId);
    expect(expectedSnapshot.items.map((i) => i.id)).toEqual([itemA, itemB]);
    expect(expectedSnapshot.cards.map((c) => c.id)).toEqual([noteId, checkId]);

    subA.provider.destroy();
    a.provider.destroy();
    await s1.stop();

    // Verify subdoc and canvas were both compacted without deleted markers
    const db = openCanvasDb(dbPath);
    const canvasBytes = loadDocState(db, canvasDocName("personal", canvasId))!;
    const subBytes = loadDocState(db, subName)!;
    db.close();
    expect(Buffer.from(canvasBytes).includes("remove-me-")).toBe(false);
    expect(Buffer.from(canvasBytes).includes("old-body-")).toBe(false);
    expect(Buffer.from(subBytes).includes("obsolete-")).toBe(false);

    // Reopen cold on a fresh server and verify identical visible state
    const s2 = await start(dbPath);
    const b = connect(s2.port, canvasId);
    const subDoc2 = new Y.Doc();
    const subB = connect(s2.port, canvasId, subDoc2, subName);
    await until(() => settled(b.provider) && settled(subB.provider), "cold reopen synced");

    expect(ops.listItemNodes(b.doc)).toEqual(expectedSnapshot.items);
    expect(listCards(b.doc).map(cardView)).toEqual(expectedSnapshot.cards);
    expect(listFrames(b.doc)).toEqual(expectedSnapshot.frames);
    expect(frameChildren(b.doc, frameId)).toEqual(expectedSnapshot.children);
    expect(b.doc.getMap("sections").toJSON()).toEqual(expectedSnapshot.sections);
    expect(b.doc.getMap("meta").toJSON()).toEqual(expectedSnapshot.meta);
    expect(subDoc2.getMap("meta").toJSON()).toEqual(expectedSnapshot.subMeta);
    expect(documentText(subDoc2)).toEqual(expectedSnapshot.subText);
    expect(documentBlocks(subDoc2)).toEqual(expectedSnapshot.subBlocks);

    subB.provider.destroy();
    b.provider.destroy();
    await s2.stop();
  });

  it("stays mergeable with an older offline client holding pre-compaction state without losing unsent edits", async () => {
    const dbPath = tempDb();
    const canvasId = "offline-merge-after-gc";
    const subGuid = "subdocmerge1";
    const subName = registerSubdoc(canvasId, subGuid);

    const s1 = await start(dbPath);
    const a = connect(s1.port, canvasId);
    const b = connect(s1.port, canvasId);
    const subA = connect(s1.port, canvasId, new Y.Doc(), subName);
    const subB = connect(s1.port, canvasId, new Y.Doc(), subName);
    await until(
      () => settled(a.provider) && settled(b.provider) && settled(subA.provider) && settled(subB.provider),
      "both peers synced",
    );

    // Shared initial state
    const delNoteId = addCard(a.doc, { cardKind: "note", title: "Delete Me", body: "gone-".repeat(400), x: 0, y: 0 }, "local-user");
    const sharedNoteId = addCard(a.doc, { cardKind: "note", title: "Initial Title", body: "v0-".repeat(300), x: 300, y: 0 }, "local-user");
    const checkId = addCard(a.doc, { cardKind: "checklist", title: "Shared List", rows: [{ text: "Row 1", done: false }], x: 600, y: 0 }, "local-user");
    setDocumentText(subA.doc, "Opening paragraph\n\nSecond paragraph", "local-user");

    await until(() => listCards(b.doc).length === 3 && documentText(subB.doc).includes("Second paragraph"), "peer B has initial state");
    const row1Id = cardView(listCards(b.doc).find((c) => c.id === checkId)!).rows[0]!.id;

    // Peer B goes offline holding the pre-compaction state (snapshot un-GC'd state too)
    b.provider.destroy();
    subB.provider.destroy();

    // Meanwhile Peer A deletes delNoteId, repeatedly overwrites sharedNoteId body, edits row1 text, replaces subdoc text
    ops.deleteNodes(a.doc, [delNoteId], "local-user");
    for (let i = 0; i < 10; i++) {
      setCardFields(a.doc, sharedNoteId, { body: `server-rev-${i}-` + "k".repeat(1500) }, "local-user");
    }
    setCardFields(a.doc, sharedNoteId, { body: "Server Final Body" }, "local-user");
    setCardRow(a.doc, checkId, row1Id, { text: "Row 1 edited by A" }, "local-user");
    setDocumentText(subA.doc, "Server rewritten paragraph", "local-user");
    await until(() => settled(a.provider) && settled(subA.provider), "peer A edits flushed");
    a.provider.destroy();
    subA.provider.destroy();
    await s1.stop();

    // Confirm server compacted and GC'd A's overwritten/deleted payloads
    const dbCheck = openCanvasDb(dbPath);
    const compactedBytes = loadDocState(dbCheck, canvasDocName("personal", canvasId))!;
    dbCheck.close();
    expect(Buffer.from(compactedBytes).includes("gone-")).toBe(false);
    expect(Buffer.from(compactedBytes).includes("server-rev-0-")).toBe(false);

    // Offline Peer B makes unsent edits against its older pre-compaction doc
    setCardFields(b.doc, sharedNoteId, { title: "Title From Offline B" }, "local-user");
    setCardRow(b.doc, checkId, row1Id, { done: true }, "local-user");
    const offlineRowId = addCardRow(b.doc, checkId, { text: "Row 2 from B", done: false }, "local-user");
    const offlineNoteId = addCard(b.doc, { cardKind: "note", title: "Offline Note", body: "Keep unsent B body", x: 0, y: 400 }, "local-user");
    const offlineItemId = ops.placeItem(b.doc, { itemId: "img-offline", itemKind: "image", x: 250, y: 400 }, "local-user");
    subB.doc.transact(() => {
      const frag = subB.doc.getXmlFragment("content");
      const p = new Y.XmlElement("paragraph");
      p.insert(0, [new Y.XmlText("Appended by offline B")]);
      frag.insert(frag.length, [p]);
    }, "local-user");

    // Verify open-mode localStorage Y.mergeUpdates compatibility between GC'd server state and older client snapshot
    const oldClientSnapshot = Y.encodeStateAsUpdate(b.doc);
    const mergedOffline = Y.mergeUpdates([compactedBytes, oldClientSnapshot]);
    const mergedDoc = createCanvasDoc();
    Y.applyUpdate(mergedDoc, mergedOffline);
    expect(mergedDoc.store.pendingStructs).toBeNull();
    expect(mergedDoc.store.pendingDs).toBeNull();
    expect(listCards(mergedDoc).some((c) => c.id === offlineNoteId)).toBe(true);
    mergedDoc.destroy();

    // Restart server from GC'd compacted SQLite and reconnect Peer B
    const s2 = await start(dbPath);
    const bReconnect = connect(s2.port, canvasId, b.doc);
    const subBReconnect = connect(s2.port, canvasId, subB.doc, subName);
    const observer = connect(s2.port, canvasId);
    const subObserver = connect(s2.port, canvasId, new Y.Doc(), subName);

    await until(
      () =>
        settled(bReconnect.provider) &&
        settled(subBReconnect.provider) &&
        settled(observer.provider) &&
        settled(subObserver.provider) &&
        listCards(observer.doc).some((c) => c.id === offlineNoteId) &&
        ops.listItemNodes(observer.doc).some((n) => n.id === offlineItemId) &&
        documentText(subObserver.doc).includes("Appended by offline B"),
      "offline B merged into compacted server and broadcast to observer",
    );

    const cards = listCards(observer.doc).map(cardView);
    expect(cards.find((c) => c.id === delNoteId)).toBeUndefined();
    expect(cards.find((c) => c.id === sharedNoteId)).toMatchObject({
      title: "Title From Offline B",
      body: "Server Final Body",
    });
    const checklist = cards.find((c) => c.id === checkId)!;
    expect(checklist.rows.find((r) => r.id === row1Id)).toMatchObject({
      text: "Row 1 edited by A",
      done: true,
    });
    expect(checklist.rows.find((r) => r.id === offlineRowId)).toMatchObject({
      text: "Row 2 from B",
      done: false,
    });
    expect(cards.find((c) => c.id === offlineNoteId)).toMatchObject({
      title: "Offline Note",
      body: "Keep unsent B body",
    });
    expect(documentText(subObserver.doc)).toContain("Server rewritten paragraph");
    expect(documentText(subObserver.doc)).toContain("Appended by offline B");

    bReconnect.provider.destroy();
    subBReconnect.provider.destroy();
    observer.provider.destroy();
    subObserver.provider.destroy();
    await s2.stop();
  });

  it("keeps undo-independent live content intact and remains compatible with a reconnecting client's UndoManager", async () => {
    const dbPath = tempDb();
    const canvasId = "undo-and-live-safety";

    const s1 = await start(dbPath);
    const a = connect(s1.port, canvasId);
    await until(() => settled(a.provider), "initial sync");
    const um = createUndoManager(a.doc, "local-user");
    cleanups.push(() => um.destroy());

    const liveNoteId = addCard(a.doc, { cardKind: "note", title: "Live", body: "Always stays live", x: 0, y: 0 }, "local-user");
    um.stopCapturing();
    const editedNoteId = addCard(a.doc, { cardKind: "note", title: "Editable", body: "v1-before-overwrite", x: 320, y: 0 }, "local-user");
    um.stopCapturing();
    setCardFields(a.doc, editedNoteId, { body: "v2-live-after-overwrite" }, "local-user");
    um.stopCapturing();
    await until(() => settled(a.provider), "edits flushed");

    // Disconnect peer A (keeping its Y.Doc + UndoManager alive) and let server compact & restart
    a.provider.destroy();
    await s1.stop();

    // Fresh client (no undo stack) opens compacted doc: live content is exact, overwritten v1 is GC'd from SQLite
    const s2 = await start(dbPath);
    const fresh = connect(s2.port, canvasId);
    await until(() => settled(fresh.provider) && listCards(fresh.doc).length === 2, "fresh client loaded");
    expect(listCards(fresh.doc).find((c) => c.id === liveNoteId)?.body).toBe("Always stays live");
    expect(listCards(fresh.doc).find((c) => c.id === editedNoteId)?.body).toBe("v2-live-after-overwrite");

    // Peer A reconnects and triggers Undo -> restores v1-before-overwrite cleanly without harming liveNoteId
    const aReconnect = connect(s2.port, canvasId, a.doc);
    await until(() => settled(aReconnect.provider), "peer A reconnected");
    um.undo();
    await until(() => listCards(fresh.doc).find((c) => c.id === editedNoteId)?.body === "v1-before-overwrite", "undo propagated to fresh client");
    expect(listCards(fresh.doc).find((c) => c.id === liveNoteId)?.body).toBe("Always stays live");

    aReconnect.provider.destroy();
    fresh.provider.destroy();
    await s2.stop();
  });

  it("does not drop updates with incomplete causal dependencies during compactDoc", async () => {
    const dbPath = tempDb();
    const s1 = await start(dbPath);
    await s1.stop();

    const canvasId = "incomplete-deps";
    const name = canvasDocName("personal", canvasId);
    const identity = parseDocumentName(name)!;

    const src = createCanvasDoc();
    const n1 = ops.placeItem(src, { itemId: "img-first", itemKind: "image", x: 0, y: 0 }, "local-user");
    const u1 = Y.encodeStateAsUpdate(src);
    const sv1 = Y.encodeStateVector(src);
    const n2 = ops.placeItem(src, { itemId: "img-second", itemKind: "image", x: 100, y: 0 }, "local-user");
    const u2Only = Y.encodeStateAsUpdate(src, sv1); // Missing clock 0..sv1
    src.destroy();

    // Verify u1 alone only contains n1 (so n2 can only come from u2Only)
    const u1Only = createCanvasDoc();
    Y.applyUpdate(u1Only, u1);
    expect(ops.listItemNodes(u1Only).map((n) => n.id)).toEqual([n1]);
    u1Only.destroy();

    const db = openCanvasDb(dbPath);
    try {
      // Store ONLY u2Only (incomplete causal dependency) and compact it
      appendUpdate(db, identity, u2Only);
      compactDoc(db, identity, loadDocState(db, name)!);

      // Later, u1 arrives: merging compacted u2Only + u1 must recover BOTH n1 and n2
      appendUpdate(db, identity, u1);
      const recovered = createCanvasDoc();
      Y.applyUpdate(recovered, loadDocState(db, name)!);
      expect(ops.listItemNodes(recovered).map((n) => n.id).sort()).toEqual([n1, n2].sort());
      recovered.destroy();
    } finally {
      db.close();
    }
  });

  it("withDoc preserves a pending insert (B before A) in SQLite after reload", async () => {
    const dbPath = tempDb();
    const canvasId = "withdoc-pending-insert";
    const s1 = await start(dbPath);
    const grant = fixtureGrant(canvasId);

    const src = createCanvasDoc();
    const idA = ops.placeItem(src, { itemId: "img-a", itemKind: "image", x: 0, y: 0 }, "local-user");
    const uA = Y.encodeStateAsUpdate(src);
    const svA = Y.encodeStateVector(src);
    const idB = ops.placeItem(src, { itemId: "img-b", itemKind: "image", x: 200, y: 0 }, "local-user");
    const uB = Y.encodeStateAsUpdate(src, svA);
    src.destroy();

    await withDoc(s1.hocuspocus, grant.name, grant.checked, (d) => Y.applyUpdate(d, uB));
    await withDoc(s1.hocuspocus, grant.name, grant.checked, (d) => Y.applyUpdate(d, uA));
    await s1.stop();

    const db = openCanvasDb(dbPath);
    try {
      const reloaded = createCanvasDoc();
      Y.applyUpdate(reloaded, loadDocState(db, grant.name)!);
      expect(ops.listItemNodes(reloaded).map((n) => n.id).sort()).toEqual([idA, idB].sort());
      reloaded.destroy();
    } finally {
      db.close();
    }
  });

  it("withDoc preserves a pending delete (delete A before receiving A) in SQLite after reload", async () => {
    const dbPath = tempDb();
    const canvasId = "withdoc-pending-delete";
    const s1 = await start(dbPath);
    const grant = fixtureGrant(canvasId);

    const src = createCanvasDoc();
    const idA = ops.placeItem(src, { itemId: "img-a", itemKind: "image", x: 0, y: 0 }, "local-user");
    const uA = Y.encodeStateAsUpdate(src);
    const svA = Y.encodeStateVector(src);
    ops.deleteNodes(src, [idA], "local-user");
    const uDelA = Y.encodeStateAsUpdate(src, svA);
    src.destroy();

    await withDoc(s1.hocuspocus, grant.name, grant.checked, (d) => Y.applyUpdate(d, uDelA));
    await withDoc(s1.hocuspocus, grant.name, grant.checked, (d) => Y.applyUpdate(d, uA));
    await s1.stop();

    const db = openCanvasDb(dbPath);
    try {
      const reloaded = createCanvasDoc();
      Y.applyUpdate(reloaded, loadDocState(db, grant.name)!);
      expect(ops.listItemNodes(reloaded)).toEqual([]);
      reloaded.destroy();
    } finally {
      db.close();
    }
  });
});
