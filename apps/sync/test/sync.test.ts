import { ensurePersonalOwner, mintSyncGrant, openIdentityStore, Store } from "@stash/data";
import { UPDATE_REFUSED_REASON, addLayer, addText, canvasDocName, createFrame, createSection, frameChildren, groupNodes, listFrames, ops, setReference } from "@stash/doc";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { SYNC_PORT } from "../src/config";
import { DEFAULT_ALLOWED_ORIGINS, MAX_MESSAGE_BYTES, allowedOrigins, type SyncServerHandle } from "../src/server";
import { updateCount } from "../src/store";
import { createHarness, pause, readRaw, readStoredDoc, setDefaultOrigins, settled, until } from "./harness";

setDefaultOrigins();
const U = "local-user" as const, h = createHarness();
afterEach(h.cleanup);
const resolveItem = (id: string) => ({ id, kind: id === "font-geist" ? "font-family" : id === "brand-adobe" ? "brand-guideline" : "image" }) as never;
const live = (s: SyncServerHandle, id: string) => s.hocuspocus.documents.get(canvasDocName("personal", id));
const pair = async (s: SyncServerHandle, id: string) => [await h.synced(s.port, id), await h.synced(s.port, id)] as const;

describe("sync server", { timeout: 70_000 }, () => {
  it("config defaults to port 5331 and parses STASH_SYNC_ORIGINS", () => {
    expect([SYNC_PORT, allowedOrigins("http://127.0.0.1:5371, http://localhost:5371/"), allowedOrigins("")])
      .toEqual([Number(process.env.STASH_SYNC_PORT ?? 5331), ["http://127.0.0.1:5371", "http://localhost:5371"], DEFAULT_ALLOWED_ORIGINS]);
  });

  it("open-mode grant admits registered canvas, persists edits, and closes on revocation", async () => {
    const identity = openIdentityStore(":memory:"); h.track(() => identity.db.close());
    const scope = ensurePersonalOwner(identity); new Store(scope, identity.db).registerCanvas("one", "One");
    const grant = mintSyncGrant(identity, { ...scope, sessionId: null, canvasId: "one", purpose: "browser", jobId: null }, "open")!;
    const s = await h.start({ identity, mode: "open" }), name = canvasDocName("personal", "one");
    const a = await h.synced(s.port, "one", { docName: name, token: grant.token });
    a.doc.getMap("meta").set("title", "First edit");
    await until(() => !a.provider.hasUnsyncedChanges, "flushed");
    expect(updateCount(s.db, name)).toBeGreaterThan(0);
    identity.db.prepare("UPDATE sync_grants SET revoked_at=1").run();
    await until(() => !live(s, "one")?.getConnectionsCount(), "revoked");
  });

  it("two providers converge on the same canvas doc", async () => {
    const s = await h.start({ resolveItem }), [a, b] = await pair(s, "conv");
    const fromA = ops.placeItem(a.doc, { itemId: "savee-a", itemKind: "image", x: 0, y: 0 }, U);
    const fromB = ops.placeItem(b.doc, { itemId: "font-geist", itemKind: "font-family", x: 400, y: 0 }, "agent:test");
    ops.setView(b.doc, fromB, { viewSampleText: "Stash" }, "agent:test"); ops.moveNodes(a.doc, [fromA], 10, 10, U);
    const ids = (d: Y.Doc) => ops.listItemNodes(d).map((n) => n.id).sort();
    await until(() => ids(a.doc).length === 2 && ids(b.doc).length === 2, "both nodes");
    expect(ids(a.doc)).toEqual(ids(b.doc));
    await until(() => JSON.stringify(ops.listItemNodes(a.doc)) === JSON.stringify(ops.listItemNodes(b.doc)), "identical state");
    expect([ops.listItemNodes(a.doc).find((n) => n.id === fromB)!.viewSampleText, a.doc.getMap("meta").get("schemaVersion")]).toEqual(["Stash", 1]);
  });

  it("survives a server restart", async () => {
    const dbPath = h.tempDb(), docName = canvasDocName("personal", "persist");
    const s1 = await h.start({ dbPath, resolveItem }), a = await h.synced(s1.port, "persist");
    const id = ops.placeItem(a.doc, { itemId: "brand-adobe", itemKind: "brand-guideline", x: 5, y: 6, parts: ["palette", "pages[0]"] }, U);
    const parts = ops.explode(a.doc, id, U);
    await until(() => settled(a.provider), "ack");
    expect(updateCount(s1.db, docName)).toBeGreaterThan(0);
    a.provider.destroy(); await s1.stop();
    expect(readRaw(dbPath, docName)).not.toBeNull();
    const s2 = await h.start({ dbPath, resolveItem }), b = await h.synced(s2.port, "persist");
    await until(() => ops.listItemNodes(b.doc).length === 3, "reloaded");
    const nodes = ops.listItemNodes(b.doc);
    expect(nodes.map((n) => n.id).sort()).toEqual([id, ...parts].sort());
    expect(nodes.find((n) => n.id === id)).toMatchObject({ itemId: "brand-adobe", left: 5, top: 6 });
  });

  it("refuses invalid section update, notifies peer, keeps valid state and serves other peers", async () => {
    const dbPath = h.tempDb(), s = await h.start({ dbPath }), [a, b] = await pair(s, "told");
    const id = createSection(a.doc, { left: 0, top: 0, name: "ok" }, U);
    await until(() => b.doc.getMap("sections").has(id), "valid section at B");
    a.doc.transact(() => (a.doc.getMap("sections").get(id) as Y.Map<unknown>).set("width", Number.POSITIVE_INFINITY), U);
    await until(() => a.closes.length > 0, "close at A");
    expect(a.closes).toEqual([UPDATE_REFUSED_REASON]);
    const next = createSection(b.doc, { left: 900, top: 0, name: "next" }, U);
    await until(() => settled(b.provider) && live(s, "told")!.getMap("sections").has(next), "B saves");
    await s.stop();
    expect(Number.isFinite(readStoredDoc(dbPath, canvasDocName("personal", "told"), (d) => (d.getMap("sections").get(id) as Y.Map<unknown>).get("width")))).toBe(true);
  });

  it("syncs maker frame with text and refuses orphan frame layer", async () => {
    const s = await h.start(), [a, b] = await pair(s, "maker");
    const f = createFrame(a.doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, U);
    addText(a.doc, { frameId: f, text: "Hello", width: 400, height: 80 }, "agent:test");
    await until(() => frameChildren(b.doc, f).length === 1, "frame and text at B");
    expect(listFrames(b.doc)[0]).toMatchObject({ id: f, width: 1080, height: 1350 });
    expect(frameChildren(b.doc, f)[0]).toMatchObject({ type: "text", text: "Hello", createdBy: "agent:test" });
    a.doc.transact(() => {
      const m = new Y.Map<unknown>();
      for (const [k, v] of Object.entries({ ...frameChildren(a.doc, f)[0]!, id: "orphan", parentId: "missing" })) m.set(k, v);
      a.doc.getMap("artboards").set("orphan", m);
    }, U);
    await pause(500);
    expect(live(s, "maker")?.getMap("artboards").has("orphan")).toBe(false);
  });

  it("syncs reference notes and groups, and refuses an over-long note", async () => {
    const s = await h.start(), [a, b] = await pair(s, "notes");
    const c = ops.placeItem(a.doc, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, width: 200, height: 100, cache: { title: "Synthetic" } }, U);
    setReference(a.doc, c, { referenceNote: "use this layout", referenceRole: "layout" }, U);
    const g = groupNodes(a.doc, [c], "Heroes", U);
    await until(() => (b.doc.getMap("sections").get(g) as Y.Map<unknown> | undefined)?.get("name") === "Heroes", "group at B");
    expect((b.doc.getMap("artboards").get(c) as Y.Map<unknown>).toJSON()).toMatchObject({ parentId: g, referenceNote: "use this layout", referenceRole: "layout" });
    a.doc.transact(() => (a.doc.getMap("artboards").get(c) as Y.Map<unknown>).set("referenceNote", "x".repeat(2001)), U);
    await until(() => a.closes.length > 0, "refusal at A");
    expect(a.closes[0]).toMatch(/refused/);
    expect((live(s, "notes")!.getMap("artboards").get(c) as Y.Map<unknown>).get("referenceNote")).toBe("use this layout");
  });

  it("refuses a layer whose media is not its item's and keeps a bound one", async () => {
    const item = { id: "img-1", kind: "image", title: "Photo", cover: null, assets: [], payload: { media: { root: "library", path: "media/a.jpg" }, width: 10, height: 10 } };
    const dbPath = h.tempDb(), s = await h.start({ dbPath, resolveItem: (id) => (id === "img-1" ? (item as never) : null) });
    const a = await h.synced(s.port, "bind"), f = createFrame(a.doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, U);
    const layer = (doc: Y.Doc, itemId: string, path: string) => addLayer(doc, { frameId: f, width: 100, height: 100, itemId, itemKind: "image", media: { root: "library", path }, mediaKind: "image" }, U);
    const good = layer(a.doc, "img-1", "media/a.jpg");
    await until(() => live(s, "bind")?.getMap("artboards").has(good) === true, "bound layer");
    const swapped = layer(a.doc, "img-1", "media/other.jpg"); await pause(500);
    const b = await h.synced(s.port, "bind"), ghost = layer(b.doc, "ghost", "media/a.jpg"); await pause(500);
    await s.stop();
    readStoredDoc(dbPath, canvasDocName("personal", "bind"), (d) => expect([d.getMap("artboards").has(good), d.getMap("artboards").has(swapped), d.getMap("artboards").has(ghost)]).toEqual([true, false, false]));
  });

  it("rejects bad doc names, foreign origins, and oversize messages while admitting loopback", async () => {
    const s = await h.start();
    const badName = h.connect(s.port, "bad-name", { docName: "../etc/passwd", token: "" });
    await pause(300);
    expect([badName.provider.isSynced, s.hocuspocus.getDocumentsCount()]).toEqual([false, 0]);
    const foreign = h.connect(s.port, "foreign", { websocketProvider: h.ws(s.port, { origin: "https://evil.example" }) });
    await until(foreign.failed, "foreign refused");
    expect(foreign.provider.isSynced).toBe(false);
    await h.synced(s.port, "local", { websocketProvider: h.ws(s.port, { origin: "http://127.0.0.1:5330" }) });
    const a = await h.synced(s.port, "huge"), docName = canvasDocName("personal", "huge"), before = updateCount(s.db, docName);
    a.doc.getText("blob").insert(0, "x".repeat(MAX_MESSAGE_BYTES + 1024));
    await pause(500);
    expect([live(s, "huge")?.getText("blob").length ?? 0, updateCount(s.db, docName)]).toEqual([0, before]);
  });
});
