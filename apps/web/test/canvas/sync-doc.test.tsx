import { HocuspocusProvider } from "@hocuspocus/provider";
import { CANVAS_UPDATE_SCHEMA } from "@stash/data";
import { addCard, canvasDocName, createCanvasDoc, createFrame, createSection, getCard, listItemNodes, LOCAL, ops } from "@stash/doc";
import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import * as animation from "@/agent-ui/dock/fileIn";
import { statusLabel } from "@/canvas/status-label";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";
import { loadOfflineState, saveOfflineState, useCanvasDoc, useItemNodes } from "@/canvas/useCanvasDoc";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { settleFrameMove } from "@/maker-canvas/frame-move";
import { MAX_MESSAGE_BYTES, startSyncServer, type SyncServerHandle } from "../../../sync/src/server";
import { loadDocState } from "../../../sync/src/store";
import { fixtureGrant, reserveTestPort, startTestSync } from "../../../sync/test/fixture";
import { rectOf } from "./helpers";
import { type CleanupList, drainCleanups, until } from "./sync-helpers";

const authority = { workspaceId: "personal", userId: "A", mode: "open" } as const;
const image = { ...FIXTURES.image, id: "reject-image", title: "Card", cover: null, payload: { media: { root: "store", path: "review/fixture.png" }, width: 720, height: 480 } } as unknown as StashItem;
const itemOf = (id: string) => (id === image.id ? image : null);
const draw = (i: StashItem) => cacheFromSummary(summaryFromItem(i));
const NativeWS = createRequire(join(fileURLToPath(import.meta.url), "../../../../sync/package.json"))("ws") as typeof WebSocket;

const cleanups: CleanupList = [];
afterEach(async () => {
  cleanup(); await drainCleanups(cleanups);
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); localStorage.clear();
});

const actUntil = (cond: () => boolean, what: string, ms = 8000) =>
  until(cond, what, ms, () => act(async () => { await new Promise((r) => setTimeout(r, 25)); }));
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const decodeDoc = (state: Uint8Array | null) => {
  if (!state) return null;
  const d = createCanvasDoc(); Y.applyUpdate(d, state); return d;
};

describe("offline cache, useItemNodes, pending handshake, and lookup retry", () => {
  it("skips Google cache, merges offline tabs, preserves deletes, handles corrupt cache, and catches layout writes", () => {
    const get = vi.spyOn(Storage.prototype, "getItem"), set = vi.spyOn(Storage.prototype, "setItem");
    const gDoc = createCanvasDoc();
    expect(loadOfflineState("workspace:west:project:one", "google")).toBeNull();
    saveOfflineState("workspace:west:project:one", gDoc, "google");
    expect(get).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
    gDoc.destroy(); get.mockRestore(); set.mockRestore();

    expect(loadOfflineState("c1")).toBeNull();
    const t1 = createCanvasDoc(), t2 = createCanvasDoc(), stale = createCanvasDoc();
    const delId = ops.placeItem(t1, { itemId: "deleted", itemKind: "image", x: 0, y: 0 }, LOCAL);
    Y.applyUpdate(stale, Y.encodeStateAsUpdate(t1));
    ops.placeItem(t1, { itemId: "first", itemKind: "image", x: 100, y: 0 }, LOCAL);
    ops.deleteNodes(t1, [delId], LOCAL);
    ops.placeItem(t2, { itemId: "second", itemKind: "image", x: 300, y: 0 }, LOCAL);
    ops.placeItem(stale, { itemId: "kept", itemKind: "image", x: 500, y: 0 }, LOCAL);
    for (const d of [t1, t2, stale]) saveOfflineState("shared", d);
    expect(listItemNodes(decodeDoc(loadOfflineState("shared"))!).map((n) => n.itemId).sort()).toEqual(["first", "kept", "second"]);

    localStorage.setItem("stash:canvas-state:bad", "%%%not base64");
    expect(loadOfflineState("bad")).toBeNull();
    localStorage.setItem("stash:canvas-state:bad", btoa("invalid update"));
    const fresh = createCanvasDoc();
    ops.placeItem(fresh, { itemId: "only", itemKind: "image", x: 0, y: 0 }, LOCAL);
    saveOfflineState("bad", fresh);
    expect(listItemNodes(decodeDoc(loadOfflineState("bad"))!).map((n) => n.itemId)).toEqual(["only"]);

    const doc = createCanvasDoc();
    const Writer = () => { useLayoutEffect(() => { ops.placeItem(doc, { itemId: "late", itemKind: "image", x: 0, y: 0, cache: { title: "late" } }, LOCAL); }, []); return null; };
    const Host = () => <><p data-testid="count">{useItemNodes(doc).length}</p><Writer /></>;
    render(<Host />);
    expect(screen.getByTestId("count").textContent).toBe("1");
  });

  const grant = () => Response.json({ documentName: "workspace:personal:project:pending", token: "x".repeat(43) });
  function setupInertTransport() {
    let peer!: HocuspocusProvider;
    vi.stubGlobal("WebSocket", class extends EventTarget { readyState = 1; send() {} close() {} });
    vi.stubGlobal("fetch", vi.fn(async () => grant()));
    const attach = HocuspocusProvider.prototype.attach;
    vi.spyOn(HocuspocusProvider.prototype, "attach").mockImplementation(function (this: HocuspocusProvider) { peer = this; attach.call(this); });
    const mount = () => renderHook(() => useCanvasDoc("pending", undefined, authority));
    const ack = () => act(() => peer.decrementUnsyncedChanges());
    const connect = async () => { await act(async () => { await peer.onOpen(new Event("open")); }); ack(); };
    const note = () => { let id!: string; act(() => { id = addCard(peer.document, { cardKind: "note", title: "Keep this" }, LOCAL); }); return id; };
    const warnsOnExit = () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
    return { getPeer: () => peer, mount, ack, connect, note, warnsOnExit };
  }

  it("tracks pending edits across slow grant, clean cache reopen, quota guard, multi-write ack, and fileIn flight", async () => {
    const t = setupInertTransport();
    let release!: (v: Response) => void;
    vi.stubGlobal("fetch", () => new Promise<Response>((r) => { release = r; }));
    const h1 = t.mount();
    const opening = t.getPeer().onOpen(new Event("open"));
    t.note(); t.note();
    release(grant());
    await act(async () => { await opening; });
    act(() => { t.getPeer().synced = true; });
    t.ack();
    expect.soft(t.warnsOnExit()).toBe(true);
    expect(statusLabel(h1.result.current.status, 2, 0)).toBe("Syncing · 2 items");
    t.note(); t.ack(); t.ack();
    expect(t.warnsOnExit()).toBe(true);
    t.ack();
    expect([h1.result.current.status, t.warnsOnExit()]).toEqual(["synced", false]);
    const savedId = t.note(); t.ack(); h1.unmount();

    vi.stubGlobal("fetch", vi.fn(async () => grant()));
    const h2 = t.mount();
    expect(getCard(t.getPeer().document, savedId)).toBeTruthy();
    expect(t.warnsOnExit()).toBe(false);
    await t.connect();
    t.note(); t.note();
    expect(statusLabel(h2.result.current.status, 2, 0)).toBe("Syncing · 2 items");
    t.ack(); expect(t.warnsOnExit()).toBe(true);
    t.ack(); expect([statusLabel(h2.result.current.status, 2, 0), t.warnsOnExit()]).toEqual(["Synced · 2 items", false]);
    h2.unmount();

    vi.useFakeTimers();
    const h3 = t.mount();
    await t.connect();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    t.note(); act(() => vi.advanceTimersByTime(750));
    expect([h3.result.current.offlineSaveFailed, t.warnsOnExit()]).toEqual([true, true]);
    t.ack();
    expect([t.warnsOnExit(), h3.result.current.status]).toEqual([false, "synced"]);
    h3.unmount(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear();

    const t2 = setupInertTransport();
    const { CanvasHost } = await import("@/canvas/CanvasHost");
    const item = summaryFromItem(FIXTURES.image);
    const flight = vi.spyOn(animation, "fileIn").mockResolvedValue("flew");
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <div data-testid="agent-result-card" data-item-id={item.id} />
        <CanvasHost canvasId="pending" authority={authority} viewportSize={{ width: 1200, height: 800 }} initialViewport={{ x: 600, y: 400, zoom: 1 }} />
      </QueryClientProvider>,
    );
    screen.getByTestId("agent-result-card").getBoundingClientRect = () => new DOMRect(40, 40, 96, 96);
    await t2.connect();
    act(() => { ops.placeItem(t2.getPeer().document, { itemId: item.id, itemKind: item.kind, x: 0, y: 0, cache: cacheFromSummary(item) }, LOCAL); });
    expect(screen.getByTestId("canvas-status").textContent).toBe("Syncing · 1 item");
    expect(flight).toHaveBeenCalledTimes(1);
    t2.ack(); expect(flight).toHaveBeenCalledTimes(1);
  });

  it("keeps cached edits through a lookup outage with backoff and saves after retry", { timeout: 40_000 }, async () => {
    const canvasId = "lookup-retry", g = fixtureGrant(canvasId);
    let available = false;
    const resolveItem = vi.fn((id: string) => { if (!available) throw new Error("library offline"); return { id, kind: "image" as const }; });
    const lease = await reserveTestPort();
    const server = await startSyncServer({ dbPath: process.env.STASH_CANVAS_DB!, port: lease.port, resolveItem }).catch((e) => { lease.release(); throw e; });
    cleanups.push(async () => { try { await server.stop(); } finally { lease.release(); } });

    vi.stubGlobal("WebSocket", NativeWS);
    const grants = vi.fn(async () => Response.json({ documentName: g.name, token: fixtureGrant(canvasId).token }));
    vi.stubGlobal("fetch", grants);
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", `ws://127.0.0.1:${lease.port}`);
    vi.resetModules();
    const mod = await import("@/canvas/useCanvasDoc");
    const offline = createCanvasDoc();
    const c = ops.placeItem(offline, { itemId: "u_lookup", itemKind: "image", x: 0, y: 0 }, "local-user");
    const sec = createSection(offline, { left: 400, top: 0, name: "Offline" }, "local-user");
    mod.saveOfflineState(g.name, offline); offline.destroy();

    const hook = renderHook(() => mod.useCanvasDoc(canvasId, undefined, authority));
    cleanups.push(() => act(() => hook.unmount()));
    const replica = hook.result.current.doc;
    expect(replica?.getMap("artboards").has(c)).toBe(true);
    await waitFor(() => {
      expect(resolveItem).toHaveBeenCalledWith("u_lookup", expect.anything());
      expect(hook.result.current.status === "disconnected" || hook.result.current.refusal !== null).toBe(true);
    });
    expect([hook.result.current.refusal, hook.result.current.doc]).toEqual([null, replica]);
    expect(decodeDoc(mod.loadOfflineState(g.name))?.getMap("sections").has(sec)).toBe(true);

    await new Promise((r) => setTimeout(r, 6500));
    expect(grants.mock.calls.length).toBeLessThanOrEqual(5);

    available = true;
    await waitFor(() => {
      const stored = decodeDoc(loadDocState(server.db, g.name)!);
      try { expect([stored?.getMap("artboards").has(c), stored?.getMap("sections").has(sec)]).toEqual([true, true]); }
      finally { stored?.destroy(); }
    }, { timeout: 12_000 });
    expect([hook.result.current.doc, hook.result.current.refusal]).toEqual([replica, null]);
  });
});

describe("sync refusal recovery, size limits, and host doc swap", () => {
  const net = { paused: false, offline: false, opens: 0, live: [] as PausableWS[] };
  class PausableWS extends NativeWS {
    private out: unknown[] = [];
    private inbox: [EventListener, Event][] = [];
    constructor(url: string | URL, protocols?: string | string[]) {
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
  const sorted = (v: unknown): unknown => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, w]) => [k, sorted(w)])) : v);
  const sameAsServer = (d: Y.Doc, s: Y.Doc) => JSON.stringify(sorted(d.getMap("artboards").toJSON())) === JSON.stringify(sorted(s.getMap("artboards").toJSON()));
  const card = (d: Y.Doc, x: number) => ops.placeItem(d, { itemId: image.id, itemKind: image.kind, x, y: 0, width: 250, height: 100, cache: draw(image) }, LOCAL);
  const cardOf = (d: Y.Doc, id: string) => { const n = d.getMap<Y.Map<unknown>>("artboards").get(id)?.toJSON(); return n && { type: n.type, parentId: n.parentId }; };
  const leftOf = (d: Y.Doc, id: string) => d.getMap<Y.Map<unknown>>("artboards").get(id)?.get("left");
  const SHARED = (name: string) => `stash:canvas-state:${name}`;

  async function setup(canvasId: string, ownDb?: boolean) {
    const dir = mkdtempSync(join(ownDb ? dirname(process.env.STASH_CANVAS_DB!) : tmpdir(), "stash-reject-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const options = { dbPath: join(dir, "canvas.db"), allowedOrigins: [window.location.origin], resolveItem: (id: string) => (id === "link" ? { id, kind: "link" as const } : id === image.id ? (image as never) : null) };
    if (ownDb) { const db = new DatabaseSync(options.dbPath); try { db.exec(CANVAS_UPDATE_SCHEMA); } finally { db.close(); } }
    const lease = ownDb ? await reserveTestPort() : null;
    const server: SyncServerHandle = await (lease ? startSyncServer({ ...options, port: lease.port }).catch((e) => { lease.release(); throw e; }) : startTestSync(options));
    cleanups.push(async () => { try { await server.stop(); } finally { lease?.release(); } });

    const grant = fixtureGrant(canvasId), name = canvasDocName("personal", canvasId), bDoc = createCanvasDoc();
    vi.stubGlobal("WebSocket", NativeWS);
    const b = new HocuspocusProvider({ url: `ws://127.0.0.1:${server.port}`, name, token: grant.token, document: bDoc });
    cleanups.push(() => b.destroy());
    await actUntil(() => b.isSynced, "B synced");

    net.paused = false; net.offline = false; net.opens = 0; net.live = [];
    vi.stubGlobal("WebSocket", PausableWS);
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", `ws://127.0.0.1:${server.port}`);
    vi.resetModules();
    const mod = await import("@/canvas/useCanvasDoc"), realUseCanvasDoc = mod.useCanvasDoc;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ documentName: name, token: fixtureGrant(canvasId).token })));
    const mount = () => { const h = renderHook(() => realUseCanvasDoc(canvasId, undefined, authority)); cleanups.push(() => h.unmount()); return h; };
    const hook = mount();
    await actUntil(() => hook.result.current.status === "synced", "A synced");
    return { server, b, bDoc, hook, mod, name, stored: () => server.hocuspocus.documents.get(name)! as unknown as Y.Doc, mount };
  }

  async function seed(bDoc: Y.Doc, a: () => Y.Doc) {
    const frame = createFrame(bDoc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL), c = card(bDoc, 1400);
    await actUntil(() => a().getMap("artboards").has(c) && a().getMap("artboards").has(frame), "seed");
    return { frame, card: c };
  }

  async function queueMoveRefusal(bDoc: Y.Doc, a: () => Y.Doc, stored: () => Y.Doc) {
    const { frame, card: c } = await seed(bDoc, a);
    net.paused = true; ops.deleteNodes(bDoc, [frame], LOCAL);
    await actUntil(() => !stored().getMap("artboards").has(frame), "server deleted frame");
    expect(settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
    return { frame, card: c };
  }

  async function mountHost(canvasId: string, ownDb?: boolean) {
    const env = await setup(canvasId, ownDb), actual = env.mod.useCanvasDoc;
    let current: ReturnType<typeof actual> | undefined;
    vi.spyOn(env.mod, "useCanvasDoc").mockImplementation((...args) => (current = actual(...args)));
    const { CanvasHost } = await import("@/canvas/CanvasHost");
    const grantFetch = globalThis.fetch, items: { hold: Promise<void> | null } = { hold: null };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/sync-grant")) return grantFetch(url, init);
      if (url.includes("/api/items/")) { await items.hold; return Response.json({ item: image }); }
      return new Response("{}", { status: 404 });
    }));
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CanvasHost canvasId={canvasId} authority={authority} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 400, y: 400, zoom: 0.2 }} /></QueryClientProvider>);
    await actUntil(() => current?.status === "synced", "host synced");
    const el = screen.getByTestId("canvas-host");
    el.getBoundingClientRect = () => rectOf(1000, 800);
    return { ...env, el, items, now: () => current! };
  }

  it("recovers from refused frame move, tray drop, and poisoned cache reload", { timeout: 60_000 }, async () => {
    const { bDoc, hook, mod, name, stored, mount } = await setup("reject-repro");
    const a = () => hook.result.current.doc!, before = a();
    const { frame, card: c } = await queueMoveRefusal(bDoc, a, stored);
    const opensBefore = net.opens;
    resume();
    await actUntil(() => hook.result.current.refusal !== null && hook.result.current.status === "synced", "recovered", 10_000);
    await wait(500);
    expect({ status: hook.result.current.status, refusal: hook.result.current.refusal, newDoc: a() !== before, oldDestroyed: before.isDestroyed, card: cardOf(a(), c), hasFrame: a().getMap("artboards").has(frame), same: sameAsServer(a(), stored()), opens: net.opens - opensBefore }).toMatchObject({ status: "synced", refusal: { count: 1, stopped: false }, newDoc: true, oldDestroyed: true, card: { type: "item", parentId: null }, hasFrame: false, same: true, opens: 1 });
    const extra = card(a(), 4000);
    await actUntil(() => stored().getMap("artboards").has(extra) && bDoc.getMap("artboards").has(extra), "extra synced");
    await wait(500); hook.unmount();
    const reload = mount();
    await actUntil(() => reload.result.current.status === "synced", "reload synced");
    expect([reload.result.current.refusal, reload.result.current.doc!.getMap("artboards").has(extra), sameAsServer(reload.result.current.doc!, stored())]).toEqual([null, true, true]);

    const { frame: f2 } = await seed(bDoc, () => reload.result.current.doc!);
    net.paused = true; ops.deleteNodes(bDoc, [f2], LOCAL);
    await actUntil(() => !stored().getMap("artboards").has(f2), "f2 deleted");
    const dropped = dropIntoFrame(reload.result.current.doc!, f2, [image], { x: 0, y: 0 }).ids;
    resume();
    await actUntil(() => reload.result.current.refusal !== null && reload.result.current.status === "synced", "tray recovered", 10_000);
    expect([reload.result.current.doc!.getMap("artboards").has(dropped[0]!), sameAsServer(reload.result.current.doc!, stored())]).toEqual([false, true]);

    const poisoned = createCanvasDoc(), { frame: f3, card: c3 } = await seed(bDoc, () => reload.result.current.doc!);
    Y.applyUpdate(poisoned, Y.encodeStateAsUpdate(reload.result.current.doc!));
    reload.unmount(); ops.deleteNodes(bDoc, [f3], LOCAL);
    await actUntil(() => !stored().getMap("artboards").has(f3), "f3 deleted");
    settleFrameMove(poisoned, [c3], { x: 0, y: 0 }, f3, itemOf, draw);
    localStorage.clear(); mod.saveOfflineState(name, poisoned);
    const tab = mount();
    await actUntil(() => tab.result.current.refusal !== null && tab.result.current.status === "synced", "poisoned recovered", 10_000);
    expect([cardOf(tab.result.current.doc!, c3), sameAsServer(tab.result.current.doc!, stored())]).toEqual([{ type: "item", parentId: null }, true]);
  });

  it("recovers offline reconnect refusal and stops syncing after repeated refusals", { timeout: 60_000 }, async () => {
    const { bDoc, hook, mod, name, stored } = await setup("reject-offline");
    const a = () => hook.result.current.doc!, { frame, card: c } = await seed(bDoc, a);
    net.offline = true; for (const ws of net.live) ws.close();
    await actUntil(() => hook.result.current.status === "disconnected", "A offline");
    ops.deleteNodes(bDoc, [frame], LOCAL);
    await actUntil(() => !stored().getMap("artboards").has(frame), "deleted");
    const offlineCard = card(a(), 3000);
    expect(settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
    await wait(500);
    expect(cardOf(decodeDoc(mod.loadOfflineState(name))!, c)).toMatchObject({ type: "layer" });
    const bCard = card(bDoc, 6000);
    net.offline = false;
    await actUntil(() => hook.result.current.refusal !== null && hook.result.current.status === "synced", "offline recovered", 40_000);
    expect(hook.result.current.refusal).toEqual({ count: 1, stopped: false, recovered: true });
    expect([a().getMap("artboards").has(offlineCard), a().getMap("artboards").has(bCard), sameAsServer(a(), stored())]).toEqual([stored().getMap("artboards").has(offlineCard), true, true]);

    const poison = (d: Y.Doc) => d.transact(() => {
      const m = new Y.Map<unknown>();
      for (const [k, v] of Object.entries({ id: "bad", left: 0, top: 0, width: Number.POSITIVE_INFINITY, height: 10, name: "x" })) m.set(k, v);
      d.getMap("sections").set("bad", m);
    }, LOCAL);
    const opensBefore = net.opens;
    for (let i = 2; i <= mod.MAX_REFUSALS_PER_MINUTE + 1; i++) {
      await actUntil(() => hook.result.current.status === "synced" && hook.result.current.doc !== null, `synced ${i}`, 10_000);
      poison(hook.result.current.doc!);
      await actUntil(() => hook.result.current.refusal?.count === i, `refusal ${i}`, 10_000);
    }
    expect(hook.result.current.refusal).toEqual({ count: mod.MAX_REFUSALS_PER_MINUTE + 1, stopped: true, recovered: false });
    const opensAtStop = net.opens;
    await wait(1200);
    expect(hook.result.current).toMatchObject({ doc: null, status: "disconnected" });
    expect([net.opens, opensAtStop - opensBefore]).toEqual([opensAtStop, mod.MAX_REFUSALS_PER_MINUTE - 1]);
  });

  it("handles shared cache edge cases (other tab lost, stale rewrite, failed recovery grant)", { timeout: 60_000 }, async () => {
    const { bDoc, hook, mod, name, stored, mount } = await setup("reject-cache-edges");
    const a = () => hook.result.current.doc!, { frame, card: c } = await seed(bDoc, a);
    await wait(500);
    net.offline = true;
    const other = mount();
    await actUntil(() => !!other.result.current.doc, "offline tab");
    const independent = card(other.result.current.doc!, 5000);
    await wait(500); other.unmount();
    expect(decodeDoc(mod.loadOfflineState(name))!.getMap("artboards").has(independent)).toBe(true);
    net.offline = false; net.paused = true; ops.deleteNodes(bDoc, [frame], LOCAL);
    await actUntil(() => !stored().getMap("artboards").has(frame), "frame deleted");
    expect(settleFrameMove(a(), [c], { x: 0, y: 0 }, frame, itemOf, draw).refused).toBe(false);
    await wait(500);
    const refusedState = localStorage.getItem(SHARED(name))!;

    let fails = 1, rewritten = 0;
    const origFetch = vi.mocked(globalThis.fetch).getMockImplementation()!, origRemove = Storage.prototype.removeItem;
    vi.mocked(globalThis.fetch).mockImplementation(async (...args) => (hook.result.current.refusal && fails > 0 ? (fails--, Promise.reject(new TypeError("network down"))) : origFetch(...args)));
    const spy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, k: string) { origRemove.call(this, k); if (k === SHARED(name) && rewritten++ === 0) this.setItem(k, refusedState); });
    resume();
    await actUntil(() => hook.result.current.refusal?.recovered === true && hook.result.current.status === "synced", "recovered after grant fail", 15_000);
    spy.mockRestore();
    expect([rewritten > 0, fails, hook.result.current.refusal, cardOf(a(), c), sameAsServer(a(), stored()), stored().getMap("artboards").has(independent)]).toEqual([true, 0, { count: 1, stopped: false, recovered: true }, { type: "item", parentId: null }, true, false]);

    const reload = mount();
    await actUntil(() => reload.result.current.refusal?.recovered === true && reload.result.current.status === "synced", "reload refused once", 10_000);
    reload.unmount();
    const clean = mount();
    await actUntil(() => clean.result.current.status === "synced", "clean reload");
    await wait(400);
    expect(clean.result.current.refusal).toBeNull();
  });

  it.each(["quota", "snapshot cap"])("warns when offline copy hits %s and still syncs", { timeout: 30_000 }, async (failure) => {
    const env = await mountHost("offline-copy", true), doc = env.now().doc!;
    let link!: string;
    act(() => { link = ops.placeItem(doc, { itemId: "link", itemKind: "link", x: 0, y: 0 }, LOCAL); });
    await actUntil(() => env.bDoc.getMap("artboards").has(link), "link saved");
    net.offline = true; for (const ws of net.live) ws.close();
    await actUntil(() => env.now().status === "disconnected", "offline");
    const write = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k, v) {
      if (failure === "quota" && k === SHARED(env.name)) throw new DOMException("Storage full", "QuotaExceededError");
      write.call(this, k, v);
    });
    const note = "x".repeat(failure === "quota" ? 1 : 1_600_000);
    act(() => ops.setView(doc, link, { viewNote: note }, LOCAL));
    await wait(500);
    expect(screen.queryByText("This tab's offline copy could not be saved. Closing this tab while offline will lose unsent edits.")).not.toBeNull();
    net.offline = false;
    await actUntil(() => env.bDoc.getMap<Y.Map<unknown>>("artboards").get(link)?.get("viewNote") === note, "unsent edit synced");
    expect(env.now().doc).toBe(doc);
    if (failure === "quota") { spy.mockRestore(); act(() => { window.dispatchEvent(new Event("pagehide")); }); expect(screen.queryByTestId("canvas-error")).toBeNull(); }
  });

  it.each([1024, 128 * 1024])("drops oversized link edit (+%i) locally and reloads after oversized wire frame", { timeout: 40_000 }, async (extra) => {
    const env = await mountHost("too-large", true), doc = env.now().doc!;
    let link!: string, before!: string, after!: string;
    act(() => { link = ops.placeItem(doc, { itemId: "link", itemKind: "link", x: 0, y: 0 }, LOCAL); ops.setView(doc, link, { viewNote: "saved note" }, LOCAL); });
    const note = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("artboards").get(link)?.get("viewNote");
    await actUntil(() => note(env.bDoc) === "saved note", "note saved");
    net.offline = true; for (const ws of net.live) ws.close();
    await actUntil(() => env.now().status === "disconnected", "offline");
    act(() => { before = createSection(doc, { left: 0, top: 0, name: "Before" }, LOCAL); ops.setView(doc, link, { viewNote: "x".repeat(MAX_MESSAGE_BYTES + extra) }, LOCAL); });
    expect(screen.queryByText("The change was too large to save.")).not.toBeNull();
    const rep = env.now().doc!;
    expect([note(rep), rep.getMap("sections").has(before)]).toEqual(["saved note", true]);
    act(() => { after = createSection(rep, { left: 400, top: 0, name: "After" }, LOCAL); });
    net.offline = false;
    await actUntil(() => env.bDoc.getMap("sections").has(before) && env.bDoc.getMap("sections").has(after), "surrounding edits synced");
    const saved = decodeDoc(loadDocState(env.server.db, env.name)!)!;
    expect(note(saved)).toBe("saved note");
    expect([...saved.getMap("sections").keys()]).toEqual(expect.arrayContaining([before, after]));
    saved.destroy();

    const offline = createCanvasDoc(), cachedSec = createSection(offline, { left: 800, top: 0, name: "Cached" }, LOCAL);
    env.mod.saveOfflineState(env.name, offline); offline.destroy();
    const enc = new TextEncoder().encode(env.name), frame = new Uint8Array(MAX_MESSAGE_BYTES + extra);
    frame[0] = enc.length; frame.set(enc, 1);
    const prevDoc = env.now().doc;
    net.live.at(-1)!.send(frame as never);
    await actUntil(() => env.now().status === "synced" && env.now().doc !== prevDoc, "reloaded after frame rejection");
    expect(screen.queryByText("The change was too large to save. Some unsent edits may have been lost.")).not.toBeNull();
    await actUntil(() => env.bDoc.getMap("sections").has(cachedSec), "cached section synced");
  });

  it("drops in-flight drags, pending item settles, and stale API handles across doc swap, and gates refusal notices", { timeout: 60_000 }, async () => {
    const env = await mountHost("reject-host-swap");
    const target = createFrame(env.bDoc, { makeType: "board", presetId: "board-free", x: 2000, y: 0 }, LOCAL), dragCard = card(env.bDoc, -1500);
    await actUntil(() => !!screen.queryByTestId("canvas-node-" + dragCard) && env.now().doc!.getMap("artboards").has(target), "card + frame");
    const start = leftOf(env.stored(), dragCard), oldDoc = env.now().doc!, oldApi = window.stash!.canvas!;

    await queueMoveRefusal(env.bDoc, () => env.now().doc!, env.stored);
    fireEvent.pointerDown(screen.getByTestId("canvas-node-" + dragCard), { button: 0, clientX: 100, clientY: 400, pointerId: 10 });
    fireEvent.pointerMove(env.el, { clientX: 120, clientY: 400, pointerId: 10 });
    net.offline = true; resume();
    await actUntil(() => env.now().refusal?.count === 1, "refused");
    await wait(300);
    expect(screen.getByTestId("canvas-error").textContent).toBe(env.mod.REFUSED_PENDING_MESSAGE);
    for (const m of [env.mod.REFUSED_PENDING_MESSAGE, env.mod.REFUSED_MESSAGE]) {
      expect(m).toContain("unsaved offline changes to this canvas in this browser were not kept");
      expect(m).not.toMatch(/clash|another edit|someone/i);
    }
    net.offline = false;
    await actUntil(() => env.now().status === "synced", "recovered", 40_000);
    await actUntil(() => screen.queryByTestId("canvas-error")?.textContent === env.mod.REFUSED_MESSAGE, "saved message");
    fireEvent.pointerMove(env.el, { clientX: 160, clientY: 400, pointerId: 10 });
    fireEvent.pointerCancel(env.el, { clientX: 160, clientY: 400, pointerId: 10 });
    await wait(400);
    expect([leftOf(env.stored(), dragCard), oldDoc.isDestroyed]).toEqual([start, true]);
    expect(() => oldApi.move([dragCard], 100, 0)).toThrow(/reloaded/);
    expect(() => oldApi.nodes()).toThrow(/reloaded/);

    await queueMoveRefusal(env.bDoc, () => env.now().doc!, env.stored);
    let release!: () => void;
    env.items.hold = new Promise<void>((r) => { release = r; });
    fireEvent.pointerDown(screen.getByTestId("canvas-node-" + dragCard), { button: 0, clientX: 100, clientY: 400, pointerId: 11 });
    fireEvent.pointerMove(env.el, { clientX: 800, clientY: 400, pointerId: 11 });
    fireEvent.pointerUp(env.el, { clientX: 800, clientY: 400, pointerId: 11 });
    resume();
    await actUntil(() => env.now().refusal?.count === 2 && env.now().status === "synced", "host recovered 2");
    release(); await wait(400);
    expect([cardOf(env.stored(), dragCard), sameAsServer(env.now().doc!, env.stored())]).toEqual([{ type: "item", parentId: null }, true]);

    window.stash!.canvas!.move([dragCard], 100, 0);
    await actUntil(() => leftOf(env.stored(), dragCard) === (start as number) + 100, "new handle moved");
    for (let i = 3; i <= env.mod.MAX_REFUSALS_PER_MINUTE + 1; i++) {
      await queueMoveRefusal(env.bDoc, () => env.now().doc!, env.stored);
      resume();
      await actUntil(() => env.now().refusal?.count === i, `refusal ${i}`, 10_000);
      if (i <= env.mod.MAX_REFUSALS_PER_MINUTE) await actUntil(() => env.now().status === "synced", `synced ${i}`, 10_000);
    }
    expect(screen.getByTestId("canvas-sync-stopped").textContent).toBe(env.mod.REFUSED_STOPPED_MESSAGE);
    fireEvent.pointerDown(env.el, { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(env.el, { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });
});
