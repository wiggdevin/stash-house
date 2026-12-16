import { ensurePersonalOwner, getIdentityStore } from "@stash/data";
import { fixtureGrant,startTestSync } from "./fixture";
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as Y from "yjs";
import WebSocket from "ws";
import { UPDATE_REFUSED_REASON, addLayer, addText, canvasDocName, createCanvasDoc, createFrame, createSection, frameChildren, groupNodes, listFrames, ops, setReference } from "@stash/doc";
import { DEFAULT_ALLOWED_ORIGINS, MAX_MESSAGE_BYTES, allowedOrigins, hostAllowed, originAllowed, startSyncServer, type SyncServerHandle } from "../src/server";
import { loadDocState, openCanvasDb, updateCount } from "../src/store";

// This file sets its own origin list, so it passes under any env (a builder shell exports STASH_SYNC_ORIGINS for its
// own web port). The server reads the variable when it starts, after this line runs.
process.env.STASH_SYNC_ORIGINS = DEFAULT_ALLOWED_ORIGINS.join(",");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "stash-sync-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "canvas.db");
}

async function start(dbPath: string): Promise<SyncServerHandle> {
  const identity=getIdentityStore();
  ensurePersonalOwner(identity);
  const s=await startTestSync({identity,dbPath,resolveItem:id=>({id,kind:id==="font-geist"?"font-family":id==="brand-adobe"?"brand-guideline":"image"})});
  cleanups.push(() => s.stop());
  return s;
}

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function connect(port: number, canvasId: string): { provider: HocuspocusProvider; doc: Y.Doc } {
  const doc = createCanvasDoc();
  const provider = new HocuspocusProvider({ url: `ws://127.0.0.1:${port}`, name: canvasDocName("personal",canvasId),token:fixtureGrant(canvasId).token, document: doc });
  cleanups.push(() => provider.destroy());
  return { provider, doc };
}

const settled = (p: HocuspocusProvider) => p.isSynced && p.unsyncedChanges === 0;

describe("sync server", {timeout:70000}, () => {
  it("two providers converge on the same canvas doc", async () => {
    const server = await start(tempDb());
    const a = connect(server.port, "conv");
    const b = connect(server.port, "conv");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");

    const fromA = ops.placeItem(a.doc, { itemId: "savee-a", itemKind: "image", x: 0, y: 0 }, "local-user");
    const fromB = ops.placeItem(b.doc, { itemId: "font-geist", itemKind: "font-family", x: 400, y: 0 }, "agent:test");
    ops.setView(b.doc, fromB, { viewSampleText: "Stash" }, "agent:test");
    ops.moveNodes(a.doc, [fromA], 10, 10, "local-user");

    const ids = (d: Y.Doc) => ops.listItemNodes(d).map((n) => n.id).sort();
    await until(() => ids(a.doc).length === 2 && ids(b.doc).length === 2, "both nodes on both peers");
    expect(ids(a.doc)).toEqual(ids(b.doc));
    await until(() => JSON.stringify(ops.listItemNodes(a.doc)) === JSON.stringify(ops.listItemNodes(b.doc)), "identical node state");
    const font = ops.listItemNodes(a.doc).find((n) => n.id === fromB)!;
    expect(font.viewSampleText).toBe("Stash");
    // The server seeded meta through the ops layer.
    expect(a.doc.getMap("meta").get("schemaVersion")).toBe(1);
  });

  it("the doc survives a server restart", async () => {
    const dbPath = tempDb();
    const first = await start(dbPath);
    const a = connect(first.port, "persist");
    await until(() => settled(a.provider), "initial sync");
    const id = ops.placeItem(a.doc, { itemId: "brand-adobe", itemKind: "brand-guideline", x: 5, y: 6, parts: ["palette", "pages[0]"] }, "local-user");
    const parts = ops.explode(a.doc, id, "local-user");
    await until(() => settled(a.provider), "server acknowledged edits");
    // Updates are appended as they arrive, before any debounced store.
    expect(updateCount(first.db, canvasDocName("personal","persist"))).toBeGreaterThan(0);
    a.provider.destroy();
    await first.stop();

    const raw = openCanvasDb(dbPath);
    const stored = loadDocState(raw, canvasDocName("personal","persist"));
    raw.close();
    expect(stored).not.toBeNull();

    const second = await start(dbPath);
    const b = connect(second.port, "persist");
    await until(() => settled(b.provider) && ops.listItemNodes(b.doc).length === 3, "reloaded doc");
    const nodes = ops.listItemNodes(b.doc);
    expect(nodes.map((n) => n.id).sort()).toEqual([id, ...parts].sort());
    expect(nodes.find((n) => n.id === id)).toMatchObject({ itemId: "brand-adobe", left: 5, top: 6 });
  });

  it("rejects document names outside project:<id>", async () => {
    const server = await start(tempDb());
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({
      url: `ws://127.0.0.1:${server.port}`,
      name: "../etc/passwd",
      document: doc,
    });
    cleanups.push(() => provider.destroy());
    await new Promise((r) => setTimeout(r, 300));
    expect(provider.isSynced).toBe(false);
    expect(server.hocuspocus.getDocumentsCount()).toBe(0);
  });
  it("allows only the web app's own origins", () => {
    expect(originAllowed(undefined)).toBe(true);
    expect(originAllowed("http://127.0.0.1:5330")).toBe(true);
    expect(originAllowed("http://localhost:5330")).toBe(true);
    // Another localhost port is another page (audit 2026-12-08).
    expect(originAllowed("http://localhost:3000")).toBe(false);
    expect(originAllowed("https://evil.example")).toBe(false);
    expect(originAllowed("http://evil.example@127.0.0.1:5330")).toBe(false);
    expect(originAllowed("null")).toBe(false);
    expect(allowedOrigins("http://127.0.0.1:5371, http://localhost:5371/")).toEqual(["http://127.0.0.1:5371", "http://localhost:5371"]);
    expect(allowedOrigins("")).toEqual(DEFAULT_ALLOWED_ORIGINS);
    expect(originAllowed("http://127.0.0.1:5371", allowedOrigins("http://127.0.0.1:5371"))).toBe(true);
    expect(originAllowed("http://127.0.0.1:5330", allowedOrigins("http://127.0.0.1:5371"))).toBe(false);
  });

  it("allows loopback Host headers only", () => {
    expect(hostAllowed(undefined)).toBe(true);
    expect(hostAllowed("127.0.0.1:5331")).toBe(true);
    expect(hostAllowed("localhost:5331")).toBe(true);
    expect(hostAllowed("rebind.evil.example:5331")).toBe(false);
    expect(hostAllowed("evil.example@127.0.0.1")).toBe(false);
  });

  it("refuses a peer update that leaves a node invalid and keeps valid ones", async () => {
    const dbPath = tempDb();
    const server = await start(dbPath);
    const a = connect(server.port, "bad");
    await until(() => settled(a.provider), "initial sync");
    createSection(a.doc, { left: 0, top: 0, name: "ok" }, "local-user");
    await until(() => server.hocuspocus.documents.get(canvasDocName("personal","bad"))?.getMap("sections").size === 1, "valid section applied");
    const id = [...a.doc.getMap("sections").keys()][0]!;
    // A raw write around the ops layer: a section with a non-finite size.
    a.doc.transact(() => (a.doc.getMap("sections").get(id) as Y.Map<unknown>).set("width", Number.POSITIVE_INFINITY), "local-user");
    await new Promise((r) => setTimeout(r, 500));
    await server.stop();
    const db = openCanvasDb(dbPath);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, loadDocState(db, canvasDocName("personal","bad"))!);
    db.close();
    const width = (stored.getMap("sections").get(id) as Y.Map<unknown>).get("width");
    expect(Number.isFinite(width)).toBe(true);
  });

  it("tells the refused peer why its document closed, and keeps serving the other peer", async () => {
    const server = await start(tempDb());
    const a = connect(server.port, "told");
    const b = connect(server.port, "told");
    const reasons: string[] = [];
    a.provider.on("close", ({ event }: { event: { reason: string } }) => reasons.push(event.reason));
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const id = createSection(a.doc, { left: 0, top: 0, name: "ok" }, "local-user");
    await until(() => b.doc.getMap("sections").has(id), "valid section at B");
    a.doc.transact(() => (a.doc.getMap("sections").get(id) as Y.Map<unknown>).set("width", Number.POSITIVE_INFINITY), "local-user");
    await until(() => reasons.length > 0, "close at A");
    expect(reasons).toEqual([UPDATE_REFUSED_REASON]);
    const next = createSection(b.doc, { left: 900, top: 0, name: "next" }, "local-user");
    await until(() => settled(b.provider) && server.hocuspocus.documents.get(canvasDocName("personal","told"))!.getMap("sections").has(next), "B still saves");
  });

  it("syncs a maker frame with a text node and refuses an orphan frame layer (maker layer)", async () => {
    const server = await start(tempDb());
    const a = connect(server.port, "maker");
    const b = connect(server.port, "maker");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const f = createFrame(a.doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, "local-user");
    addText(a.doc, { frameId: f, text: "Hello", width: 400, height: 80 }, "agent:test");
    await until(() => frameChildren(b.doc, f).length === 1, "frame and text on the other peer");
    expect(listFrames(b.doc)[0]).toMatchObject({ id: f, width: 1080, height: 1350 });
    expect(frameChildren(b.doc, f)[0]).toMatchObject({ type: "text", text: "Hello", createdBy: "agent:test" });
    // A raw write around the ops layer: a text node whose parent is not a frame. The server refuses it.
    a.doc.transact(() => {
      const m = new Y.Map<unknown>();
      const t = { ...frameChildren(a.doc, f)[0]!, id: "orphan", parentId: "missing" };
      for (const [k, v] of Object.entries(t)) m.set(k, v);
      a.doc.getMap("artboards").set("orphan", m);
    }, "local-user");
    await new Promise((r) => setTimeout(r, 500));
    expect(server.hocuspocus.documents.get(canvasDocName("personal","maker"))?.getMap("artboards").has("orphan")).toBe(false);
  });

  it("syncs reference notes and groups, and refuses an over-long note (2026-12-12)", async () => {
    const server = await start(tempDb());
    const a = connect(server.port, "notes");
    const b = connect(server.port, "notes");
    await until(() => settled(a.provider) && settled(b.provider), "initial sync");
    const c = ops.placeItem(a.doc, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, width: 200, height: 100, cache: { title: "Synthetic" } }, "local-user");
    setReference(a.doc, c, { referenceNote: "use this layout", referenceRole: "layout" }, "local-user");
    const g = groupNodes(a.doc, [c], "Heroes", "local-user");
    await until(() => (b.doc.getMap("sections").get(g) as Y.Map<unknown> | undefined)?.get("name") === "Heroes", "group at B");
    expect((b.doc.getMap("artboards").get(c) as Y.Map<unknown>).toJSON()).toMatchObject({ parentId: g, referenceNote: "use this layout", referenceRole: "layout" });
    // A raw write around the ops layer: a note past the cap. The server refuses it and closes A's document.
    const reasons: string[] = [];
    a.provider.on("close", ({ event }: { event: { reason: string } }) => reasons.push(event.reason));
    a.doc.transact(() => (a.doc.getMap("artboards").get(c) as Y.Map<unknown>).set("referenceNote", "x".repeat(2001)), "local-user");
    await until(() => reasons.length > 0, "refusal at A");
    expect(reasons[0]).toMatch(/refused/);
    const stored = server.hocuspocus.documents.get(canvasDocName("personal", "notes"))!.getMap("artboards").get(c) as Y.Map<unknown>;
    expect(stored.get("referenceNote")).toBe("use this layout");
  });

  it("refuses a layer whose media is not its item's, and keeps a bound one (audit 2026-12-09 #77)", async () => {
    const item = { id: "img-1", kind: "image", title: "Photo", cover: null, assets: [], payload: { media: { root: "library", path: "media/a.jpg" }, width: 10, height: 10 } };
    const dbPath = tempDb();
    const server = await startTestSync({ identity:getIdentityStore(), dbPath, resolveItem: (id) => (id === "img-1" ? (item as never) : null) });
    cleanups.push(() => server.stop());
    const a = connect(server.port, "bind");
    await until(() => settled(a.provider), "initial sync");
    const f = createFrame(a.doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, "local-user");
    const layer = (doc: Y.Doc, itemId: string, path: string) =>
      addLayer(doc, { frameId: f, width: 100, height: 100, itemId, itemKind: "image", media: { root: "library", path }, mediaKind: "image" }, "local-user");
    const good = layer(a.doc, "img-1", "media/a.jpg");
    await until(() => server.hocuspocus.documents.get(canvasDocName("personal","bind"))?.getMap("artboards").has(good) === true, "bound layer applied");
    // A raw swap: the same item id with another path. The server closes the socket and applies nothing.
    const swapped = layer(a.doc, "img-1", "media/other.jpg");
    await new Promise((r) => setTimeout(r, 500));
    // A second peer sends a layer for an item that does not exist.
    const b = connect(server.port, "bind");
    await until(() => settled(b.provider), "second peer sync");
    const ghost = layer(b.doc, "ghost", "media/a.jpg");
    await new Promise((r) => setTimeout(r, 500));
    await server.stop();
    const db = openCanvasDb(dbPath);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, loadDocState(db, canvasDocName("personal","bind"))!);
    db.close();
    const art = stored.getMap("artboards");
    expect(art.has(good)).toBe(true);
    expect(art.has(swapped)).toBe(false);
    expect(art.has(ghost)).toBe(false);
  });

  it("refuses a socket opened from a foreign page", async () => {
    const server = await start(tempDb());
    const withOrigin = (origin: string) =>
      class extends WebSocket {
        constructor(url: string, protocols?: string | string[]) {
          super(url, protocols, { headers: { origin } });
        }
      };
    let failed = false;
    const doc = createCanvasDoc();
    const socket = (origin: string) => {
      const ws = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.port}`, WebSocketPolyfill: withOrigin(origin) });
      cleanups.push(() => ws.destroy());
      return ws;
    };
    const foreign = new HocuspocusProvider({
      websocketProvider: socket("https://evil.example"),
      name: canvasDocName("personal","foreign"),
      token:fixtureGrant("foreign").token,
      document: doc,
      onAuthenticationFailed: () => {
        failed = true;
      },
    });
    foreign.attach();
    cleanups.push(() => foreign.destroy());
    await until(() => failed, "foreign origin refused");
    expect(foreign.isSynced).toBe(false);

    const local = new HocuspocusProvider({
      websocketProvider: socket("http://127.0.0.1:5330"),
      name: canvasDocName("personal","local"),
      token:fixtureGrant("local").token,
      document: createCanvasDoc(),
    });
    local.attach();
    cleanups.push(() => local.destroy());
    await until(() => local.isSynced, "loopback origin synced");
  });

  it("drops a sync message over the size cap and stores nothing from it", async () => {
    const dbPath = tempDb();
    const server = await start(dbPath);
    const a = connect(server.port, "huge");
    await until(() => settled(a.provider), "initial sync");
    const before = updateCount(server.db, canvasDocName("personal","huge"));
    a.doc.getText("blob").insert(0, "x".repeat(MAX_MESSAGE_BYTES + 1024));
    await new Promise((r) => setTimeout(r, 500));
    const live = server.hocuspocus.documents.get(canvasDocName("personal","huge"));
    expect(live?.getText("blob").length ?? 0).toBe(0);
    expect(updateCount(server.db, canvasDocName("personal","huge"))).toBe(before);
  });
});
