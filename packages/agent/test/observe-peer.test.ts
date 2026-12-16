// The observe peer (Slice A, 2026-12-12): read-only scope, no awareness, no usable flush. Fixtures are synthetic.
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { createCanvasDoc, ops } from "@stash/doc";

// Records each canvas doc made, so a test can tell the peer's own doc from other docs (the server's scratch docs).
const made = vi.hoisted(() => ({ docs: [] as unknown[] }));
vi.mock("@stash/doc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/doc")>();
  return { ...real, createCanvasDoc: (...a: Parameters<typeof real.createCanvasDoc>) => { const d = real.createCanvasDoc(...a); made.docs.push(d); return d; } };
});
import { CanvasPeer } from "../src/peer";

afterEach(() => { vi.unstubAllEnvs(); });
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what); await pause(20); }
}

it("an observe peer is read only, sets no presence, cannot flush and stores nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stash-observe-peer-"));
  vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
  vi.stubEnv("STASH_SYNC_ORIGINS", "http://127.0.0.1:5330");
  const { startTestSync, fixtureGrant } = await import("../../../apps/sync/test/fixture");
  const { updateCount, loadDocState } = await import("../../../apps/sync/src/store");
  const Y = await import("yjs");
  const { createHash } = await import("node:crypto");
  // The browser stays connected, so its debounced store may compact rows meanwhile (store.ts): compare the stored
  // revision and materialized nodes, and require that the row count never grows.
  const stored = () => {
    const d = new Y.Doc(); const state = loadDocState(sync.db, grant.name); if (state) Y.applyUpdate(d, state);
    const out = { revision: createHash("sha256").update(Y.encodeSnapshot(Y.snapshot(d))).digest("hex"), nodes: ops.listItemNodes(d).map(n => n.itemId) };
    d.destroy(); return out;
  };
  const sync = await startTestSync({ dbPath: join(dir, "canvas.db"), resolveItem: id => ({ id, kind: "image" }) });
  const grant = fixtureGrant("observe-peer");
  const url = "ws://127.0.0.1:" + sync.port;
  const doc = createCanvasDoc();
  const browser = new HocuspocusProvider({ url, name: grant.name, token: grant.token, document: doc });
  let peer: CanvasPeer | undefined;
  try {
    await until(() => browser.isSynced, "browser sync");
    ops.placeItem(doc, { itemId: "syn-a", itemKind: "image", x: 0, y: 0 }, "local-user");
    await until(() => browser.unsyncedChanges === 0, "browser write");
    const self = browser.awareness!.clientID;
    const foreign: number[] = [];
    browser.awareness!.on("change", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      for (const id of [...added, ...updated, ...removed]) if (id !== self) foreign.push(id);
    });
    const before = updateCount(sync.db, grant.name), beforeState = stored();
    peer = await CanvasPeer.open({ url, canvasId: "observe-peer", documentName: grant.name, token: grant.token, agentName: "synthetic.reader", observe: true });
    expect(peer.provider.authorizedScope).toBe("readonly");
    expect(peer.provider.awareness).toBeNull();
    expect(ops.listItemNodes(peer.doc).map(n => n.itemId)).toEqual(["syn-a"]);
    await expect(peer.flush()).rejects.toThrow();
    ops.placeItem(peer.doc, { itemId: "syn-b", itemKind: "image", x: 9, y: 9 }, "agent:test");
    await pause(500);
    expect(ops.listItemNodes(doc).map(n => n.itemId)).toEqual(["syn-a"]);
    expect(updateCount(sync.db, grant.name)).toBeLessThanOrEqual(before);
    expect(stored()).toEqual(beforeState);
    peer.close(); peer = undefined;
    await pause(300);
    expect(foreign).toEqual([]);
  } finally {
    peer?.close(); browser.destroy(); await sync.stop(); rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

it("fails closed when the sync server admits the observer with a writable scope; provider and doc are disposed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stash-observe-peer-"));
  vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
  vi.stubEnv("STASH_SYNC_ORIGINS", "http://127.0.0.1:5330");
  const { startTestSync, fixtureGrant } = await import("../../../apps/sync/test/fixture");
  const sync = await startTestSync({ dbPath: join(dir, "canvas.db"), resolveItem: id => ({ id, kind: "image" }) });
  const grant = fixtureGrant("observe-writable");
  const url = "ws://127.0.0.1:" + sync.port;
  const doc = createCanvasDoc();
  const browser = new HocuspocusProvider({ url, name: grant.name, token: grant.token, document: doc });
  const Y = await import("yjs");
  const destroyed = { provider: 0, doc: 0 };
  const providerDestroy = vi.spyOn(HocuspocusProvider.prototype, "destroy");
  const docDestroy = vi.spyOn(Y.Doc.prototype, "destroy");
  try {
    await until(() => browser.isSynced, "browser sync");
    // A server double: after the real admission, the connection is handed a writable scope.
    sync.hocuspocus.configuration.extensions.push({
      async onAuthenticate({ connectionConfig }: { connectionConfig: { readOnly: boolean } }) { connectionConfig.readOnly = false; },
    });
    providerDestroy.mockClear(); docDestroy.mockClear(); made.docs.length = 0;
    await expect(CanvasPeer.open({ url, canvasId: "observe-writable", documentName: grant.name, token: grant.token, agentName: "synthetic.reader", observe: true, timeoutMs: 3000 }))
      .rejects.toThrow("did not admit the observer read only");
    destroyed.provider = providerDestroy.mock.calls.length; destroyed.doc = docDestroy.mock.calls.length;
    expect(destroyed.provider).toBeGreaterThanOrEqual(1);
    // The peer's own document (the first canvas doc made by open) is the one destroyed, by identity.
    const own = made.docs[0];
    expect(own).toBeDefined();
    expect(docDestroy.mock.contexts).toContain(own);
  } finally {
    providerDestroy.mockRestore(); docDestroy.mockRestore();
    browser.destroy(); await sync.stop(); rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
