import { HocuspocusProvider } from "@hocuspocus/provider";
import { addLayer, addShape, addText, createCanvasDoc, createFrame, getFrame, LOCAL, ops, setBounds, setLocked } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { fixtureGrant } from "../../../sync/test/fixture";
import { moreTool } from "./more-tool";
import { CanvasHost, SNAP_STORAGE_KEY } from "@/canvas/CanvasHost";
import { boundsOf, resizeBox, resizeGroup } from "@/canvas/resize";
import { snapResize } from "@/maker-canvas/snap";
import { pickNode, rectOf, renderHost, stubFetch } from "./helpers";
import { drainCleanups, startTempSync, until, type CleanupList } from "./sync-helpers";

const SIZE = { width: 1200, height: 800 };
const NativeWS = createRequire(join(fileURLToPath(import.meta.url), "../../../../sync/package.json"))("ws") as typeof WebSocket;
const cleanups: CleanupList = [];

const host = () => screen.getByTestId("canvas-host");
const mkHost = (doc: Y.Doc, vp = { x: 600, y: 400, zoom: 1 }) => renderHost(doc, { viewportSize: SIZE, initialViewport: vp });
const card = (doc: Y.Doc, x: number, y: number, w = 200, h = 200, itemId = FIXTURES.image.id) =>
  ops.placeItem(doc, { itemId, itemKind: "image", x, y, width: w, height: h, cache: { title: itemId } }, LOCAL);
const boxOf = (doc: Y.Doc, id: string) => {
  const n = (doc.getMap("artboards").get(id) as { toJSON(): { left: number; top: number; width: number; height: number; type: string; parentId: string | null } }).toJSON();
  return { left: n.left - n.width / 2, top: n.top - n.height / 2, width: n.width, height: n.height, type: n.type, parentId: n.parentId };
};
const press = (tid: string, x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerDown(screen.getByTestId(tid), { button: 0, clientX: x, clientY: y, pointerId: 1, ...extra });
const move = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const up = (x: number, y: number, extra: Record<string, unknown> = {}) => fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1, ...extra });
const guides = () => screen.queryAllByTestId("canvas-guide").map((g) => `${g.dataset.axis}${g.dataset.at}`).sort();
const snapBtn = () => moreTool("canvas-tool-snap");
const snapState = () => {
  const at = document.activeElement as HTMLElement | null, on = snapBtn().getAttribute("aria-checked");
  fireEvent.click(screen.getByTestId("canvas-tool-more"));
  if (at === document.body) (document.activeElement as HTMLElement | null)?.blur(); else at?.focus();
  return on;
};
const zoomTwice = (x: number, y: number) => fireEvent.wheel(host(), { clientX: x, clientY: y, deltaY: -100 * Math.LN2, ctrlKey: true });
const watchers = (doc: Y.Doc) => ["artboards", "sections"].reduce((n, k) => n + (doc.getMap(k) as unknown as { _dEH: { l: unknown[] } })._dEH.l.length, 0);

function peerPair() {
  const a = createCanvasDoc(), b = createCanvasDoc();
  a.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(b, u, "peer"));
  b.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(a, u, "peer"));
  return { a, b };
}

async function tabs(canvasId: string) {
  const server = await startTempSync(cleanups, "stash-snap-peer-", { allowedOrigins: [window.location.origin], resolveItem: (id) => (id === FIXTURES.image.id ? (FIXTURES.image as never) : null) });
  vi.stubGlobal("WebSocket", NativeWS);
  const grant = fixtureGrant(canvasId);
  const [A, B] = [createCanvasDoc(), createCanvasDoc()];
  const [p, q] = [A, B].map((document) => new HocuspocusProvider({ url: `ws://127.0.0.1:${server.port}`, name: grant.name, token: grant.token, document }));
  cleanups.push(() => { p!.destroy(); q!.destroy(); A.destroy(); B.destroy(); });
  const tick = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  await until(() => !!p!.isSynced && !!q!.isSynced, "both tabs synced", 8000, tick);
  const S = () => server.hocuspocus.documents.get(grant.name) as unknown as Y.Doc;
  const json = (d: Y.Doc) => JSON.stringify(d.getMap("artboards").toJSON());
  const same = () => until(() => !!S() && json(A) === json(B) && json(A) === json(S()), "agree", 8000, tick);
  return { A, B, S, same };
}

beforeEach(() => { window.localStorage.clear(); stubFetch(); });
afterEach(async () => { cleanup(); await drainCleanups(cleanups); vi.unstubAllGlobals(); window.localStorage.clear(); delete window.stash; });

const openPosition = () => { if (!screen.queryByTestId("maker-node-x")) fireEvent.click(screen.getByTestId("maker-frame-settings-toggle")); };

describe("snapping in CanvasHost (N5)", () => {
  it("moving a scaled layer in the inspector keeps its size, and a new width is the width you see", () => {
    const doc = createCanvasDoc(), f = createFrame(doc, { makeType: "board", presetId: "custom", width: 600, height: 400, x: 0, y: 0 }, LOCAL);
    const box = addShape(doc, { frameId: f, shape: "rect", x: 100, y: 100, width: 200, height: 100 }, LOCAL);
    ops.setNodeTransform(doc, box, { scaleX: 0.5, scaleY: 0.5 }, LOCAL);
    mkHost(doc);
    pickNode(`maker-node-${box}`);
    openPosition();
    const type = (id: string, value: string) => { const el = screen.getByTestId(id); fireEvent.change(el, { target: { value } }); fireEvent.blur(el); };
    type("maker-node-x", "200"); type("maker-node-x", "210");
    expect(boxOf(doc, box)).toMatchObject({ width: 200, height: 100 });
    expect((screen.getByTestId("maker-node-x") as HTMLInputElement).value).toBe("210");
    type("maker-node-w", "80");
    expect(boxOf(doc, box)).toMatchObject({ width: 160, height: 100 });
    expect((screen.getByTestId("maker-node-x") as HTMLInputElement).value).toBe("210");
    // too small to store at this scale: it stops at the smallest size without sliding
    act(() => ops.setNodeTransform(doc, box, { scaleX: -4, scaleY: 4, angle: 30 }, LOCAL));
    const x = (screen.getByTestId("maker-node-x") as HTMLInputElement).value;
    type("maker-node-w", "1");
    expect(boxOf(doc, box)).toMatchObject({ width: 1, height: 100 });
    // asked again, the field still shows the width it has, and the next edit is not taken for someone else's
    const w = () => (screen.getByTestId("maker-node-w") as HTMLInputElement).value;
    type("maker-node-w", "1"); expect(w()).toBe("4");
    type("maker-node-w", "40"); expect(w()).toBe("40");
    expect(boxOf(doc, box)).toMatchObject({ width: 10, height: 100 });
    type("maker-node-w", "4");
    expect((screen.getByTestId("maker-node-x") as HTMLInputElement).value).toBe(x);
  });
  it("the W and H fields only take a size the layer can have at its scale, so the next edit is never a false conflict", () => {
    const doc = createCanvasDoc(), f = createFrame(doc, { makeType: "board", presetId: "custom", width: 600, height: 400, x: 0, y: 0 }, LOCAL);
    const box = addShape(doc, { frameId: f, shape: "rect", x: 100, y: 100, width: 200, height: 100 }, LOCAL);
    mkHost(doc); pickNode(`maker-node-${box}`); openPosition();
    const type = (id: string, value: string) => { const el = screen.getByTestId(id); fireEvent.change(el, { target: { value } }); fireEvent.blur(el); return (screen.getByTestId(id) as HTMLInputElement).value; };
    for (const [scale, typed, shown, next] of [[0.000001, "20", "10", "5"], [10000, "1", "10000", "10000"], [1.25, "1.25", "1", "40"], [-1.25, "1.25", "1", "40"], [2.5, "1", "3", "40"], [1, "40.4", "40", "50"]] as const) {
      act(() => { ops.setNodeTransform(doc, box, { scaleX: scale, scaleY: scale }, LOCAL); });
      for (const id of ["maker-node-w", "maker-node-h"]) {
        expect(type(id, typed), `${id} at ${scale}`).toBe(shown);
        expect(type(id, typed), `${id} at ${scale}, again`).toBe(shown);
        expect(type(id, next), `${id} at ${scale}, next`).toBe(next);
        expect(screen.queryByTestId(`${id}-conflict`)).toBeNull();
      }
    }
  });
  it("text that grows in a scaled or turned layer keeps its first line where it was", () => {
    // scrollHeight is measured on the editor, which is laid out at the size on screen
    for (const [scale, angle, measured, after, start = 40] of [[1, 0, 90, 90], [2, 0, 90, 90], [2, 0, 60, 80], [0.5, 0, 90, 90], [0.5, 0, 30, 30], [-2, 0, 90, 90], [0, 0, 90, 90], [1, 90, 90, 90], [2, 90, 90, 90], [100, 0, 60, 100, 0.5]] as const) {
      const by = Math.abs(scale || 1), name = `scale ${scale}, angle ${angle}, measured ${measured}`;
      const doc = createCanvasDoc(), f = createFrame(doc, { makeType: "board", presetId: "custom", width: 600, height: 400, x: 0, y: 0 }, LOCAL);
      const text = addText(doc, { frameId: f, text: "Before", x: 100, y: 100, width: 200, height: 40 }, LOCAL);
      if (start !== 40) (doc.getMap("artboards").get(text) as Y.Map<number>).set("height", start);
      ops.setNodeTransform(doc, text, { scaleX: scale, scaleY: scale, angle }, LOCAL);
      const seen = () => {
        const n = (doc.getMap("artboards").get(text) as Y.Map<number>).toJSON(), up = (n.height * by) / 2, a = (angle * Math.PI) / 180;
        return { edge: [n.left + Math.sin(a) * up, n.top - Math.cos(a) * up].map((v) => Math.round(v * 1000) / 1000), shown: n.height * by };
      };
      const { edge, shown } = seen();
      mkHost(doc);
      fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
      const editor = screen.getByTestId(`maker-text-editor-${text}`);
      expect(editor.style.height).toBe(`${shown}px`);
      // it turns around the middle it had, so it does not move while it grows either
      expect(editor.style.transformOrigin, name).toBe(`50% ${shown / 2}px`);
      // like a browser's: what the text needs, but never less than the height it has
      let needs: number = measured + 200;
      Object.defineProperty(editor, "scrollHeight", { get: () => Math.max(needs, parseFloat(editor.style.height)) });
      fireEvent.input(editor, { target: { value: "Before\nand\nfar\ntoo\nmuch" } });
      needs = measured;
      fireEvent.input(editor, { target: { value: "Before\nand after" } }); fireEvent.blur(editor);
      expect(seen(), name).toEqual({ edge, shown: after });
      cleanup();
    }
  });
  it("moving or widening a thin line does not thicken it", () => {
    const doc = createCanvasDoc(), f = createFrame(doc, { makeType: "board", presetId: "custom", width: 600, height: 400, x: 0, y: 0 }, LOCAL);
    const line = addShape(doc, { frameId: f, shape: "rect", x: 100, y: 100, width: 200, height: 2 }, LOCAL);
    mkHost(doc);
    pickNode(`maker-node-${line}`);
    openPosition();
    const x = screen.getByTestId("maker-node-x");
    fireEvent.change(x, { target: { value: "150" } }); fireEvent.blur(x);
    expect(boxOf(doc, line)).toMatchObject({ left: -150, width: 200, height: 2 });
    press(`maker-resize-${line}`, 650, 302); move(687, 302); up(687, 302);
    expect(boxOf(doc, line)).toMatchObject({ left: -150, width: 237, height: 2 });
    // near a snap line, a level pull still leaves the height alone
    const level = snapResize({ left: 0, top: 195, width: 200, height: 2 }, "se", 37, 0, [{ left: 0, top: 0, width: 600, height: 400 }], 1);
    expect(level.box).toMatchObject({ width: 237, height: 2 });
    // nor does a snap line fling it to a new size when the proportions are held
    const held = snapResize({ left: 0, top: 195, width: 200, height: 2 }, "se", 37, 0, [{ left: 0, top: 0, width: 600, height: 400 }], 1, true).box;
    expect(held.width).toBeCloseTo(237); expect(held.height).toBeCloseTo(2.37);
    for (const boxes of [[{ x: 0, y: 0, w: 200, h: 2 }], [{ x: 0, y: 0, w: 14, h: 14 }, { x: 30, y: 0, w: 14, h: 14 }]]) {
      const out = boxes.length === 1 ? [resizeBox(boxes[0]!, "e", 50, 0)] : resizeGroup(boxes, "e", 50, 0);
      expect(out.map((b) => b.h)).toEqual(boxes.map((b) => b.h));
      expect(boundsOf(out)!.w).toBe(boundsOf(boxes)!.w + 50);
    }
  });
  it("snaps cards, frames, multi-selection and resizes; handles Alt, toggle/S persistence, IME, Escape, blur & undo", async () => {
    const doc = createCanvasDoc();
    card(doc, 0, 0);
    const b = card(doc, 400, 300), c = card(doc, 700, 600);
    const first = mkHost(doc);
    // Card snap + undo in one step
    press(`canvas-node-${b}`, 1000, 700);
    move(804, 700);
    expect(boxOf(doc, b).left).toBe(100);
    expect(guides()).toEqual(["x100"]);
    // Mid-drag toggle, S, Alt, blur
    fireEvent.click(snapBtn()); expect([guides(), boxOf(doc, b).left]).toEqual([[], 104]);
    const snapRow = snapBtn(); expect(screen.getByTestId("canvas-snap-off-mark")).toBeTruthy();
    fireEvent.click(snapRow); expect([guides(), boxOf(doc, b).left]).toEqual([["x100"], 100]);
    fireEvent.keyDown(window, { key: "Alt", altKey: true }); expect(boxOf(doc, b).left).toBe(104);
    fireEvent.keyUp(window, { key: "Alt" }); expect(boxOf(doc, b).left).toBe(100);
    fireEvent(window, new Event("blur")); expect(guides()).toEqual([]);
    // Escape cancels move & keeps selection
    fireEvent.keyDown(host(), { key: "Escape" });
    expect(boxOf(doc, b).left).toBe(300);
    expect(screen.getByTestId(`canvas-node-${b}`).dataset.selected).toBe("true");
    // Multi-selection snap + undo
    press(`canvas-node-${c}`, 1300, 1000, { shiftKey: true }); up(1300, 1000);
    press(`canvas-node-${b}`, 1000, 700); move(803, 700); up(803, 700);
    expect([boxOf(doc, b).left, boxOf(doc, c).left]).toEqual([100, 400]);
    host().focus(); fireEvent.keyDown(host(), { key: "z", metaKey: true });
    expect(boxOf(doc, b).left).toBe(300);
    // Resize snap + Alt on release + Escape
    press(`canvas-node-${b}`, 1000, 700); up(1000, 700);
    press(`canvas-node-resize-${b}-w`, 900, 700); move(704, 700);
    expect(boxOf(doc, b)).toMatchObject({ left: 100, width: 400 });
    fireEvent.keyDown(host(), { key: "Escape" }); expect(boxOf(doc, b).left).toBe(300);
    press(`canvas-node-resize-${b}-w`, 900, 700); move(704, 700); up(704, 700, { altKey: true });
    expect(boxOf(doc, b)).toMatchObject({ left: 104, width: 396 });
    // Toggle persistence, S on host/body, ignore Cmd+S / IME / input
    fireEvent.click(snapBtn());
    expect(window.localStorage.getItem(SNAP_STORAGE_KEY)).toBe("off");
    first.unmount();
    mkHost(doc);
    await waitFor(() => expect(snapState()).toBe("false"));
    host().focus(); fireEvent.keyDown(host(), { key: "s" }); expect(snapState()).toBe("true");
    for (const [t, init] of [[host(), { isComposing: true }], [host(), { keyCode: 229 }], [document.body, { isComposing: true }], [host(), { metaKey: true }]] as const) {
      fireEvent.keyDown(t, { key: "s", ...init }); expect(snapState()).toBe("true");
    }
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "s" }); expect(snapState()).toBe("false");
  });

  it("handles three-edge frame example (outside cards & inside layers), frame move/resize limits, zoom mid-drag, swap & jitter", async () => {
    stubFetch({ [FIXTURES.image.id]: FIXTURES.image });
    const VP = { x: 600, y: 400, zoom: 0.25 };
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const f = getFrame(doc, frame)!;
    addShape(doc, { frameId: frame, shape: "rect", x: 0, y: 0, width: f.width, height: 400, name: "Section" }, LOCAL);
    const fl = f.left - f.width / 2, ft = f.top - f.height / 2, fr = fl + f.width;
    const c1 = card(doc, -2000, 0, 800, 600), c2 = card(doc, -2000, 1500, 1600, 500);
    mkHost(doc, VP);
    press(`canvas-node-${c1}`, 100, 400);
    const d1 = { x: (fl + 8 - -2400) / 4, y: (ft + 400 + 8 - -300) / 4 };
    move(100 + d1.x, 400 + d1.y);
    expect(guides()).toEqual([`x${fl}`, `y${ft + 400}`].sort());
    up(100 + d1.x, 400 + d1.y);
    await waitFor(() => expect(boxOf(doc, c1)).toMatchObject({ type: "layer", parentId: frame, left: fl, top: ft + 400 }));
    const c1r = fl + 800;
    press(`canvas-node-${c2}`, 100, 775);
    const d2 = { x: (c1r + 8 - -2800) / 4, y: (ft + 400 + 6 - 1250) / 4 };
    move(100 + d2.x, 775 + d2.y);
    expect(guides()).toEqual([`x${c1r}`, `x${fr}`, `y${ft + 400}`].sort());
    up(100 + d2.x, 775 + d2.y);
    await waitFor(() => expect(boxOf(doc, c2)).toMatchObject({ type: "layer", parentId: frame, left: c1r, top: ft + 400 }));
    cleanup();

    // Zoom mid-drag without jump + doc swap/destroy cleanup + aspect-locked snapResize & edge limits
    const dZ = createCanvasDoc();
    card(dZ, 0, 0);
    const bz = card(dZ, 500, 0);
    const rZ = mkHost(dZ);
    press(`canvas-node-${bz}`, 1100, 400); move(900, 400); expect(boxOf(dZ, bz).left).toBe(200);
    zoomTwice(900, 400); move(902, 400); expect(boxOf(dZ, bz).left).toBeCloseTo(201);
    move(902 - 198, 400); expect(boxOf(dZ, bz).left).toBe(100); expect(guides()).toContain("x100");
    // Swap mid-drag drops guides & observers cleanly.
    const idle = watchers(dZ);
    const fresh = createCanvasDoc();
    rZ.swap(fresh);
    expect(guides()).toEqual([]);
    expect(watchers(dZ)).toBeLessThan(idle);
    cleanup();

    // Pure snapResize limits & aspect-locked cross-axis snap
    expect(snapResize({ left: 0, top: 0, width: 8180, height: 100 }, "e", 10, 0, [{ left: 8194, top: 0, width: 100, height: 100 }], 1, false, 8192)).toMatchObject({ box: { width: 8190 }, guides: [] });
    expect(snapResize({ left: 0, top: 500, width: 100, height: 100 }, "e", -83, 0, [{ left: -87, top: 0, width: 100, height: 100 }], 1)).toMatchObject({ box: { width: 17 }, guides: [] });
    expect(snapResize({ left: 0, top: 0, width: 200, height: 100 }, "se", 100, 0, [{ left: 500, top: 154, width: 100, height: 100 }], 1, true).box).toEqual({ left: 0, top: 0, width: 308, height: 154 });
    expect(snapResize({ left: 0, top: 0, width: 200, height: 100 }, "se", 0, 50, [{ left: 304, top: 500, width: 100, height: 100 }], 1, true).box).toEqual({ left: 0, top: 0, width: 304, height: 152 });

    // Held snap jitter does not re-render host repeatedly
    const dp = createCanvasDoc(); card(dp, 0, 0); const bp = card(dp, 400, 300);
    let commits = 0;
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Profiler id="host" onRender={() => commits++}><CanvasHost canvasId="test" doc={dp} viewportSize={SIZE} initialViewport={{ x: 600, y: 400, zoom: 1 }} /></Profiler></QueryClientProvider>);
    host().getBoundingClientRect = () => rectOf(SIZE.width, SIZE.height);
    press(`canvas-node-${bp}`, 1000, 700); move(804, 700); commits = 0;
    for (let i = 0; i < 10; i++) move(804 + (i % 2) * 0.5, 700);
    expect(commits).toBeLessThanOrEqual(1);
    up(804, 700);
  });

  it("drops guides immediately on peer edit during move/resize, runs raw, and recovers on next drag", async () => {
    const { a: A, b: B } = peerPair();
    const t = card(A, 0, 0), b = card(A, 400, 300);
    mkHost(A);
    press(`canvas-node-${b}`, 1000, 700); up(1000, 700);
    press(`canvas-node-resize-${b}-w`, 900, 700); move(704, 700);
    expect(guides()).toContain("x100");
    act(() => ops.moveNodes(B, [t], 4, 0, LOCAL));
    expect(guides()).toEqual([]);
    move(703, 700); expect(boxOf(A, b).left).toBe(103); up(703, 700);
    expect(boxOf(B, b).left).toBe(103);
    cleanup();

    // Real sync server peer edit & solo round-trip verification
    const { A: sA, B: sB, S, same } = await tabs("snap-peer-all");
    card(sB, 0, 0);
    const sb = card(sB, 400, 300);
    await same();
    mkHost(sA);
    press(`canvas-node-${sb}`, 1000, 700); move(804, 700); await same();
    expect(guides()).toContain("x100");
    act(() => { ops.moveNodes(sB, [sb], 50, 0, LOCAL); setBounds(sB, sb, { width: 240 }, LOCAL); });
    await same();
    expect(boxOf(sA, sb)).toMatchObject({ left: 130, width: 240 });
    expect(guides()).toEqual([]);
    move(805, 700); await same();
    expect(boxOf(sA, sb)).toMatchObject({ left: 135, width: 240 });
    up(805, 700); await same();
    expect(boxOf(S(), sb)).toMatchObject({ left: 135, width: 240 });
    // Next drag snaps again; local lock drops guides
    press(`canvas-node-${sb}`, 1035, 700); move(1002, 700);
    expect(boxOf(sA, sb).left).toBe(100);
    expect(guides()).toContain("x100");
    act(() => setLocked(sB, [sb], true, LOCAL)); await same();
    expect(guides()).toEqual([]);
    move(704, 700); await same();
    expect(boxOf(sA, sb).left).toBe(100);
    up(704, 700);
  }, 40000);
});
