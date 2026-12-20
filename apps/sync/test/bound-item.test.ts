import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { UPDATE_REFUSED_REASON, addText, canvasDocName, createFrame, ops, placeGenerationPlaceholder, type LayerSourceItem } from "@stash/doc";
import { AgentStore, getIdentityStore, mintSyncGrant, Store } from "@stash/data";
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
