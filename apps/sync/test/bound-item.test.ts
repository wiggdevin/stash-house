import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { UPDATE_REFUSED_REASON, addLayer, addText, canvasDocName, createFrame, ops, placeGenerationPlaceholder, type LayerSourceItem } from "@stash/doc";
import { AgentStore, buildUserItem, getIdentityStore, mintSyncGrant, Store } from "@stash/data";
import type { DatabaseSync } from "node:sqlite";
import type { GenJob } from "@stash/schema";
import type { SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, seedGoogleIdentity, setDefaultOrigins, settled, until } from "./harness";

// Review of #5 at e774078, blocker 2. The server checked an update's item bindings, then took the store transaction to
// store it. In between, the undo route could check the saved canvases, see no placement and delete the item, and the
// server then stored the placement it had already checked: a node bound to an item the store no longer has. Each
// binding the check read (an item node's item, a text node's font) is now read again inside the transaction that stores
// the update, and a binding that changed in between refuses it.
setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const U = "local-user" as const;
const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc | undefined;
const art = (d: Y.Doc | undefined, id: string) => (d?.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;

/**
 * The store as the server reads it: items by id, each read noted with whether the store was inside a transaction. An
 * id in `removeAfterRead` (or `changeAfterRead`, or `afterRead`) is removed (or replaced, or acted on) right after its
 * next read, as another writer would between the check and the store. An id in `failInTransaction` cannot be read inside
 * a store transaction, as when the store fails under the lock.
 */
function itemStore(items: LayerSourceItem[]) {
  const byId = new Map(items.map((i) => [i.id, i])), reads: { id: string; inTransaction: boolean }[] = [];
  const removeAfterRead = new Set<string>(), changeAfterRead = new Map<string, LayerSourceItem>(), afterRead = new Map<string, () => void>();
  const failInTransaction = new Set<string>();
  const resolveItem = (id: string): LayerSourceItem | null => {
    const inTransaction = getIdentityStore().db.isTransaction;
    reads.push({ id, inTransaction });
    if (inTransaction && failInTransaction.has(id)) throw new Error("the store cannot be read");
    const item = byId.get(id) ?? null;
    if (removeAfterRead.delete(id)) byId.delete(id); // the undo deletes it right after this read: before the update is stored
    const next = changeAfterRead.get(id);
    if (next) { changeAfterRead.delete(id); byId.set(id, next); }
    const then = afterRead.get(id);
    if (then) { afterRead.delete(id); then(); }
    return item;
  };
  return { resolveItem, reads, removeAfterRead, changeAfterRead, afterRead, failInTransaction };
}

describe("review of #5 at e774078, blocker 2: a binding is read again where the update is stored", { timeout: 40_000 }, () => {
  it.each(["an item node", "a text node's font"] as const)("refuses %s whose item is removed after the check and before the store, and stores nothing", async (what) => {
    const store = itemStore([{ id: "gone", kind: what === "an item node" ? "image" : "font-family" }]);
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = `bound-${what.split(" ")[1]}`, name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    let id: string;
    if (what === "an item node") {
      store.removeAfterRead.add("gone");
      id = ops.placeItem(p.doc, { itemId: "gone", itemKind: "image", x: 0, y: 0 }, U);
    } else {
      const f = createFrame(p.doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
      id = addText(p.doc, { frameId: f, text: "Hello", width: 200, height: 50 }, U);
      await until(() => settled(p.provider) && art(liveDoc(s, name), id) !== undefined, "the text stored");
      store.removeAfterRead.add("gone");
      p.doc.transact(() => (p.doc.getMap("artboards").get(id) as Y.Map<unknown>).set("fontItemId", "gone"), U);
    }
    await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(p.closes[0]).toBe(UPDATE_REFUSED_REASON);
    expect(store.reads.filter((r) => r.id === "gone").map((r) => r.inTransaction)).toEqual([false, true]); // the check, then the store
    await pause(200);
    const held = (d: Y.Doc | undefined) => (what === "an item node" ? art(d, id) : art(d, id)?.fontItemId ?? null);
    expect(held(liveDoc(s, name))).toBe(what === "an item node" ? undefined : null);
    expect(readStoredDoc(s.db, name, (d) => held(d))).toBe(what === "an item node" ? undefined : null);
  });

  it("refuses a placement whose item changed kind after the check and before the store", async () => {
    const store = itemStore([{ id: "turned", kind: "image" }]);
    store.changeAfterRead.set("turned", { id: "turned", kind: "video" });
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = "bound-changed", name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    const id = ops.placeItem(p.doc, { itemId: "turned", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(p.closes[0]).toBe(UPDATE_REFUSED_REASON);
    await pause(200);
    expect(art(liveDoc(s, name), id)).toBeUndefined();
    expect(readStoredDoc(s.db, name, (d) => art(d, id))).toBeUndefined();
  });

  // A node's subdocument is read from the store too. Here its registration is removed between the check and the store
  // (in the same gap, right after the check reads the node's item, which comes after the subdocument).
  it("refuses a node whose subdocument is unregistered after the check and before the store", async () => {
    const store = itemStore([{ id: "carrier", kind: "image" }]);
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = "bound-subdoc", name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId), db = getIdentityStore().db, guid = "subdocrace1";
    db.prepare("INSERT OR IGNORE INTO canvas_subdocs VALUES (?,?,?)").run("personal", canvasId, guid);
    store.afterRead.set("carrier", () => { db.prepare("DELETE FROM canvas_subdocs WHERE workspace_id=? AND canvas_id=? AND guid=?").run("personal", canvasId, guid); });
    let id = "";
    p.doc.transact(() => {
      id = ops.placeItem(p.doc, { itemId: "carrier", itemKind: "image", x: 0, y: 0 }, U);
      (p.doc.getMap("artboards").get(id) as Y.Map<unknown>).set("subdocGuid", guid);
    }, U);
    await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(p.closes[0]).toBe(UPDATE_REFUSED_REASON);
    expect(store.reads.filter((r) => r.id === "carrier").map((r) => r.inTransaction)).toEqual([false, true]);
    await pause(200);
    expect(art(liveDoc(s, name), id)).toBeUndefined();
    expect(readStoredDoc(s.db, name, (d) => art(d, id))).toBeUndefined();
  });

  // A read that fails where the update is stored is answered as a read that fails in the check: the connection closes
  // with 1013 ("Canvas item lookup unavailable", the provider reconnects) and nothing is stored.
  it("refuses an update whose item cannot be read again inside the store transaction, as a failed check does", async () => {
    const store = itemStore([{ id: "unread", kind: "image" }]);
    store.failInTransaction.add("unread");
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = "bound-unread", name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    const id = ops.placeItem(p.doc, { itemId: "unread", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(p.closes[0]).toBe("Canvas item lookup unavailable");
    expect(store.reads.filter((r) => r.id === "unread").map((r) => r.inTransaction)).toEqual([false, true]);
    await pause(200);
    expect(art(liveDoc(s, name), id)).toBeUndefined();
    expect(readStoredDoc(s.db, name, (d) => art(d, id))).toBeUndefined();
  });

  // A generation placeholder may name an item that does not exist yet, while its job is running. The job is read again
  // where the update is stored too: here it ends in the gap, right after the check reads the next node's item.
  it("refuses a generation placeholder whose job ended after the check and before the store", async () => {
    const f = seedGoogleIdentity(h.track), scope = { workspaceId: "W1", userId: "A" }, t = new Date().toISOString();
    const job: GenJob = { id: "g_" + "c".repeat(32), status: "in_progress", mode: "generate", provider: "mock", model: "fixture", prompt: "synthetic", sources: [], credits: 0, itemId: "u_" + "d".repeat(32), canvasId: "same", nodeId: null, requestedBy: "user", errorCode: null, createdAt: t, updatedAt: t };
    new AgentStore(new Store(scope, f.db)).putJob(job);
    const reads: { id: string; inTransaction: boolean }[] = [];
    const s = await h.start({
      identity: f.identity, mode: "google", canonicalOrigin: "https://stash.example.test", dbPath: h.tempDb("bound-job-"),
      resolveItem: (id) => {
        reads.push({ id, inTransaction: f.db.isTransaction });
        if (id === "after" && !f.db.isTransaction) f.db.prepare("UPDATE generation_jobs SET status='failure' WHERE id=?").run(job.id);
        return id === "after" ? { id, kind: "image" } : null;
      },
    });
    const name = canvasDocName("W1", "same"), grant = mintSyncGrant(f.identity, { ...scope, sessionId: null, canvasId: "same", purpose: "job", jobId: job.id }, "google")!;
    const p = await h.synced(s.port, "same", { docName: name, token: grant.token }, 4000);
    let placeholder = "", after = "";
    p.doc.transact(() => {
      placeholder = placeGenerationPlaceholder(p.doc, { itemId: job.itemId, jobId: job.id, name: "Pending", width: 100, height: 100, x: 0, y: 0 }, "server");
      after = ops.placeItem(p.doc, { itemId: "after", itemKind: "image", x: 300, y: 0 }, "server");
    }, "server");
    await until(() => !s.hocuspocus.documents.get(name)?.getConnectionsCount(), "the refusal", 5000);
    p.provider.destroy();
    // The check read the job's item (missing, so the running job counts), then the next item. Inside the store
    // transaction the job's grant is checked again first, and it refuses before any item is read again.
    expect(reads).toEqual([{ id: job.itemId, inTransaction: false }, { id: "after", inTransaction: false }]);
    expect(f.db.prepare("SELECT status FROM generation_jobs WHERE id=?").get(job.id)?.status).toBe("failure");
    const held = (d: Y.Doc | undefined) => [placeholder, after].map((id) => art(d, id) !== undefined);
    expect(held(liveDoc(s, name))).toEqual([false, false]);
    expect(readStoredDoc(s.db, name, held)).toEqual([false, false]);
  });

  it("stores a binding whose item stays, read once by the check and once more inside the store transaction", async () => {
    const store = itemStore([{ id: "kept", kind: "image" }]);
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = "bound-kept", name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    const id = ops.placeItem(p.doc, { itemId: "kept", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(p.provider) && art(liveDoc(s, name), id) !== undefined, "the placement stored");
    expect(p.closes).toEqual([]);
    expect(store.reads.filter((r) => r.id === "kept").map((r) => r.inTransaction)).toEqual([false, true]);
    expect(readStoredDoc(s.db, name, (d) => art(d, id)?.itemId)).toBe("kept");
  });
});

/**
 * Runs `hook(sql, inTransaction)` after each query `db` makes whose SQL matches `match`, and throws instead of running one
 * when `fail(sql, inTransaction)` says so: another writer, or a store that cannot be read, at a given step.
 */
function watchQueries(track: (fn: () => unknown) => void, db: DatabaseSync, match: RegExp, o: { hook?: (sql: string, inTransaction: boolean) => void; fail?: (sql: string, inTransaction: boolean) => boolean }) {
  const prepare = db.prepare;
  const seen: { sql: string; inTransaction: boolean }[] = [];
  db.prepare = function (this: DatabaseSync, sql: string) {
    const st = prepare.call(db, sql);
    if (!match.test(sql)) return st;
    const wrap = <F extends (...a: never[]) => unknown>(f: F) => ((...a: Parameters<F>) => {
      const inTransaction = db.isTransaction;
      if (o.fail?.(sql, inTransaction)) throw new Error("the store cannot be read");
      seen.push({ sql, inTransaction });
      const out = f.apply(st, a);
      o.hook?.(sql, inTransaction);
      return out;
    }) as F;
    return Object.assign(Object.create(st), { get: wrap(st.get.bind(st) as never), all: wrap(st.all.bind(st) as never), run: st.run.bind(st) });
  } as typeof db.prepare;
  track(() => { db.prepare = prepare; });
  return seen;
}
/** A running generation job of user A in W1 for canvas "same", and a job grant for it, as the generation worker has. */
function runningJob(track: (fn: () => unknown) => void) {
  const f = seedGoogleIdentity(track), scope = { workspaceId: "W1", userId: "A" }, t = new Date().toISOString();
  const job: GenJob = { id: "g_" + "e".repeat(32), status: "in_progress", mode: "generate", provider: "mock", model: "fixture", prompt: "synthetic", sources: [], credits: 0, itemId: "u_" + "f".repeat(32), canvasId: "same", nodeId: null, requestedBy: "user", errorCode: null, createdAt: t, updatedAt: t };
  new AgentStore(new Store(scope, f.db)).putJob(job);
  const name = canvasDocName("W1", "same"), grant = mintSyncGrant(f.identity, { ...scope, sessionId: null, canvasId: "same", purpose: "job", jobId: job.id }, "google")!;
  return { f, scope, job, name, grant, google: { identity: f.identity, mode: "google" as const, canonicalOrigin: "https://stash.example.test" } };
}
const LOOKUP_UNAVAILABLE = "Canvas item lookup unavailable";
const imageAt = (id: string, path: string, more: Partial<LayerSourceItem> = {}): LayerSourceItem => ({ id, kind: "image", payload: { media: { root: "library", path } }, ...more });
/** A frame with a layer of item `itemId` (its media at `path`) and an item node of the same item, in one update. */
function layerAndNode(doc: Y.Doc, itemId: string, path: string, first: "layer" | "node" = "layer") {
  let layer = "", node = "";
  doc.transact(() => {
    if (first === "node") node = ops.placeItem(doc, { itemId, itemKind: "image", x: 2000, y: 0 }, U);
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    layer = addLayer(doc, { frameId: f, itemId, itemKind: "image", media: { root: "library", path }, mediaKind: "image", x: 0, y: 0, width: 100, height: 100 }, U);
    if (first === "layer") node = ops.placeItem(doc, { itemId, itemKind: "image", x: 2000, y: 0 }, U);
  }, U);
  return { layer, node };
}

describe("review of e44987f: one read per item, compared where the update is stored for what each binding reads", { timeout: 40_000 }, () => {
  // Blocker 3. The layer's lookup read the item first; another writer then changed its media, the item node's lookup read
  // it again, and the store kept that second read, which the store transaction then matched: the layer was stored
  // pointing at media the item no longer has. Every lookup of an item in one check now gets the first read.
  it("refuses a layer and an item node of the same item whose media changed between their lookups, and stores neither", async () => {
    const store = itemStore([imageAt("both", "media/a.jpg")]);
    store.changeAfterRead.set("both", imageAt("both", "media/b.jpg"));
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = "bound-twice", name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    const t = layerAndNode(p.doc, "both", "media/a.jpg");
    await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(p.closes[0]).toBe(UPDATE_REFUSED_REASON);
    expect(store.reads.filter((r) => r.id === "both").map((r) => r.inTransaction)).toEqual([false, true]); // one read for both bindings
    await pause(200);
    const held = (d: Y.Doc | undefined) => [art(d, t.layer), art(d, t.node)];
    expect(held(liveDoc(s, name))).toEqual([undefined, undefined]);
    expect(readStoredDoc(s.db, name, held)).toEqual([undefined, undefined]);
  });

  // Each binding keeps what it read of the item, whichever the check reaches first: here the item node (it reads the
  // kind) before the layer (it reads the media), and the media changes between the check and the store.
  it("refuses a change to the layer's media when the check reaches the item node of the same item first", async () => {
    const store = itemStore([imageAt("first", "media/a.jpg")]);
    store.changeAfterRead.set("first", imageAt("first", "media/b.jpg"));
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = "bound-node-first", name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    const t = layerAndNode(p.doc, "first", "media/a.jpg", "node");
    await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(p.closes).toEqual([UPDATE_REFUSED_REASON]);
    expect(store.reads.filter((r) => r.id === "first").map((r) => r.inTransaction)).toEqual([false, true]);
    await pause(200);
    expect(readStoredDoc(s.db, name, (d) => [art(d, t.layer), art(d, t.node)])).toEqual([undefined, undefined]);
  });

  // Warning 1: a change to a field no binding reads (the title, here) no longer refuses a valid placement.
  it.each([
    ["its title", true, imageAt("calm", "media/a.jpg", { title: "Renamed" })],
    ["a payload field no binding reads", true, { ...imageAt("calm", "media/a.jpg"), payload: { media: { root: "library", path: "media/a.jpg" }, width: 640 } }],
    ["its cover", false, imageAt("calm", "media/a.jpg", { cover: { media: { root: "library", path: "media/c.jpg" }, width: 10, height: 10 } })],
    ["the layer's media", false, imageAt("calm", "media/b.jpg")],
    ["its kind", false, { ...imageAt("calm", "media/a.jpg"), kind: "video" as const }],
  ] as const)("a change to %s between the check and the store (stored: %s)", async (what, stored, next) => {
    // The layer has no part: it reads the item's id, kind, media, poster and cover. The item node shows no cover: it
    // reads the kind. The cover row is refused for the layer's sake.
    const store = itemStore([imageAt("calm", "media/a.jpg")]);
    store.changeAfterRead.set("calm", next as LayerSourceItem);
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = `bound-calm-${what.replace(/[^a-z]/g, "")}`, name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId);
    const t = layerAndNode(p.doc, "calm", "media/a.jpg");
    if (stored) await until(() => settled(p.provider) && art(liveDoc(s, name), t.node) !== undefined, "the update stored");
    else await until(() => p.closes.length > 0, "the refusal");
    p.provider.destroy();
    expect(store.reads.filter((r) => r.id === "calm").map((r) => r.inTransaction)).toEqual([false, true]);
    await pause(200);
    const held = (d: Y.Doc | undefined) => [art(d, t.layer) !== undefined, art(d, t.node) !== undefined];
    expect(readStoredDoc(s.db, name, held)).toEqual([stored, stored]);
    expect(p.closes).toEqual(stored ? [] : [UPDATE_REFUSED_REASON]);
  });

  // Warning 2: a subdocument or reserved-job lookup that fails is answered as a failed item lookup (1013, the provider
  // reconnects), in the check and inside the store transaction, and nothing is stored.
  it.each([["in the check", false], ["inside the store transaction", true]] as const)("answers a subdocument lookup that fails %s with 1013", async (_when, inTx) => {
    const store = itemStore([{ id: "carrier", kind: "image" }]);
    const s = await h.start({ resolveItem: store.resolveItem }), canvasId = `bound-subdoc-fail-${inTx}`, name = canvasDocName("personal", canvasId);
    const p = await h.synced(s.port, canvasId), db = getIdentityStore().db, guid = "subdocfail1";
    db.prepare("INSERT OR IGNORE INTO canvas_subdocs VALUES (?,?,?)").run("personal", canvasId, guid);
    watchQueries(h.track, db, /FROM canvas_subdocs/, { fail: (_sql, t) => t === inTx });
    let id = "";
    p.doc.transact(() => {
      id = ops.placeItem(p.doc, { itemId: "carrier", itemKind: "image", x: 0, y: 0 }, U);
      (p.doc.getMap("artboards").get(id) as Y.Map<unknown>).set("subdocGuid", guid);
    }, U);
    await until(() => p.closes.length > 0, "the close");
    p.provider.destroy();
    expect(p.closes[0]).toBe(LOOKUP_UNAVAILABLE);
    await pause(200);
    expect(readStoredDoc(s.db, name, (d) => art(d, id))).toBeUndefined();
  });

  it.each([["in the check", false], ["inside the store transaction", true]] as const)("answers a reserved job lookup that fails %s with 1013", async (_when, inTx) => {
    const j = runningJob(h.track);
    const s = await h.start({ ...j.google, dbPath: h.tempDb("bound-job-fail-"), resolveItem: () => null });
    watchQueries(h.track, j.f.db, /FROM generation_jobs .*item_id=\?/, { fail: (_sql, t) => t === inTx });
    const p = await h.synced(s.port, "same", { docName: j.name, token: j.grant.token }, 4000);
    const id = placeGenerationPlaceholder(p.doc, { itemId: j.job.itemId, jobId: j.job.id, name: "Pending", width: 100, height: 100, x: 0, y: 0 }, "server");
    await until(() => p.closes.length > 0, "the close");
    p.provider.destroy();
    expect(p.closes[0]).toBe(LOOKUP_UNAVAILABLE);
    await pause(200);
    expect(readStoredDoc(s.db, j.name, (d) => art(d, id))).toBeUndefined();
  });

  // Warning 4: the job stays running, but by the time the update is stored it is for another item. The grant check
  // inside the transaction passes; the reserved item check refuses.
  it("refuses a generation placeholder whose running job names another item by the time the update is stored", async () => {
    const j = runningJob(h.track);
    const s = await h.start({ ...j.google, dbPath: h.tempDb("bound-job-moved-"), resolveItem: () => null });
    let moved = false;
    watchQueries(h.track, j.f.db, /FROM generation_jobs .*item_id=\?/, { hook: (_sql, t) => { if (!t && !moved) { moved = true; j.f.db.prepare("UPDATE generation_jobs SET item_id=? WHERE id=?").run("u_" + "9".repeat(32), j.job.id); } } });
    const p = await h.synced(s.port, "same", { docName: j.name, token: j.grant.token }, 4000);
    const id = placeGenerationPlaceholder(p.doc, { itemId: j.job.itemId, jobId: j.job.id, name: "Pending", width: 100, height: 100, x: 0, y: 0 }, "server");
    await until(() => !s.hocuspocus.documents.get(j.name)?.getConnectionsCount(), "the refusal", 5000);
    p.provider.destroy();
    expect(moved).toBe(true);
    expect(j.f.db.prepare("SELECT status FROM generation_jobs WHERE id=?").get(j.job.id)?.status).toBe("in_progress");
    await pause(200);
    expect(readStoredDoc(s.db, j.name, (d) => art(d, id))).toBeUndefined();
  });

  // Warning 3: the store's own reader (no resolveItem). The check reads each item as a binding names it; the store
  // transaction reads them all again 500 to a query, as the stored text, and parses only one whose text changed.
  it("reads the items of an update again from the store in one query per 500, and compares only what the bindings read", async () => {
    const j = runningJob(h.track), store = new Store(j.scope, j.f.db), n = 600;
    const put = (id: string, title: string, path: string) => store.putItem(buildUserItem({ kind: "image", title, payload: { media: { root: "remote", url: `https://fixture.invalid/${path}` }, width: 100, height: 100 } }, { id }));
    const ids = Array.from({ length: n }, (_, i) => `u_${String(i).padStart(32, "0")}`);
    for (const id of ids) put(id, "Item", "a.png");
    const s = await h.start({ ...j.google, dbPath: h.tempDb("bound-batch-"), resolveItem: undefined });
    let renamed = false;
    const seen = watchQueries(h.track, j.f.db, /FROM items WHERE workspace_id = :workspace AND id IN/, {
      hook: (_sql, t) => { if (!t && !renamed) { renamed = true; put(ids[0]!, "Renamed in the gap", "a.png"); } },
    });
    const p = await h.synced(s.port, "same", { docName: j.name, token: j.grant.token }, 4000);
    const placed: string[] = [];
    p.doc.transact(() => { ids.forEach((id, i) => placed.push(ops.placeItem(p.doc, { itemId: id, itemKind: "image", x: (i % 30) * 300, y: Math.floor(i / 30) * 300 }, "server"))); }, "server");
    await until(() => settled(p.provider) && readStoredDoc(s.db, j.name, (d) => art(d, placed[n - 1]!) !== undefined), "the update stored", 15_000);
    expect(p.closes).toEqual([]);
    expect(renamed).toBe(true);
    expect(seen.filter((q) => !q.inTransaction)).toHaveLength(n); // the check: one lookup per item
    expect(seen.filter((q) => q.inTransaction)).toHaveLength(2); // the store transaction: 500, then 100
    p.provider.destroy();
  });
});
