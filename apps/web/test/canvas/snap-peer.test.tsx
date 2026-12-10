/**
 * N5 snapping, verify fix batch 2: a peer's edit while a snapped move or resize is held. Two tabs through a real
 * apps/sync server (isolated test port): tab A runs the host, tab B is a plain provider. The guides go the moment the
 * peer's edit arrives, before any pointer event, and the rest of that gesture runs raw; the next gesture snaps again.
 * Plus a resize released with Alt on the release alone (verify WARN).
 */
import { startTestSync, fixtureGrant } from "../../../sync/test/fixture";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { createCanvasDoc, LOCAL, ops, setBounds, setLocked } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { SyncServerHandle } from "../../../sync/src/server";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1200, height: 800 };
const host = () => screen.getByTestId("canvas-host");
function renderHost(doc: Y.Doc) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (d: Y.Doc) => (
    <QueryClientProvider client={qc}>
      <CanvasHost canvasId="test" doc={d} viewportSize={SIZE} initialViewport={{ x: 600, y: 400, zoom: 1 }} />
    </QueryClientProvider>
  );
  const utils = render(tree(doc));
  host().getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return { again: (d: Y.Doc) => utils.rerender(tree(d)) };
}
/** Deep observers on a doc's two node maps (Yjs keeps them in `_dEH.l`); a held gesture adds some (its take-back and peer watch). */
const watchers = (doc: Y.Doc) => ["artboards", "sections"].reduce((n, k) => n + (doc.getMap(k) as unknown as { _dEH: { l: unknown[] } })._dEH.l.length, 0);
const card = (doc: Y.Doc, x: number, y: number, w = 200, h = 200) =>
  ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x, y, width: w, height: h, cache: { title: "card" } }, LOCAL);
/** A node's edge-based world box. */
const boxOf = (doc: Y.Doc, id: string) => {
  const n = (doc.getMap("artboards").get(id) as { toJSON(): { left: number; top: number; width: number; height: number } }).toJSON();
  return { left: n.left - n.width / 2, top: n.top - n.height / 2, width: n.width, height: n.height };
};
const press = (testId: string, x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: x, clientY: y, pointerId: 1, ...extra });
const move = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const up = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const guides = () => screen.queryAllByTestId("canvas-guide").map((g) => `${g.dataset.axis}${g.dataset.at}`).sort();

async function until(cond: () => boolean, what: string, ms = 8000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  }
}
// apps/web has no ws dependency of its own: borrow apps/sync's (test only).
const NativeWS = createRequire(join(fileURLToPath(import.meta.url), "../../../../sync/package.json"))("ws") as typeof WebSocket;

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(async () => {
  cleanup();
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  delete window.stash;
});

/** Tabs A and B on one canvas through a real sync server; `same()` once all three hold the same artboards. */
async function tabs(canvasId: string) {
  const dir = mkdtempSync(join(tmpdir(), "stash-snap-peer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const server: SyncServerHandle = await startTestSync({
    dbPath: join(dir, "canvas.db"),
    allowedOrigins: [window.location.origin],
    resolveItem: (id) => (id === FIXTURES.image.id ? (FIXTURES.image as never) : null),
  });
  cleanups.push(() => server.stop());
  vi.stubGlobal("WebSocket", NativeWS);
  const grant = fixtureGrant(canvasId);
  const [A, B] = [createCanvasDoc(), createCanvasDoc()];
  const [p, q] = [A, B].map((document) => new HocuspocusProvider({ url: `ws://127.0.0.1:${server.port}`, name: grant.name, token: grant.token, document }));
  cleanups.push(() => { p!.destroy(); q!.destroy(); A.destroy(); B.destroy(); });
  await until(() => !!p!.isSynced && !!q!.isSynced, "both tabs synced");
  const S = () => server.hocuspocus.documents.get(grant.name) as unknown as Y.Doc;
  const json = (d: Y.Doc) => JSON.stringify(d.getMap("artboards").toJSON());
  const same = () => until(() => !!S() && json(A) === json(B) && json(A) === json(S()), "A, B and the server to agree");
  return { A, B, S, same };
}

// At zoom 1 with the view at (600, 400), world (x, y) is screen (x + 600, y + 400); the threshold is 6 world px.
// Card `a` spans x -100..100; card `b` spans x 300..500, centre screen (1000, 700). Pressing b and moving to x 804
// puts its raw left at 104, which snaps to 100 (a's right edge): guide x100.
// Real-provider tests wait for one of the three isolated test ports (up to 30 s when other suites hold them).
describe("a peer's edit while a snapped move is held (verify BLOCK 1)", { timeout: 40000 }, () => {
  it("the peer moves and widens the dragged card: the guide goes at once, the peer's values stay, the next drag snaps", async () => {
    const { A, B, S, same } = await tabs("snap-peer-same");
    const a = card(B, 0, 0);
    const b = card(B, 400, 300);
    await same();
    renderHost(A);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    await same();
    expect(boxOf(A, b).left).toBe(100);
    expect(guides()).toContain("x100");
    act(() => ops.moveNodes(B, [b], 50, 0, LOCAL));
    act(() => setBounds(B, b, { width: 240 }, LOCAL));
    await same();
    // Stationary: no pointer event since the peer's edit.
    expect(boxOf(A, b)).toEqual({ left: 130, top: 200, width: 240, height: 200 });
    expect(guides()).toEqual([]);
    // The rest of the gesture is raw and additive: the 4-unit snap correction goes and 1 px adds 1 world unit, both on
    // top of the peer's place and width; no guide comes back.
    move(805, 700);
    await same();
    expect(boxOf(A, b)).toEqual({ left: 135, top: 200, width: 240, height: 200 });
    expect(guides()).toEqual([]);
    up(805, 700);
    await same();
    expect(boxOf(S(), b)).toEqual({ left: 135, top: 200, width: 240, height: 200 });
    // The next gesture snaps again: b's left 135 moved by -33 is 102, 2 px from a's right edge.
    press(`canvas-node-${b}`, 1035, 700);
    move(1002, 700);
    expect(boxOf(A, b).left).toBe(100);
    expect(guides()).toContain("x100");
    up(1002, 700);
    await same();
    expect(boxOf(B, a)).toEqual({ left: -100, top: -100, width: 200, height: 200 });
  });

  it("the peer moves another selected card: the guide goes at once", async () => {
    const { A, B, same } = await tabs("snap-peer-group");
    card(B, 0, 0);
    const b = card(B, 400, 300);
    const c = card(B, 700, 300);
    await same();
    renderHost(A);
    press(`canvas-node-${b}`, 1000, 700);
    up(1000, 700);
    press(`canvas-node-${c}`, 1300, 700, { shiftKey: true });
    up(1300, 700);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    await same();
    expect(guides()).toContain("x100");
    act(() => ops.moveNodes(B, [c], -370, 0, LOCAL));
    await same();
    expect(boxOf(A, c).left).toBe(30);
    expect(guides()).toEqual([]);
    move(805, 700);
    await same();
    expect(boxOf(A, b).left).toBe(105);
    expect(boxOf(A, c).left).toBe(35);
    expect(guides()).toEqual([]);
    up(805, 700);
  });

  it("the peer moves the snap target: the guide goes at once", async () => {
    const { A, B, same } = await tabs("snap-peer-target");
    const a = card(B, 0, 0);
    const b = card(B, 400, 300);
    await same();
    renderHost(A);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    await same();
    expect(guides()).toContain("x100");
    act(() => ops.moveNodes(B, [a], 4, 0, LOCAL));
    await same();
    expect(boxOf(A, a).left).toBe(-96);
    expect(guides()).toEqual([]);
    move(805, 700);
    await same();
    expect(boxOf(A, b).left).toBe(105);
    expect(boxOf(A, a).left).toBe(-96);
    expect(guides()).toEqual([]);
    up(805, 700);
  });

  it("the peer locks the dragged card: no guide on the next move, the card stays where the lock found it", async () => {
    const { A, B, S, same } = await tabs("snap-peer-lock");
    card(B, 0, 0);
    const b = card(B, 400, 300);
    await same();
    renderHost(A);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    await same();
    expect(guides()).toContain("x100");
    act(() => setLocked(B, [b], true, LOCAL));
    await same();
    expect(guides()).toEqual([]);
    // 100 px further left would put the raw left at 4, 4 px from a's centre line x0.
    move(704, 700);
    await same();
    expect(guides()).toEqual([]);
    expect(boxOf(A, b).left).toBe(100);
    up(704, 700);
    await same();
    expect(boxOf(S(), b).left).toBe(100);
  });
});

describe("this tab's own writes do not turn snapping off (verify BLOCK 1)", { timeout: 40000 }, () => {
  it("a solo drag with a live provider snaps over many moves; undo with no gesture leaves the next drag snapping", async () => {
    const { A, B, same } = await tabs("snap-peer-solo");
    card(B, 0, 0);
    const b = card(B, 400, 300);
    await same();
    renderHost(A);
    press(`canvas-node-${b}`, 1000, 700);
    // 40 moves, each followed by the server's round trip: near a's right edge it snaps every time, away it does not.
    for (let i = 0; i < 40; i++) {
      const near = i % 2 === 0;
      move(near ? 802 + (i % 4) : 830 + i, 700);
      await same();
      if (near) {
        expect(boxOf(A, b).left).toBe(100);
        expect(guides()).toContain("x100");
      } else expect(guides()).not.toContain("x100");
    }
    move(803, 700);
    up(803, 700);
    await same();
    expect(boxOf(B, b).left).toBe(100);
    // Undo with no gesture held: a local write, outside any gesture.
    fireEvent.keyDown(host(), { key: "z", metaKey: true });
    await same();
    expect(boxOf(A, b).left).toBe(300);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(boxOf(A, b).left).toBe(100);
    expect(guides()).toContain("x100");
    up(804, 700);
  });
});

describe("a resize released with Alt on the release alone (verify WARN)", () => {
  it("ends at the raw place; a plain click on the handle with Alt still writes nothing", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    renderHost(doc);
    press(`canvas-node-${b}`, 1000, 700);
    up(1000, 700);
    // West handle at x 900 (b's left 300); to 704 is raw left 104, which snaps to 100.
    press(`canvas-node-resize-${b}-w`, 900, 700);
    move(704, 700);
    expect(boxOf(doc, b).left).toBe(100);
    expect(guides()).toContain("x100");
    up(704, 700, { altKey: true });
    expect(boxOf(doc, b)).toEqual({ left: 104, top: 200, width: 396, height: 200 });
    expect(guides()).toEqual([]);
    // Guard: press and release on the handle with no move, Alt on the release: no write at all.
    let writes = 0;
    const count = () => { writes++; };
    doc.on("update", count);
    press(`canvas-node-resize-${b}-w`, 704, 700);
    up(704, 700, { altKey: true });
    doc.off("update", count);
    expect(writes).toBe(0);
    expect(boxOf(doc, b).left).toBe(104);
  });
});

describe("the peer watch lives only as long as its gesture (verify BLOCK 1)", () => {
  it("is removed at release, at Escape and at the doc swap", () => {
    const doc = createCanvasDoc();
    const b = card(doc, 400, 300);
    const { again } = renderHost(doc);
    const idle = watchers(doc);
    press(`canvas-node-${b}`, 1000, 700);
    expect(watchers(doc)).toBeGreaterThan(idle);
    move(900, 700);
    up(900, 700);
    expect(watchers(doc)).toBe(idle);
    press(`canvas-node-resize-${b}-w`, 800, 700);
    move(780, 700);
    expect(watchers(doc)).toBeGreaterThan(idle);
    fireEvent.keyDown(host(), { key: "Escape" });
    expect(watchers(doc)).toBe(idle);
    press(`canvas-node-${b}`, 900, 700);
    move(880, 700);
    expect(watchers(doc)).toBeGreaterThan(idle);
    const next = createCanvasDoc();
    again(next);
    expect(watchers(doc)).toBe(idle);
  });
});

/** Two docs kept in step as two browsers are: each local write reaches the other as a remote (non-local) one. */
function peerPair() {
  const a = createCanvasDoc();
  const b = createCanvasDoc();
  a.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(b, u, "peer"));
  b.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(a, u, "peer"));
  return { a, b };
}

describe("the same rules for a resize, and for a card this tab locks (verify BLOCK 1)", () => {
  it("a peer's edit during a snapped resize drops the guide at once and the resize goes on raw", () => {
    const { a: A, b: B } = peerPair();
    const t = card(A, 0, 0);
    const b = card(A, 400, 300);
    renderHost(A);
    press(`canvas-node-${b}`, 1000, 700);
    up(1000, 700);
    press(`canvas-node-resize-${b}-w`, 900, 700);
    move(704, 700);
    expect(boxOf(A, b).left).toBe(100);
    expect(guides()).toContain("x100");
    act(() => ops.moveNodes(B, [t], 4, 0, LOCAL));
    expect(boxOf(A, t).left).toBe(-96);
    expect(guides()).toEqual([]);
    move(703, 700);
    expect(boxOf(A, b).left).toBe(103);
    expect(guides()).toEqual([]);
    up(703, 700);
    expect(boxOf(B, b).left).toBe(103);
  });

  it("a card locked by this tab mid-drag draws no guide on the next move", () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300);
    renderHost(doc);
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(guides()).toContain("x100");
    act(() => setLocked(doc, [b], true, LOCAL));
    // 100 px further left would put the raw left at 4, 4 px from the other card's centre line x0.
    move(704, 700);
    expect(guides()).toEqual([]);
    expect(boxOf(doc, b).left).toBe(100);
    up(704, 700);
  });
});
