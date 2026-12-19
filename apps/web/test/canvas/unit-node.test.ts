// @vitest-environment node
import { createHash } from "node:crypto";
import { createCanvasDoc, createUndoManager, get, LOCAL, ops } from "@stash/doc";
import { ensurePersonalOwner, getIdentityStore, getStore, randomAuthToken } from "@stash/data";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import RootLayout from "@/app/layout";
import { POST as grantPost } from "@/app/api/canvases/[canvasId]/sync-grant/route";
import { FILE_IN_ARRIVE_AT, FILE_IN_ARRIVE_MS, FILE_IN_GHOST_FADE_MS, FILE_IN_MS, FLY_MS } from "@/agent-ui/dock/fileIn";
import { revealViewport } from "@/canvas/cull";
import { beginGesture, beginMoveGesture, marqueeHits, rectFrom, unionIds } from "@/canvas/gesture";
import { DOCK_GAP, DOCK_WIDTH, DOCK_WIDTH_PANEL, dockInsets, dockLayout } from "@/canvas/layout";
import { chooseCanvasSyncUrl } from "@/canvas/sync-address";
import { runtimeCanvasSyncPolicy } from "@/lib/auth/config";
import { nearTargets, snapActive, snapBox, snapMove, snapResize, snapThreshold, SNAP_PX, unionBox, worldBox, type SnapBox } from "@/maker-canvas/snap";

afterEach(() => vi.unstubAllEnvs());

describe("gesture & marquee", () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const leftOf = (doc: ReturnType<typeof createCanvasDoc>, id: string) => get<{ left: number }>(doc, "artboards", id)!.left;
  const runDrag = async (withGesture: boolean) => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { width: 400, height: 500 } }, LOCAL);
    const um = createUndoManager(doc, LOCAL);
    const end = withGesture ? beginGesture(um) : () => {};
    ops.moveNodes(doc, [id], 10, 0, LOCAL);
    await pause(700);
    ops.moveNodes(doc, [id], 10, 0, LOCAL);
    end();
    um.undo();
    return leftOf(doc, id);
  };

  it("merges a paused drag into one undo step, restores timeout, handles null & takeBack cleanly", async () => {
    expect(await runDrag(true)).toBe(0);
    expect(await runDrag(false)).toBe(10);
    expect(() => beginGesture(null)()).not.toThrow();

    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { width: 400, height: 500 } }, LOCAL);
    const um = createUndoManager(doc, LOCAL);
    const end = beginGesture(um);
    ops.moveNodes(doc, [id], 5, 0, LOCAL);
    end(); end();
    expect(um.captureTimeout).toBe(500);
    ops.moveNodes(doc, [id], 5, 0, LOCAL);
    um.undo();
    expect(leftOf(doc, id)).toBe(5);

    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const g = beginMoveGesture(doc, um, LOCAL, [doc.getMap("artboards"), doc.getMap("sections")]);
    ops.moveNodes(doc, [id], 10, 0, LOCAL);
    g.takeBack(); g.end();
    expect(leftOf(doc, id)).toBe(5);
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it("marqueeHits respects centre boxes, scale, direction, visibility, locks, and unionIds dedupes", () => {
    const boxes = [
      { id: "a", left: 0, top: 0, width: 100, height: 100 },
      { id: "b", left: 300, top: 0, width: 100, height: 100, scaleX: 2 },
      { id: "hidden", left: 0, top: 0, width: 100, height: 100, visible: false },
      { id: "locked", left: 0, top: 0, width: 100, height: 100, locked: true },
    ];
    expect(marqueeHits(rectFrom({ x: 40, y: 40 }, { x: 210, y: 60 }), boxes)).toEqual(["a", "b"]);
    expect(marqueeHits(rectFrom({ x: 210, y: 60 }, { x: 40, y: 40 }), boxes)).toEqual(["a", "b"]);
    expect(marqueeHits(rectFrom({ x: 60, y: -10 }, { x: 190, y: 10 }), boxes)).toEqual([]);
    expect(marqueeHits(rectFrom({ x: -10, y: -10 }, { x: 10, y: 10 }), boxes)).toEqual(["a"]);
    expect(unionIds(["a", "b"], ["b", "c"])).toEqual(["a", "b", "c"]);
  });
});

describe("dockLayout & revealViewport", () => {
  const wide = { width: 1440, height: 900 }, base = { top: 52, right: 80, bottom: 150, left: 80 };
  it("positions docked inspector beside chat, clears bottom chrome, and computes fit insets", () => {
    const l = dockLayout(wide, { docked: true, panel: false, chatWidth: 0, chrome: { left: 440, right: 1000, top: 812 } });
    expect(l).toMatchObject({ right: DOCK_GAP, bottom: DOCK_GAP, width: DOCK_WIDTH, statusRight: DOCK_GAP + DOCK_WIDTH + DOCK_GAP });
    expect(dockLayout(wide, { docked: true, panel: true, chatWidth: 0, chrome: null }).width).toBe(DOCK_WIDTH_PANEL);

    const chat = dockLayout(wide, { docked: true, panel: true, chatWidth: 400, chrome: null });
    expect(chat.right).toBe(400 + DOCK_GAP);
    expect(wide.width - chat.right).toBeLessThanOrEqual(1040);
    expect(dockInsets(base, wide, chat, false, true).right).toBe(base.right + 400 + DOCK_WIDTH_PANEL + DOCK_GAP);

    const size = { width: 1024, height: 768 };
    expect(size.height - dockLayout(size, { docked: true, panel: true, chatWidth: 0, chrome: { left: 202, right: 822, top: 692 } }).bottom).toBeLessThanOrEqual(692 - DOCK_GAP);
    expect(size.height - dockLayout(size, { docked: true, panel: false, chatWidth: 400, chrome: { left: 10, right: 614, top: 692 } }).bottom).toBeLessThanOrEqual(692 - DOCK_GAP);

    const closed = dockLayout(wide, { docked: false, panel: false, chatWidth: 0, chrome: null });
    expect(dockInsets(base, wide, closed, false, false)).toEqual(base);
    expect(dockInsets(base, { width: 390, height: 844 }, closed, true, true).bottom).toBe(Math.round(844 * 0.48));
    const pinnedOnly = dockLayout(wide, { docked: false, panel: false, chatWidth: 400, chrome: null });
    expect(dockInsets(base, wide, pinnedOnly, false, false).right).toBe(base.right + 400);
    expect(dockInsets(base, { width: 390, height: 844 }, pinnedOnly, true, false)).toEqual(base);
  });

  it("revealViewport keeps inside rects and pans minimally from all edges or large rects", () => {
    const size = { width: 1000, height: 800 }, insets = { top: 50, right: 100, bottom: 80, left: 20 };
    const v = { x: 500, y: 400, zoom: 1 };
    expect(revealViewport(v, size, { left: -100, top: -100, right: 100, bottom: 100 }, insets)).toBe(v);
    expect(revealViewport({ x: 500, y: 400, zoom: 2 }, size, { left: 100, top: 100, right: 300, bottom: 250 }, insets)).toEqual({ x: 300, y: 220, zoom: 2 });
    expect(revealViewport({ x: 0, y: 0, zoom: 1 }, size, { left: -50, top: -20, right: 10, bottom: 10 }, insets)).toEqual({ x: 70, y: 70, zoom: 1 });
    expect(revealViewport({ x: 0, y: 0, zoom: 1 }, size, { left: 500, top: 500, right: 2500, bottom: 2500 }, insets)).toEqual({ x: -480, y: -450, zoom: 1 });
  });
});

describe("snap maths & file-in timing", () => {
  const box = (left: number, top: number, width: number, height: number): SnapBox => ({ left, top, width, height });
  it("snapMove snaps edges/centres/multi-edge/multi-selection at screen-px threshold and snapBox has no extent", () => {
    const a = box(0, 0, 200, 200);
    expect(snapMove(box(204, 300, 100, 100), [a], 1)).toEqual({ box: box(200, 300, 100, 100), guides: [{ axis: "x", at: 200, from: 0, to: 400 }] });
    expect(snapMove(box(207, 500, 100, 100), [a], 1)).toEqual({ box: box(207, 500, 100, 100), guides: [] });
    expect(snapThreshold(1)).toBe(SNAP_PX);
    expect(snapMove(box(202.5, 400, 50, 50), [a], 2).box.left).toBe(200);
    expect(snapMove(box(203.5, 400, 50, 50), [a], 2).box.left).toBe(203.5);
    expect(snapMove(box(211, 400, 50, 50), [a], 0.5).box.left).toBe(200);
    expect(snapMove(box(213, 400, 50, 50), [a], 0.5).box.left).toBe(213);
    expect(snapMove(box(78, 400, 50, 50), [a], 1)).toEqual({ box: box(75, 400, 50, 50), guides: [{ axis: "x", at: 100, from: 0, to: 450 }] });

    const multi = snapMove(box(604, 204, 400, 250), [box(0, 0, 1000, 800), box(0, 0, 1000, 200), box(0, 200, 600, 300)], 1);
    expect(multi.box).toEqual(box(600, 200, 400, 250));
    expect(multi.guides.map((g) => `${g.axis}${g.at}`).sort()).toEqual(["x1000", "x600", "y200"]);

    const sel = unionBox([box(10, 10, 50, 50), box(100, 40, 50, 80)])!;
    expect(sel).toEqual(box(10, 10, 140, 110));
    expect(snapMove(sel, [box(153, 500, 100, 100)], 1).box.left - sel.left).toBe(3);

    const frameSnap = snapBox(box(8, 600, 300, 300), box(0, 0, 2400, 2400), [box(100, 1300, 120, 120)], 0.25);
    expect(frameSnap.box.left).toBe(10);
    expect(frameSnap.guides.every((g) => g.from === undefined && g.to === undefined)).toBe(true);
  });

  it("snapResize snaps moving edges, enforces min edge, keeps aspect ratio, scales with zoom, filters candidates & perf", () => {
    const target = [box(300, 0, 100, 100)];
    expect(snapResize(box(0, 0, 200, 100), "e", 96, 0, target, 1)).toEqual({ box: box(0, 0, 300, 100), guides: [{ axis: "x", at: 300, from: 0, to: 100 }] });
    const nw = snapResize(box(500, 500, 200, 200), "nw", -96, -3, [box(300, 400, 100, 98)], 1);
    expect([nw.box.left, nw.box.top, nw.box.left + nw.box.width, nw.box.top + nw.box.height]).toEqual([400, 498, 700, 700]);
    const clamped = snapResize(box(0, 0, 200, 100), "e", -197, 0, [box(-100, 0, 100, 100)], 1);
    expect(clamped.box.width).toBeGreaterThanOrEqual(16);
    expect(clamped.box.left).toBe(0);
    const locked = snapResize(box(0, 0, 200, 100), "se", 96, 10, target, 1, true);
    expect(locked.box.width / locked.box.height).toBeCloseTo(2, 10);
    expect(locked.box.left + locked.box.width).toBe(300);
    expect(locked.guides.map((g) => g.axis)).toEqual(["x"]);
    expect(snapResize(box(0, 0, 200, 100), "e", 97.5, 0, target, 2).box.width).toBe(300);
    expect(snapResize(box(0, 0, 200, 100), "e", 96.5, 0, target, 2).box.width).toBe(296.5);

    const near = box(1003, 10, 50, 50), far = box(2000, 10, 50, 50), inside = box(10, 10, 50, 50);
    expect(nearTargets([near, far, inside], { left: 0, top: 0, right: 1000, bottom: 800 }, 6)).toEqual([near, inside]);
    expect(worldBox({ left: 100, top: 100, width: 50, height: 20, scaleX: 2, scaleY: -1 })).toEqual(box(50, 90, 100, 20));
    expect([snapActive(true, false), snapActive(true, true), snapActive(false, false), snapActive(false, true)]).toEqual([true, false, false, true]);

    const many = Array.from({ length: 400 }, (_, i) => box((i % 20) * 230, Math.floor(i / 20) * 230, 200, 200));
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) snapMove(box(i * 3.7, i * 2.3, 180, 120), many, 1);
    expect((performance.now() - t0) / 1000).toBeLessThan(2);
  });

  it("file-in timing crossfades near arrival and finishes before the spring tail", () => {
    expect(FILE_IN_ARRIVE_AT).toBeGreaterThanOrEqual(0.97);
    expect(FILE_IN_ARRIVE_MS).toBeGreaterThan(250);
    expect(FILE_IN_MS).toBe(FILE_IN_ARRIVE_MS + FILE_IN_GHOST_FADE_MS);
    expect(FILE_IN_MS).toBeLessThan(FLY_MS);
    expect(FILE_IN_MS).toBeLessThan(550);
  });
});

describe("sync-grant & runtime sync address policy", () => {
  it("open & google sync grants enforce origin, membership, session and canvas registration", async () => {
    const store = getStore(ensurePersonalOwner(getIdentityStore()));
    store.registerCanvas("grant", "Grant");
    const req = (origin: string, id = "grant") => new Request(`http://127.0.0.1:5540/api/canvases/${id}/sync-grant`, { method: "POST", headers: { host: "127.0.0.1:5540", origin } });
    const res = await grantPost(req("http://127.0.0.1:5540"), { params: Promise.resolve({ canvasId: "grant" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ documentName: "workspace:personal:project:grant", token: expect.any(String) });
    expect((await grantPost(req("https://other.invalid"), { params: Promise.resolve({ canvasId: "grant" }) })).status).toBe(403);
    expect((await grantPost(req("http://127.0.0.1:5540", "missing"), { params: Promise.resolve({ canvasId: "missing" }) })).status).toBe(404);

    const origin = "https://grant.fixture.test", db = getIdentityStore().db, now = Date.now(), token = randomAuthToken();
    for (const [k, v] of Object.entries({ STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin, STASH_OWNER_EMAIL: "owner@example.test", STASH_GOOGLE_CLIENT_ID: "synthetic", STASH_GOOGLE_CLIENT_SECRET: "synthetic" })) vi.stubEnv(k, v);
    db.prepare("INSERT INTO users(id,created_at) VALUES ('grant-user',?)").run(now);
    db.prepare("INSERT INTO workspaces VALUES ('grant-workspace','Grant',?)").run(now);
    db.prepare("INSERT INTO workspace_members VALUES ('grant-workspace','grant-user','owner','active',?,?)").run(now, now);
    db.prepare("INSERT INTO sessions VALUES ('grant-session','grant-user','grant@example.test',?,?,?,?,NULL)").run(createHash("sha256").update(token).digest("hex"), now, now, now + 600000);
    getStore({ workspaceId: "grant-workspace", userId: "grant-user" }).registerCanvas("one", "One");
    const call = (ws: string, id: string, pageOrigin: string, sess: boolean) => grantPost(new Request(`${origin}/api/canvases/${id}/sync-grant`, {
      method: "POST", headers: { host: new URL(origin).host, origin: pageOrigin, "x-stash-workspace": ws, ...(sess ? { cookie: "__Host-stash_session=" + token } : {}) },
    }), { params: Promise.resolve({ canvasId: id }) });
    expect((await call("grant-workspace", "one", origin, false)).status).toBe(401);
    expect((await call("personal", "one", origin, true)).status).toBe(403);
    expect((await call("grant-workspace", "one", "https://wrong.test", true)).status).toBe(403);
    expect((await call("grant-workspace", "missing", origin, true)).status).toBe(404);
    const good = await call("grant-workspace", "one", origin, true);
    expect(good.status).toBe(200);
    expect(good.headers.get("cache-control")).toContain("no-store");
    const grant = await good.json();
    expect(grant.documentName).toBe("workspace:grant-workspace:project:one");
    expect((db.prepare("SELECT token_hash FROM sync_grants WHERE user_id='grant-user'").get() as { token_hash: string } | undefined)?.token_hash).toBe(createHash("sha256").update(grant.token).digest("hex"));
  });

  it("runtime sync policy selects loopback/remote URLs, fails closed, and renders via RootLayout", async () => {
    const local = "ws://127.0.0.1:5695", remoteOrigin = "https://team-host.example:5696", remoteSync = "team-host.example:5697";
    const configure = () => {
      for (const [k, v] of Object.entries({ STASH_AUTH_MODE: "open", STASH_WEB_PORT: "5694", STASH_OPEN_REMOTE_ORIGIN: remoteOrigin, STASH_OPEN_REMOTE_SYNC_HOST: remoteSync, STASH_SYNC_ORIGINS: "http://127.0.0.1:5694,http://localhost:5694,http://127.0.0.1:5794" })) vi.stubEnv(k, v);
    };
    configure();
    const cfg = JSON.stringify(runtimeCanvasSyncPolicy());
    for (const o of ["http://127.0.0.1:5694", "http://localhost:5694", "http://127.0.0.1:5794"]) expect(chooseCanvasSyncUrl(o, cfg, local)).toBe(local);
    expect(chooseCanvasSyncUrl(remoteOrigin, cfg, local)).toBe("wss://" + remoteSync);
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", "different-host.example:5700");
    expect(chooseCanvasSyncUrl(remoteOrigin, JSON.stringify(runtimeCanvasSyncPolicy()), local)).toBe("wss://different-host.example:5700");
    for (const o of ["https://other.example", "http://127.0.0.1:1234", "http://team-host.example:5696", "https://team-host.example:443", "null"]) expect(chooseCanvasSyncUrl(o, cfg, local)).toBeNull();
    expect(chooseCanvasSyncUrl(remoteOrigin, "malformed", local)).toBeNull();
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", undefined);
    expect(chooseCanvasSyncUrl(remoteOrigin, JSON.stringify(runtimeCanvasSyncPolicy()), local)).toBeNull();

    configure();
    const withHtml = renderToStaticMarkup(await RootLayout({ children: null, modal: null }));
    expect(withHtml).toContain("data-stash-canvas-sync");
    expect(withHtml).toContain(remoteOrigin);
    expect(withHtml).toContain(remoteSync);

    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", undefined);
    vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", undefined);
    expect(runtimeCanvasSyncPolicy()).toBeUndefined();
    expect(renderToStaticMarkup(await RootLayout({ children: null, modal: null }))).not.toContain("data-stash-canvas-sync");
    for (const existing of [local, "ws://127.0.0.1:5331", "wss://fixture.example"]) expect(chooseCanvasSyncUrl("https://any.example", null, existing)).toBe(existing);
  });
});
