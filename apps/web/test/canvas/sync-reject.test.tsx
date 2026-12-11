/**
 * A canvas tab whose update the sync server refuses (frame membership vs a concurrent frame delete), run end to end:
 * a real apps/sync server, the real HocuspocusProvider inside useCanvasDoc, and a second plain peer.
 * Tab A's socket can be paused (both directions held) so the race is deterministic.
 */
import { reserveTestPort, startTestSync, fixtureGrant } from "../../../sync/test/fixture";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { createCanvasDoc, createFrame, createSection, LOCAL, ops, canvasDocName } from "@stash/doc";
import { CANVAS_UPDATE_SCHEMA } from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import type { StashItem } from "@stash/schema";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { MAX_MESSAGE_BYTES, startSyncServer, type SyncServerHandle } from "../../../sync/src/server";
import { loadDocState } from "../../../sync/src/store";
import { settleFrameMove } from "@/maker-canvas/frame-move";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";

const image = { ...FIXTURES.image, id: "reject-image", title: "Card", cover: null, payload: { media: { root: "store", path: "review/fixture.png" }, width: 720, height: 480 } } as unknown as StashItem;
const itemOf = (id: string) => (id === image.id ? image : null);
const draw = (i: StashItem) => cacheFromSummary(summaryFromItem(i));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  cleanup();
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});

async function until(cond: () => boolean, what: string, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  }
}

/** A ws socket for tab A (jsdom's own WebSocket cannot fire events here), with a switch that holds every frame in
 * both directions, and a count of opens. */
// apps/web has no ws dependency of its own: borrow apps/sync's (test only).
const NativeWS = createRequire(join(fileURLToPath(import.meta.url), "../../../../sync/package.json"))("ws") as typeof WebSocket;
const net = { paused: false, offline: false, opens: 0, live: [] as PausableWS[] };
class PausableWS extends NativeWS {
  private out: unknown[] = [];
  private inbox: [EventListener, Event][] = [];
  constructor(url: string | URL, protocols?: string | string[]) {
    // Offline: every new socket goes to the discard port and fails, as with no network.
    super(net.offline ? "ws://127.0.0.1:9" : url, protocols);
    net.live.push(this);
    super.addEventListener("open", () => { net.opens++; });
  }
  override send(data: never) { if (net.paused) this.out.push(data); else super.send(data); }
  override addEventListener(type: string, fn: EventListener, opts?: unknown) {
    if (type !== "message") return super.addEventListener(type, fn, opts as never);
    super.addEventListener(type, (e) => { if (net.paused) this.inbox.push([fn, e]); else fn(e); }, opts as never);
  }
  release() {
    for (const d of this.out.splice(0)) if (this.readyState === 1) super.send(d as never);
    for (const [fn, e] of this.inbox.splice(0)) fn(e);
  }
}
const resume = () => { net.paused = false; for (const ws of net.live) ws.release(); };

async function setup(canvasId: string, port?: boolean) {
  const dir = mkdtempSync(join(port ? dirname(process.env.STASH_CANVAS_DB!) : tmpdir(), "stash-reject-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const options = {
    dbPath: join(dir, "canvas.db"),
    allowedOrigins: [window.location.origin],
    resolveItem: (id: string) => id === "link" ? { id, kind: "link" as const } : id === image.id ? (image as never) : null,
  };
  if (port) {
    const db = new DatabaseSync(options.dbPath);
    try { db.exec(CANVAS_UPDATE_SCHEMA); } finally { db.close(); }
  }
  // An own-database server still takes its port from the six leased test ports (review S2 W1): a fixed port collides.
  const lease = port ? await reserveTestPort() : null;
  const server: SyncServerHandle = await (lease ? startSyncServer({ ...options, port: lease.port }).catch((e) => { lease.release(); throw e; }) : startTestSync(options));
  cleanups.push(async () => { try { await server.stop(); } finally { lease?.release(); } });
  const grant = fixtureGrant(canvasId);
  const name = canvasDocName("personal", canvasId);
  // Peer B: a plain provider on the native socket.
  const bDoc = createCanvasDoc();
  vi.stubGlobal("WebSocket", NativeWS);
  const b = new HocuspocusProvider({ url: `ws://127.0.0.1:${server.port}`, name, token: grant.token, document: bDoc });
  cleanups.push(() => b.destroy());
  await until(() => b.isSynced, "B synced");
  // Tab A: the real hook, on the pausable socket.
  net.paused = false; net.offline = false; net.opens = 0; net.live = [];
  vi.stubGlobal("WebSocket", PausableWS);
  vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", `ws://127.0.0.1:${server.port}`);
  vi.resetModules();
  const mod = await import("@/canvas/useCanvasDoc");
  const useCanvasDoc = mod.useCanvasDoc;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ documentName: name, token: fixtureGrant(canvasId).token })));
  const hook = renderHook(() => useCanvasDoc(canvasId, undefined, { workspaceId: "personal", userId: "A", mode: "open" }));
  cleanups.push(() => hook.unmount());
  await until(() => hook.result.current.status === "synced", "A synced");
  const stored = () => server.hocuspocus.documents.get(name)! as unknown as Y.Doc;
  const mount = () => {
    const h = renderHook(() => useCanvasDoc(canvasId, undefined, { workspaceId: "personal", userId: "A", mode: "open" }));
    cleanups.push(() => h.unmount());
    return h;
  };
  return { server, b, bDoc, hook, mod, name, stored, mount };
}

const brief = (n: Record<string, unknown> | undefined) => n && { type: n.type, parentId: n.parentId };
/** The node maps, key order ignored (peers insert keys in different orders). */
const sorted = (v: unknown): unknown => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, w]) => [k, sorted(w)])) : v);
const world = (d: Y.Doc) => JSON.stringify(sorted(d.getMap("artboards").toJSON()));
const sameAsServer = (d: Y.Doc, s: Y.Doc) => world(d) === world(s);
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const card = (d: Y.Doc, x: number) => ops.placeItem(d, { itemId: image.id, itemKind: image.kind, x, y: 0, width: 250, height: 100, cache: draw(image) }, LOCAL);
const cardOf = (d: Y.Doc, id: string) => brief(d.getMap<Y.Map<unknown>>("artboards").get(id)?.toJSON());
function cached(mod: { loadOfflineState: (n: string) => Uint8Array | null }, name: string): Y.Doc | null {
  const state = mod.loadOfflineState(name);
  if (!state) return null;
  const d = createCanvasDoc();
  Y.applyUpdate(d, state);
  return d;
}

/** B makes a frame and a card; both peers see them. */
async function seed(bDoc: Y.Doc, a: () => Y.Doc) {
  const frame = createFrame(bDoc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
  const c = card(bDoc, 1400);
  await until(() => a().getMap("artboards").has(c) && a().getMap("artboards").has(frame), "seed on A");
  return { frame, card: c };
}

it("reproduction: card into a frame vs a concurrent frame delete; the refused tab recovers", { timeout: 60000 }, async () => {
  const { bDoc, hook, mod, name, stored, mount } = await setup("reject-repro");
  const a = () => hook.result.current.doc!;
  const { frame, card: c } = await seed(bDoc, a);
  const before = a();

  // A's socket is held. B deletes the frame; A (not having seen it) moves the card into it.
  net.paused = true;
  ops.deleteNodes(bDoc, [frame], LOCAL);
  await until(() => !stored().getMap("artboards").has(frame), "server applied B's delete");
  const moved = settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw);
  expect(moved.refused).toBe(false);
  const opensBefore = net.opens;
  resume();
  await until(() => hook.result.current.refusal !== null && hook.result.current.status === "synced", "A recovered", 10000);
  await wait(1000);

  const s = stored();
  const cacheDoc = cached(mod, name);
  const report = {
    aStatus: hook.result.current.status,
    refusal: hook.result.current.refusal,
    newDoc: a() !== before,
    oldDocDestroyed: before.isDestroyed,
    aCard: cardOf(a(), c),
    serverCard: cardOf(s, c),
    aHasFrame: a().getMap("artboards").has(frame),
    aEqualsServer: sameAsServer(a(), s),
    socketOpensSinceResume: net.opens - opensBefore,
    cacheCard: cacheDoc ? cardOf(cacheDoc, c) : "no cache",
  };
  // Then an ordinary edit from A.
  const extra = card(a(), 4000);
  await until(() => s.getMap("artboards").has(extra) && bDoc.getMap("artboards").has(extra), "A's new edit on the server and at B");
  const afterEdit = { serverHasNewEdit: s.getMap("artboards").has(extra), bHasNewEdit: bDoc.getMap("artboards").has(extra) };
  await wait(600); // the cache write is debounced (400 ms)
  // Reload: unmount (the hook flushes its cache) and mount again with the same localStorage.
  hook.unmount();
  const opensAtReload = net.opens;
  const reload = mount();
  await until(() => reload.result.current.status === "synced", "reload synced");
  await wait(1500);
  const r = reload.result.current.doc!;
  const afterReload = {
    reloadStatus: reload.result.current.status,
    reloadRefusal: reload.result.current.refusal,
    reloadCard: cardOf(r, c),
    reloadHasExtra: r.getMap("artboards").has(extra),
    reloadEqualsServer: sameAsServer(r, s),
    reloadOpens: net.opens - opensAtReload,
  };
  console.log("REPRO", JSON.stringify({ ...report, ...afterEdit, ...afterReload }, null, 1));

  expect(report).toMatchObject({
    aStatus: "synced", refusal: { count: 1, stopped: false }, newDoc: true, oldDocDestroyed: true,
    aCard: { type: "item", parentId: null }, aHasFrame: false, aEqualsServer: true, socketOpensSinceResume: 1,
  });
  // The cache no longer holds the refused layer (gone, or the server's card).
  expect(report.cacheCard === "no cache" || (report.cacheCard as { type: string })?.type === "item").toBe(true);
  expect(sameAsServer(bDoc, s)).toBe(true);
  expect(afterReload).toMatchObject({ reloadStatus: "synced", reloadRefusal: null, reloadCard: { type: "item", parentId: null }, reloadHasExtra: true, reloadEqualsServer: true, reloadOpens: 1 });
});

it("an offline tab that reconnects with a refused batch recovers the same way, and the peer is unaffected", { timeout: 60000 }, async () => {
  const { bDoc, hook, mod, name, stored } = await setup("reject-offline");
  const a = () => hook.result.current.doc!;
  const { frame, card: c } = await seed(bDoc, a);
  // A goes offline: the live socket closes and new ones fail.
  net.offline = true;
  for (const ws of net.live) ws.close();
  await until(() => hook.result.current.status === "disconnected", "A offline");
  ops.deleteNodes(bDoc, [frame], LOCAL);
  await until(() => !stored().getMap("artboards").has(frame), "server applied B's delete");
  // Offline work: a valid new card, and the move into the (already deleted) frame.
  const offlineCard = card(a(), 3000);
  expect(settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
  await wait(600);
  expect(cardOf(cached(mod, name)!, c)).toMatchObject({ type: "layer" }); // the offline cache holds the batch
  // B keeps working meanwhile.
  const bCard = card(bDoc, 6000);
  net.offline = false;
  await until(() => hook.result.current.refusal !== null && hook.result.current.status === "synced", "A reconnected and recovered", 40000);
  await wait(800);
  const s = stored();
  expect(hook.result.current.refusal).toEqual({ count: 1, stopped: false, recovered: true });
  expect(cardOf(a(), c)).toEqual({ type: "item", parentId: null });
  // Offline edits leave as separate queued updates: the server takes the valid card and refuses only the move.
  // Whatever the server took, the tab has; whatever it refused, the tab dropped.
  console.log("OFFLINE", JSON.stringify({ aHasOfflineCard: a().getMap("artboards").has(offlineCard), serverHasOfflineCard: s.getMap("artboards").has(offlineCard) }));
  expect(a().getMap("artboards").has(offlineCard)).toBe(s.getMap("artboards").has(offlineCard));
  expect(a().getMap("artboards").has(bCard)).toBe(true);
  expect(sameAsServer(a(), s)).toBe(true);
  const cacheDoc = cached(mod, name);
  if (cacheDoc) expect(cardOf(cacheDoc, c)).toEqual({ type: "item", parentId: null });
  // The peer: still synced, equal to the server, and it sees A's next edit.
  expect(sameAsServer(bDoc, s)).toBe(true);
  const next = card(a(), 9000);
  await until(() => bDoc.getMap("artboards").has(next), "B sees A's next edit");
});

it("a reload with a cache that holds refused state recovers on open and clears it", { timeout: 60000 }, async () => {
  const { bDoc, hook, mod, name, stored, mount } = await setup("reject-cache");
  const a = () => hook.result.current.doc!;
  const { frame, card: c } = await seed(bDoc, a);
  // A tab from before this fix left a cache whose card sits in a frame the server no longer has.
  const poisoned = createCanvasDoc();
  Y.applyUpdate(poisoned, Y.encodeStateAsUpdate(a()));
  hook.unmount();
  ops.deleteNodes(bDoc, [frame], LOCAL);
  await until(() => !stored().getMap("artboards").has(frame), "server applied B's delete");
  expect(settleFrameMove(poisoned, [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
  localStorage.clear();
  mod.saveOfflineState(name, poisoned);
  const tab = mount();
  await until(() => tab.result.current.refusal !== null && tab.result.current.status === "synced", "reload recovered", 10000);
  await wait(800);
  expect(cardOf(tab.result.current.doc!, c)).toEqual({ type: "item", parentId: null });
  expect(sameAsServer(tab.result.current.doc!, stored())).toBe(true);
  const cacheDoc = cached(mod, name);
  if (cacheDoc) expect(cardOf(cacheDoc, c)).toEqual({ type: "item", parentId: null });
});

it("repeated refusals stop syncing after the limit instead of looping", { timeout: 60000 }, async () => {
  const { hook, mod, stored } = await setup("reject-loop");
  const opensBefore = net.opens;
  // A raw write around the ops layer the validator always refuses: a section with an infinite width.
  const poison = (d: Y.Doc) => d.transact(() => {
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({ id: "bad", left: 0, top: 0, width: Number.POSITIVE_INFINITY, height: 10, name: "x" })) m.set(k, v);
    d.getMap("sections").set("bad", m);
  }, LOCAL);
  for (let i = 1; i <= mod.MAX_REFUSALS_PER_MINUTE + 1; i++) {
    await until(() => hook.result.current.status === "synced" && hook.result.current.doc !== null, `synced before refusal ${i}`, 10000);
    poison(hook.result.current.doc!);
    await until(() => hook.result.current.refusal?.count === i, `refusal ${i}`, 10000);
  }
  expect(hook.result.current.refusal).toEqual({ count: mod.MAX_REFUSALS_PER_MINUTE + 1, stopped: true, recovered: false });
  const opensAtStop = net.opens;
  await wait(3000);
  expect(hook.result.current).toMatchObject({ doc: null, status: "disconnected" });
  expect(net.opens).toBe(opensAtStop); // no further sockets
  expect(opensAtStop - opensBefore).toBe(mod.MAX_REFUSALS_PER_MINUTE); // one fresh socket per recovery
  expect(stored().getMap("sections").has("bad")).toBe(false);
});

it("a tray drop into a frame a peer deleted meanwhile is refused and the tab recovers", { timeout: 60000 }, async () => {
  const { bDoc, hook, stored } = await setup("reject-tray");
  const a = () => hook.result.current.doc!;
  const { frame } = await seed(bDoc, a);
  net.paused = true;
  ops.deleteNodes(bDoc, [frame], LOCAL);
  await until(() => !stored().getMap("artboards").has(frame), "server applied B's delete");
  const dropped = dropIntoFrame(a(), frame, [image], { x: 0, y: 0 }).ids;
  expect(dropped).toHaveLength(1);
  resume();
  await until(() => hook.result.current.refusal !== null && hook.result.current.status === "synced", "A recovered", 10000);
  await wait(500);
  expect(a().getMap("artboards").has(dropped[0]!)).toBe(false);
  expect(sameAsServer(a(), stored())).toBe(true);
  const next = card(a(), 7000);
  await until(() => bDoc.getMap("artboards").has(next), "B sees A's next edit");
});

// ---------- Offline records are per tab (review BLOCK 1) ----------

const SHARED = (name: string) => `stash:canvas-state:${name}`;

it("known limit: a closed tab's unsent offline edit that the refused tab never held is lost when the refusal clears the shared key", { timeout: 60000 }, async () => {
  const { bDoc, hook, mod, name, stored, mount } = await setup("reject-other-tab");
  const a = () => hook.result.current.doc!;
  const { frame, card: c } = await seed(bDoc, a);
  await wait(600);
  // A second tab of the same browser, offline: it places a card, saves it to the shared key and closes. A never holds it.
  net.offline = true;
  const other = mount();
  await until(() => !!other.result.current.doc, "offline tab doc");
  const independent = card(other.result.current.doc!, 5000);
  await wait(600);
  other.unmount();
  expect(cached(mod, name)!.getMap("artboards").has(independent)).toBe(true);
  expect(a().getMap("artboards").has(independent)).toBe(false);
  net.offline = false;
  net.paused = true;
  ops.deleteNodes(bDoc, [frame], LOCAL);
  await until(() => !stored().getMap("artboards").has(frame), "server applied B's delete");
  expect(settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
  resume();
  await until(() => hook.result.current.refusal?.recovered === true && hook.result.current.status === "synced", "A recovered", 10000);
  await wait(600);
  // A's refusal cleared the shared key, and the closed tab's card with it (documented in docs/CONTRACT.md).
  expect(!!cached(mod, name)?.getMap("artboards").has(independent)).toBe(false);
  const reopened = mount();
  await until(() => reopened.result.current.status === "synced", "reopened");
  await wait(800);
  expect(reopened.result.current.refusal).toBeNull();
  expect(stored().getMap("artboards").has(independent)).toBe(false);
  expect(reopened.result.current.doc!.getMap("artboards").has(independent)).toBe(false);
  expect(cardOf(stored(), c)).toEqual({ type: "item", parentId: null });
});

it("a stale tab that saves the refused state during the recovery (pagehide, then unmount) costs the next open one refusal, then reloads are clean", { timeout: 60000 }, async () => {
  const { bDoc, hook, name, stored, mount } = await setup("reject-stale-tab");
  const a = () => hook.result.current.doc!;
  const { frame, card: c } = await seed(bDoc, a);
  net.paused = true;
  ops.deleteNodes(bDoc, [frame], LOCAL);
  await until(() => !stored().getMap("artboards").has(frame), "server applied B's delete");
  expect(settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
  await wait(600); // A's refused move is saved in this browser
  // A stale tab opens with no network and loads that refused state.
  net.offline = true;
  const stale = mount();
  await until(() => !!stale.result.current.doc, "stale tab loaded");
  expect(cardOf(stale.result.current.doc!, c)).toEqual({ type: "layer", parentId: frame });
  // The moment A clears the shared key, the stale tab hides and closes: it saves the refused state back.
  const remove = Storage.prototype.removeItem;
  let fired = false;
  const spy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, k: string) {
    remove.call(this, k);
    if (fired || k !== SHARED(name)) return;
    fired = true;
    window.dispatchEvent(new Event("pagehide"));
    stale.unmount();
    net.offline = false; // the network is back for A's recovery
  });
  resume();
  await until(() => hook.result.current.refusal?.recovered === true && hook.result.current.status === "synced", "A recovered", 10000);
  await wait(1000);
  spy.mockRestore();
  expect(fired).toBe(true);
  // A recovered once, from the server only: the stale save did not burn a second attempt.
  expect(hook.result.current.refusal).toEqual({ count: 1, stopped: false, recovered: true });
  expect(cardOf(a(), c)).toEqual({ type: "item", parentId: null });
  const independent = card(bDoc, 6000);
  await until(() => a().getMap("artboards").has(independent), "B's card on A");
  // The accepted known limit: the shared key holds the refused state again. The next open is refused exactly once and
  // recovers; the one after opens clean.
  const reload = mount();
  await until(() => reload.result.current.refusal?.recovered === true && reload.result.current.status === "synced", "reload refused once and recovered", 10000);
  await wait(800);
  expect(reload.result.current.refusal).toEqual({ count: 1, stopped: false, recovered: true });
  expect(sameAsServer(reload.result.current.doc!, stored())).toBe(true);
  expect(stored().getMap("artboards").has(independent)).toBe(true);
  expect(cardOf(stored(), c)).toEqual({ type: "item", parentId: null });
  expect(hook.result.current.refusal?.count).toBe(1);
  reload.unmount();
  const again = mount();
  await until(() => again.result.current.status === "synced", "second reload synced");
  await wait(800);
  expect(again.result.current.refusal).toBeNull();
  expect(sameAsServer(again.result.current.doc!, stored())).toBe(true);
});

it("a recovery reads no cache: refused state written back the moment it is cleared does not come back, even across a failed grant", { timeout: 60000 }, async () => {
  const { bDoc, hook, name, stored } = await setup("reject-grant-gap");
  const a = () => hook.result.current.doc!;
  const { frame, card: c } = await seed(bDoc, a);
  net.paused = true;
  ops.deleteNodes(bDoc, [frame], LOCAL);
  await until(() => !stored().getMap("artboards").has(frame), "server applied B's delete");
  expect(settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
  await wait(600);
  const refusedState = localStorage.getItem(SHARED(name))!;
  expect(refusedState).toBeTruthy();
  let fails = 1;
  const grant = vi.mocked(globalThis.fetch).getMockImplementation()!;
  vi.mocked(globalThis.fetch).mockImplementation(async (...args) => {
    if (hook.result.current.refusal && fails > 0) { fails--; throw new TypeError("network down"); }
    return grant(...args);
  });
  // Another tab writes the refused state back right after A clears it, before A's fresh doc is built.
  const remove = Storage.prototype.removeItem;
  let rewritten = 0;
  const spy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, k: string) {
    remove.call(this, k);
    if (k === SHARED(name) && rewritten++ === 0) this.setItem(k, refusedState);
  });
  resume();
  await until(() => hook.result.current.refusal?.recovered === true && hook.result.current.status === "synced", "recovered after a failed grant", 15000);
  await wait(800);
  spy.mockRestore();
  expect(rewritten).toBeGreaterThan(0);
  expect(fails).toBe(0);
  expect(hook.result.current.refusal).toEqual({ count: 1, stopped: false, recovered: true });
  expect(cardOf(a(), c)).toEqual({ type: "item", parentId: null });
  expect(sameAsServer(a(), stored())).toBe(true);
});

// ---------- The host across the doc swap (review BLOCK 2, WARN 1) ----------

async function host(canvasId: string, port?: boolean) {
  const env = await setup(canvasId, port);
  const actual = env.mod.useCanvasDoc;
  let current: ReturnType<typeof actual> | undefined;
  vi.spyOn(env.mod, "useCanvasDoc").mockImplementation((...args) => (current = actual(...args)));
  const { CanvasHost } = await import("@/canvas/CanvasHost");
  const grant = globalThis.fetch;
  /** Item reads wait on this while it is set (a membership move held at release). */
  const items: { hold: Promise<void> | null } = { hold: null };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("/sync-grant")) return grant(url, init);
    if (url.includes("/api/items/")) { await items.hold; return Response.json({ item: image }); }
    return new Response("{}", { status: 404 });
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // World x maps to screen 400 + x * 0.2, world y to 400 + y * 0.2.
  render(<QueryClientProvider client={client}><CanvasHost canvasId={canvasId} authority={{ workspaceId: "personal", userId: "A", mode: "open" }} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 400, y: 400, zoom: 0.2 }} /></QueryClientProvider>);
  await until(() => current?.status === "synced", "host synced");
  const el = screen.getByTestId("canvas-host");
  el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) });
  return { ...env, el, items, now: () => current! };
}

it.each(["quota", "snapshot cap"])("warns when the offline copy hits the %s and still syncs the edit", { timeout: 30_000 }, async (failure) => {
  const env = await host("offline-copy", true);
  const doc = env.now().doc!;
  let link!: string;
  act(() => { link = ops.placeItem(doc, { itemId: "link", itemKind: "link", x: 0, y: 0 }, LOCAL); });
  await until(() => env.bDoc.getMap("artboards").has(link), "link saved before going offline");
  net.offline = true;
  for (const ws of net.live) ws.close();
  await until(() => env.now().status === "disconnected", "tab offline");
  const write = Storage.prototype.setItem;
  const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (failure === "quota" && key === `stash:canvas-state:${env.name}`) throw new DOMException("Storage full", "QuotaExceededError");
    write.call(this, key, value);
  });
  try {
    const note = "x".repeat(failure === "quota" ? 1 : 1_600_000);
    act(() => ops.setView(doc, link, { viewNote: note }, LOCAL));
    await wait(500);
    expect(screen.queryByText("This tab's offline copy could not be saved. Closing this tab while offline will lose unsent edits.")).not.toBeNull();
    expect(env.now().doc).toBe(doc);
    expect(doc.getMap<Y.Map<unknown>>("artboards").get(link)?.get("viewNote")).toBe(note);
    expect(env.bDoc.getMap<Y.Map<unknown>>("artboards").get(link)?.has("viewNote")).toBe(false);
    net.offline = false;
    await until(() => env.bDoc.getMap<Y.Map<unknown>>("artboards").get(link)?.get("viewNote") === note, "unsent edit synced");
    expect(env.now().doc).toBe(doc);
    if (failure === "quota") {
      quota.mockRestore();
      act(() => { window.dispatchEvent(new Event("pagehide")); });
      expect(screen.queryByTestId("canvas-error")).toBeNull();
    }
  } finally { quota.mockRestore(); }
});

it.each([1024, 128 * 1024])("drops an oversized link edit (+%i bytes) and keeps ordinary edits around it", { timeout: 30_000 }, async (extra) => {
  const env = await host("too-large", true);
  const doc = env.now().doc!;
  let link!: string;
  act(() => {
    link = ops.placeItem(doc, { itemId: "link", itemKind: "link", x: 0, y: 0 }, LOCAL);
    ops.setView(doc, link, { viewNote: "saved note" }, LOCAL);
  });
  const note = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("artboards").get(link)?.get("viewNote");
  await until(() => note(env.bDoc) === "saved note", "original note saved");
  net.offline = true;
  for (const ws of net.live) ws.close();
  await until(() => env.now().status === "disconnected", "tab offline");

  let before!: string;
  act(() => {
    before = createSection(doc, { left: 0, top: 0, name: "Before" }, LOCAL);
    ops.setView(doc, link, { viewNote: "x".repeat(MAX_MESSAGE_BYTES + extra) }, LOCAL);
  });
  expect(screen.queryByText("The change was too large to save.")).not.toBeNull();
  const replacement = env.now().doc!;
  expect(note(replacement)).toBe("saved note");
  expect(replacement.getMap("sections").has(before)).toBe(true);

  let after!: string;
  act(() => { after = createSection(replacement, { left: 400, top: 0, name: "After" }, LOCAL); });
  net.offline = false;
  await until(() => env.bDoc.getMap("sections").has(before), "edit made before the oversized one synced");
  await until(() => env.bDoc.getMap("sections").has(after), "edit made after the oversized one synced");
  const opens = net.opens;
  await wait(1500);
  expect(net.opens).toBe(opens);
  expect(env.now().status).toBe("synced");
  const saved = new Y.Doc();
  try {
    Y.applyUpdate(saved, loadDocState(env.server.db, env.name)!);
    expect(note(saved)).toBe("saved note");
    expect([...saved.getMap("sections").keys()]).toEqual(expect.arrayContaining([before, after]));
  } finally { saved.destroy(); }
});

it.each([1024, 128 * 1024])("reloads the saved canvas after the server rejects an oversized sync frame (+%i bytes)", { timeout: 30_000 }, async (extra) => {
  const env = await host("oversized-frame", true);
  const doc = env.now().doc!;
  let before!: string;
  act(() => { before = createSection(doc, { left: 0, top: 0, name: "Saved" }, LOCAL); });
  await until(() => env.bDoc.getMap("sections").has(before), "edit saved before rejection");
  // A closed tab left a valid checkpoint that fits on the wire.
  const offline = createCanvasDoc();
  const offlineSection = createSection(offline, { left: 800, top: 0, name: "Cached" }, LOCAL);
  env.mod.saveOfflineState(env.name, offline);
  offline.destroy();

  // Exercise both server closes independently of the hook's local size check.
  const name = new TextEncoder().encode(env.name);
  const frame = new Uint8Array(MAX_MESSAGE_BYTES + extra);
  frame[0] = name.length;
  frame.set(name, 1);
  net.live.at(-1)!.send(frame as never);
  await until(() => env.now().status === "synced" && env.now().doc !== doc, "tab reloaded after size rejection");
  expect(screen.queryByText("The change was too large to save. Some unsent edits may have been lost.")).not.toBeNull();
  expect(env.now().doc?.getMap("sections").has(before)).toBe(true);
  expect(env.now().doc?.getMap("sections").has(offlineSection)).toBe(true);
  await until(() => env.bDoc.getMap("sections").has(offlineSection), "sized offline checkpoint synced");
  let after!: string;
  act(() => { after = createSection(env.now().doc!, { left: 400, top: 0, name: "After" }, LOCAL); });
  await until(() => env.bDoc.getMap("sections").has(after), "edit after frame rejection synced");
});

/** B makes a frame; A (its socket held) moves a card into it after B deleted it: queued, refused on resume. */
async function queueRefusal(env: Awaited<ReturnType<typeof host>>) {
  const { frame, card: c } = await seed(env.bDoc, () => env.now().doc!);
  net.paused = true;
  ops.deleteNodes(env.bDoc, [frame], LOCAL);
  await until(() => !env.stored().getMap("artboards").has(frame), "server applied B's delete");
  expect(settleFrameMove(env.now().doc!, [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
}
const leftOf = (d: Y.Doc, id: string) => d.getMap<Y.Map<unknown>>("artboards").get(id)?.get("left");

it("a drag held across the recovery writes nothing, later moves of that press do nothing, and a kept API handle is stale", { timeout: 60000 }, async () => {
  const env = await host("reject-host-drag");
  const dragCard = card(env.bDoc, -1500);
  await until(() => !!screen.queryByTestId("canvas-node-" + dragCard), "drag card shown");
  const old = env.now().doc!;
  const start = leftOf(env.stored(), dragCard);
  const oldApi = window.stash!.canvas!;
  await queueRefusal(env);
  // A drag on another card, after the refused move on the wire.
  fireEvent.pointerDown(screen.getByTestId("canvas-node-" + dragCard), { button: 0, clientX: 100, clientY: 400, pointerId: 10 });
  fireEvent.pointerMove(env.el, { clientX: 120, clientY: 400, pointerId: 10 });
  resume();
  await until(() => env.now().refusal?.count === 1 && env.now().status === "synced", "host recovered");
  await until(() => screen.queryByTestId("canvas-error")?.textContent === env.mod.REFUSED_MESSAGE, "saved-version message");
  // The rest of that press: further moves and the cancel change nothing, on the server or in the new doc.
  fireEvent.pointerMove(env.el, { clientX: 160, clientY: 400, pointerId: 10 });
  await wait(700);
  expect(leftOf(env.stored(), dragCard)).toBe(start);
  fireEvent.pointerCancel(env.el, { clientX: 160, clientY: 400, pointerId: 10 });
  await wait(700);
  expect(leftOf(env.stored(), dragCard)).toBe(start);
  expect(leftOf(env.now().doc!, dragCard)).toBe(start);
  expect(screen.getByTestId("canvas-error").textContent).toBe(env.mod.REFUSED_MESSAGE);
  // The handle kept from before the swap says so and changes neither doc.
  const oldLeft = leftOf(old, dragCard);
  expect(() => oldApi.move([dragCard], 100, 0)).toThrow(/reloaded/);
  expect(() => oldApi.nodes()).toThrow(/reloaded/);
  expect(leftOf(old, dragCard)).toBe(oldLeft);
  expect(leftOf(env.now().doc!, dragCard)).toBe(start);
  // A new press works on the new doc, and the new handle does too.
  window.stash!.canvas!.move([dragCard], 100, 0);
  await until(() => leftOf(env.stored(), dragCard) === (start as number) + 100, "the new handle's move reaches the server");
});

it("a move released over a frame whose item read is still pending is dropped at the swap, not settled on the new doc", { timeout: 60000 }, async () => {
  const env = await host("reject-host-settle");
  const target = createFrame(env.bDoc, { makeType: "board", presetId: "board-free", x: 2000, y: 0 }, LOCAL);
  const dragCard = card(env.bDoc, -1500);
  await until(() => !!screen.queryByTestId("canvas-node-" + dragCard) && env.now().doc!.getMap("artboards").has(target), "drag card and frame shown");
  const start = leftOf(env.stored(), dragCard);
  const old = env.now().doc!;
  await queueRefusal(env);
  // Release over the frame: card to layer needs the item from the server, which is held.
  let release!: () => void;
  env.items.hold = new Promise<void>((r) => { release = r; });
  fireEvent.pointerDown(screen.getByTestId("canvas-node-" + dragCard), { button: 0, clientX: 100, clientY: 400, pointerId: 11 });
  fireEvent.pointerMove(env.el, { clientX: 800, clientY: 400, pointerId: 11 });
  fireEvent.pointerUp(env.el, { clientX: 800, clientY: 400, pointerId: 11 });
  resume();
  await until(() => env.now().refusal?.count === 1 && env.now().status === "synced", "host recovered");
  release();
  await wait(1000);
  expect(old.isDestroyed).toBe(true);
  expect(cardOf(old, dragCard)).toEqual({ type: "item", parentId: null });
  fireEvent.pointerMove(env.el, { clientX: 900, clientY: 400, pointerId: 11 });
  fireEvent.pointerUp(env.el, { clientX: 900, clientY: 400, pointerId: 11 });
  await wait(700);
  expect(leftOf(env.stored(), dragCard)).toBe(start);
  expect(cardOf(env.stored(), dragCard)).toEqual({ type: "item", parentId: null });
  expect(cardOf(env.now().doc!, dragCard)).toEqual({ type: "item", parentId: null });
  expect(sameAsServer(env.now().doc!, env.stored())).toBe(true);
  expect(screen.getByTestId("canvas-error").textContent).toBe(env.mod.REFUSED_MESSAGE);
});

it("the message waits for the sync before it says the saved version shows, and a stopped tab keeps its reload notice", { timeout: 60000 }, async () => {
  const env = await host("reject-host-message");
  await queueRefusal(env);
  net.offline = true; // the recovery cannot connect yet
  resume();
  await until(() => env.now().refusal?.count === 1, "refused");
  await wait(300);
  expect(env.now().status).not.toBe("synced");
  expect(screen.getByTestId("canvas-error").textContent).toBe(env.mod.REFUSED_PENDING_MESSAGE);
  // Both messages say that unsaved offline changes in this browser were dropped too (the shared cache is cleared), and
  // blame no other edit.
  for (const m of [env.mod.REFUSED_PENDING_MESSAGE, env.mod.REFUSED_MESSAGE]) {
    expect(m).toContain("unsaved offline changes to this canvas in this browser were not kept");
    expect(m).not.toMatch(/clash|another edit|someone/i);
  }
  net.offline = false;
  await until(() => env.now().status === "synced", "recovered", 40000);
  await until(() => screen.queryByTestId("canvas-error")?.textContent === env.mod.REFUSED_MESSAGE, "saved-version message");
  // Three more refusals within the minute: syncing stops.
  for (let i = 2; i <= env.mod.MAX_REFUSALS_PER_MINUTE + 1; i++) {
    await queueRefusal(env);
    resume();
    await until(() => env.now().refusal?.count === i, `refusal ${i}`, 10000);
    if (i <= env.mod.MAX_REFUSALS_PER_MINUTE) await until(() => env.now().status === "synced", `synced ${i}`, 10000);
  }
  const notice = screen.getByTestId("canvas-sync-stopped");
  expect(notice.textContent).toBe(env.mod.REFUSED_STOPPED_MESSAGE);
  fireEvent.pointerDown(env.el, { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
  fireEvent.pointerUp(env.el, { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
  expect(screen.getByTestId("canvas-sync-stopped").textContent).toBe(env.mod.REFUSED_STOPPED_MESSAGE);
  expect(screen.getAllByRole("alert")).toHaveLength(1);
});
