// Read-only observe connections (Slice A, 2026-12-12). Fixtures are synthetic.
import { ensurePersonalOwner, getIdentityStore } from "@stash/data";
import { fixtureGrant, startTestSync } from "./fixture";
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { canvasDocName, createCanvasDoc, ops } from "@stash/doc";
import { DEFAULT_ALLOWED_ORIGINS, type SyncServerHandle } from "../src/server";
import { loadDocState, updateCount } from "../src/store";

process.env.STASH_SYNC_ORIGINS = DEFAULT_ALLOWED_ORIGINS.join(",");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "stash-observe-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "canvas.db");
}
async function start(): Promise<SyncServerHandle> {
  const identity = getIdentityStore();
  ensurePersonalOwner(identity);
  const s = await startTestSync({ identity, dbPath: tempDb(), resolveItem: id => ({ id, kind: "image" }) });
  cleanups.push(() => s.stop());
  return s;
}
async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
}
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

type Peer = { provider: HocuspocusProvider; doc: Y.Doc; failed: () => boolean; closes: string[] };
function peer(port: number, canvasId: string, query = ""): Peer {
  const doc = createCanvasDoc();
  let failed = false;
  const closes: string[] = [];
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}${query}`, name: canvasDocName("personal", canvasId), token: fixtureGrant(canvasId).token,
    document: doc, onAuthenticationFailed: () => { failed = true; },
    onClose: ({ event }) => { closes.push(String(event.reason)); },
  });
  cleanups.push(() => provider.destroy());
  return { provider, doc, failed: () => failed, closes };
}
const observe = (port: number, canvasId: string) => peer(port, canvasId, "?stash_access=observe");
const settled = (p: HocuspocusProvider) => p.isSynced && p.unsyncedChanges === 0;

function revisionOf(state: Uint8Array | null): string {
  const d = new Y.Doc();
  if (state) Y.applyUpdate(d, state);
  const out = createHash("sha256").update(Y.encodeSnapshot(Y.snapshot(d))).digest("hex");
  d.destroy();
  return out;
}
function materialized(state: Uint8Array | null): string {
  const d = new Y.Doc();
  if (state) Y.applyUpdate(d, state);
  const out = JSON.stringify({ nodes: ops.listItemNodes(d), meta: d.getMap("meta").toJSON() });
  d.destroy();
  return out;
}
/** Count, materialized state and revision, taken only once the document has unloaded (any pending store has run). */
async function settledBaseline(server: SyncServerHandle, name: string) {
  await until(() => !server.hocuspocus.documents.has(name), "document unloaded after the last disconnect");
  const state = loadDocState(server.db, name);
  return { count: updateCount(server.db, name), state: materialized(state), revision: revisionOf(state) };
}

/** Seed an initialized canvas with one placed item and return its settled baseline. */
async function seeded(server: SyncServerHandle, canvasId: string) {
  const name = canvasDocName("personal", canvasId);
  const w = peer(server.port, canvasId);
  await until(() => settled(w.provider), "writer sync");
  ops.placeItem(w.doc, { itemId: "syn-seed", itemKind: "image", x: 0, y: 0 }, "local-user");
  await until(() => settled(w.provider), "writer acknowledged");
  w.provider.destroy();
  return { name, before: await settledBaseline(server, name) };
}

describe("observe connections", { timeout: 60000 }, () => {
  it("an observer reads an initialized canvas with readonly scope and changes nothing stored", async () => {
    const server = await start();
    const { name, before } = await seeded(server, "obs-read");
    expect(before.count).toBeGreaterThan(0);
    const o = observe(server.port, "obs-read");
    await until(() => o.provider.isSynced, "observer sync");
    expect(o.provider.authorizedScope).toBe("readonly");
    expect(ops.listItemNodes(o.doc).map(n => n.itemId)).toEqual(["syn-seed"]);
    o.provider.destroy();
    expect(await settledBaseline(server, name)).toEqual(before);
  });

  it("an observer's own update is never stored or broadcast (flag survives the recheck)", async () => {
    const server = await start();
    const { name, before } = await seeded(server, "obs-write");
    const browser = peer(server.port, "obs-write");
    const o = observe(server.port, "obs-write");
    await until(() => settled(browser.provider) && o.provider.isSynced, "both synced");
    ops.placeItem(o.doc, { itemId: "syn-observer", itemKind: "image", x: 10, y: 10 }, "local-user");
    await pause(800);
    expect(ops.listItemNodes(browser.doc).map(n => n.itemId)).toEqual(["syn-seed"]);
    expect(updateCount(server.db, name)).toBe(before.count);
    o.provider.destroy();
    browser.provider.destroy();
    expect(await settledBaseline(server, name)).toEqual(before);
  });

  it("a normal peer still writes while an observer is connected, and the observer receives it", async () => {
    const server = await start();
    const { name, before } = await seeded(server, "obs-live");
    const o = observe(server.port, "obs-live");
    const browser = peer(server.port, "obs-live");
    await until(() => settled(browser.provider) && o.provider.isSynced, "both synced");
    ops.placeItem(browser.doc, { itemId: "syn-live", itemKind: "image", x: 40, y: 0 }, "local-user");
    await until(() => settled(browser.provider), "browser write acknowledged");
    await until(() => ops.listItemNodes(o.doc).some(n => n.itemId === "syn-live"), "observer receives the write");
    expect(updateCount(server.db, name)).toBeGreaterThan(before.count);
  });

  it("an observer that passes the initialized precheck at authentication but whose load needs initialization fails and appends nothing", async () => {
    const server = await start();
    const { name } = await seeded(server, "obs-race-init");
    // Runs after the server's own onAuthenticate (its precheck already passed): the stored rows vanish before the load.
    server.hocuspocus.configuration.extensions.push({
      async onAuthenticate({ documentName, requestParameters }: { documentName: string; requestParameters: URLSearchParams }) {
        if (documentName === name && requestParameters.get("stash_access") === "observe") server.db.prepare("DELETE FROM doc_updates WHERE name=?").run(name);
      },
    });
    const o = observe(server.port, "obs-race-init");
    await until(() => o.closes.length > 0 || o.failed(), "observer load refused");
    await pause(300);
    expect(o.provider.isSynced).toBe(false);
    expect(updateCount(server.db, name)).toBe(0);
    expect(server.hocuspocus.documents.has(name)).toBe(false);
  });

  it("refuses an observer first on a blank canvas, then a browser initializes normally", async () => {
    const server = await start();
    const name = canvasDocName("personal", "obs-blank");
    const o = observe(server.port, "obs-blank");
    await until(() => o.failed(), "observer refused");
    expect(updateCount(server.db, name)).toBe(0);
    expect(server.hocuspocus.documents.has(name)).toBe(false);
    const browser = peer(server.port, "obs-blank");
    await until(() => settled(browser.provider), "browser sync");
    expect(browser.doc.getMap("meta").get("schemaVersion")).toBe(1);
    expect(updateCount(server.db, name)).toBeGreaterThan(0);
  });

  it("an observer and a browser opening a blank canvas at the same moment: the browser ends initialized", async () => {
    const server = await start();
    const name = canvasDocName("personal", "obs-race");
    fixtureGrant("obs-race");
    const o = observe(server.port, "obs-race");
    const browser = peer(server.port, "obs-race");
    await until(() => settled(browser.provider) && o.failed(), "browser synced and observer refused");
    expect(browser.doc.getMap("meta").get("schemaVersion")).toBe(1);
    browser.provider.destroy();
    await until(() => !server.hocuspocus.documents.has(name), "unloaded");
    const again = peer(server.port, "obs-race");
    await until(() => settled(again.provider), "second browser sync");
    expect(again.doc.getMap("meta").get("schemaVersion")).toBe(1);
  });

  it("the browser sees no awareness from an observer that sends awareness, through connect, sync and disconnect", async () => {
    const server = await start();
    await seeded(server, "obs-aware");
    const browser = peer(server.port, "obs-aware");
    await until(() => settled(browser.provider), "browser sync");
    const self = browser.provider.awareness!.clientID;
    const foreign: number[] = [];
    browser.provider.awareness!.on("change", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      for (const id of [...added, ...updated, ...removed]) if (id !== self) foreign.push(id);
    });
    const o = observe(server.port, "obs-aware");
    o.provider.setAwarenessField("user", { name: "synthetic observer", kind: "agent" });
    await until(() => o.provider.isSynced, "observer sync");
    await pause(400);
    o.provider.destroy();
    await pause(400);
    expect(foreign).toEqual([]);
    expect([...browser.provider.awareness!.getStates().keys()].filter(id => id !== self)).toEqual([]);
  });

  it("refuses an unknown or duplicated access parameter; no parameter behaves as today", async () => {
    const server = await start();
    await seeded(server, "obs-param");
    const bad = [
      peer(server.port, "obs-param", "?stash_access=edit"),
      peer(server.port, "obs-param", "?stash_access="),
      peer(server.port, "obs-param", "?stash_access=OBSERVE"),
      peer(server.port, "obs-param", "?stash_access=observe&stash_access=observe"),
    ];
    await until(() => bad.every(p => p.failed()), "every bad parameter refused");
    const plain = peer(server.port, "obs-param");
    await until(() => settled(plain.provider), "plain sync");
    expect(plain.provider.authorizedScope).toBe("read-write");
  });
});
