import { addLayer, addShape, addText, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, LOCAL, ops, setLocked } from "@stash/doc";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boundsOf, groupLocksRatio, HANDLES, isMediaNode, MIN_EDGE, resizeBox, resizeGroup, scaleInto } from "@/canvas/resize";
import { dragNode, pickNode, pressKey, renderHost, stubFetch, undoKey } from "./helpers";
import { moreTool } from "./more-tool";

type Doc = ReturnType<typeof createCanvasDoc>;
const card = (doc: Doc, x: number, title: string, w = 400, h = 500) =>
  ops.placeItem(doc, { itemId: `item-${title}-${x}`, itemKind: "image", x, y: 0, width: w, height: h, cache: { title, width: w, height: h } }, LOCAL);
const frame = (doc: Doc, x: number, name: string) => createFrame(doc, { makeType: "board", presetId: "board-free", x, y: 0, name }, LOCAL);
const cards = (doc: Doc) => ops.listItemNodes(doc).map((n) => n.id);
const frames = (doc: Doc) => listFrames(doc).map((f) => f.id);
const cardOf = (doc: Doc, id: string) => ops.listItemNodes(doc).find((n) => n.id === id)!;
const boxOf = (doc: Doc, id: string) => { const n = cardOf(doc, id); return [n.left - n.width / 2, n.top - n.height / 2, n.width, n.height] as const; };
const drag = (testId: string, pointerId = 2) => dragNode(testId, [100, 100], [200, 180], { pointerId, steps: [[160, 140], [200, 180]] });
const mountArrange = (doc: Doc) => renderHost(doc, { viewportSize: { width: 1200, height: 800 }, initialViewport: { x: 600, y: 400, zoom: 0.25 } }).host;

beforeEach(() => { stubFetch(); });
afterEach(() => { cleanup(); sessionStorage.removeItem("stash:inspector:advanced"); vi.unstubAllGlobals(); delete window.stash; });

describe("lock, stack order, keys, and guards", () => {
  it("locks/unlocks cards, frames, mixed selections, locked layers, and dot LOD lock mark", () => {
    const doc = createCanvasDoc(), id = card(doc, 0, "Alpha"), f = frame(doc, 3000, "Board");
    const s = addShape(doc, { frameId: f, shape: "rect", x: 100, y: 100, width: 600, height: 600, name: "Block" }, LOCAL);
    setLocked(doc, [s], true, LOCAL);
    const host = mountArrange(doc);

    pickNode(`canvas-node-${id}`);
    expect(screen.getByTestId(`canvas-node-resize-${id}`)).toBeTruthy();
    fireEvent.click(moreTool("canvas-tool-lock"));
    expect([cardOf(doc, id).locked, moreTool("canvas-tool-lock").getAttribute("aria-checked"), screen.getByTestId(`canvas-node-lock-${id}`).className.includes("opacity-100"), screen.queryByTestId(`canvas-node-resize-${id}`)]).toEqual([true, "true", true, null]);
    const at = [cardOf(doc, id).left, cardOf(doc, id).top];
    drag(`canvas-node-${id}`); host.focus(); pressKey(host, "ArrowRight"); pressKey(host, "Delete");
    expect([cards(doc), cardOf(doc, id).left, cardOf(doc, id).top]).toEqual([[id], at[0], at[1]]);

    pickNode(`maker-frame-${f}`, 3, { shiftKey: true });
    expect([moreTool("canvas-tool-lock").getAttribute("aria-checked"), (moreTool("canvas-tool-arrange-front") as HTMLButtonElement).disabled]).toEqual(["false", true]);
    fireEvent.click(moreTool("canvas-tool-lock")); expect([cardOf(doc, id).locked, getFrame(doc, f)!.locked]).toEqual([true, true]);
    fireEvent.click(moreTool("canvas-tool-lock")); expect([cardOf(doc, id).locked, getFrame(doc, f)!.locked]).toEqual([false, false]);

    pickNode(`maker-frame-${f}`);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle")); fireEvent.click(screen.getByTestId("maker-frame-lock"));
    expect([getFrame(doc, f)!.locked, screen.getByTestId(`maker-frame-lock-mark-${f}`).className.includes("opacity-100"), screen.queryByTestId(`maker-resize-${f}`)]).toEqual([true, true, null]);
    for (const w of ["front", "forward", "backward", "back"]) expect((screen.getByTestId(`maker-frame-arrange-${w}`) as HTMLButtonElement).disabled).toBe(true);
    const fat = [getFrame(doc, f)!.left, getFrame(doc, f)!.top];
    drag(`maker-frame-${f}`); host.focus(); pressKey(host, "ArrowDown"); pressKey(host, "Backspace");
    expect([frames(doc), getFrame(doc, f)!.left, getFrame(doc, f)!.top]).toEqual([[f], fat[0], fat[1]]);
    pressKey(host, "l", { ctrlKey: true, shiftKey: true });
    expect(getFrame(doc, f)!.locked).toBe(false);

    const s0 = frameChildren(doc, f).find((k) => k.id === s)!;
    drag(`maker-node-${s}`);
    expect(frameChildren(doc, f).find((k) => k.id === s)).toMatchObject({ left: s0.left, top: s0.top });
    expect(getFrame(doc, f)).toMatchObject({ left: fat[0], top: fat[1] });

    ops.resizeNode(doc, id, 40, 50, LOCAL);
    pickNode(`canvas-node-${id}`); fireEvent.click(moreTool("canvas-tool-lock"));
    expect([screen.getByTestId(`canvas-node-${id}`).getAttribute("data-lod"), screen.getByTestId(`canvas-node-lock-${id}`).className.includes("opacity-100")]).toEqual(["dot", true]);
    host.focus(); pressKey(host, "Escape");
    expect(screen.queryByTestId(`canvas-node-lock-${id}`)).toBeNull();
  });

  it("orders cards, frames, and layers via toolbar, inspector, and keys with per-step undo and focus/IME guards", () => {
    const doc = createCanvasDoc(), [a, b, c] = [card(doc, 0, "A"), card(doc, 100, "B"), card(doc, 200, "C")];
    const [f1, f2, f3] = [frame(doc, 0, "F1"), frame(doc, 200, "F2"), frame(doc, 400, "F3")];
    const s1 = addShape(doc, { frameId: f1, shape: "rect", x: 100, y: 100, width: 300, height: 300, name: "One" }, LOCAL);
    const s2 = addShape(doc, { frameId: f1, shape: "rect", x: 600, y: 100, width: 300, height: 300, name: "Two" }, LOCAL);
    const host = mountArrange(doc);

    pickNode(`canvas-node-${a}`);
    for (const [tool, order] of [["forward", [b, a, c]], ["front", [b, c, a]], ["backward", [b, a, c]], ["back", [a, b, c]]] as const) {
      fireEvent.click(moreTool(`canvas-tool-arrange-${tool}`)); expect(cards(doc)).toEqual(order);
    }

    pickNode(`maker-frame-${f3}`); fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    for (const [id, order] of [["maker-frame-arrange-back", [f3, f1, f2]], ["maker-frame-arrange-forward", [f1, f3, f2]], ["maker-frame-arrange-front", [f1, f2, f3]]] as const) {
      fireEvent.click(screen.getByTestId(id)); expect(frames(doc)).toEqual(order);
    }
    fireEvent.click(moreTool("canvas-tool-arrange-backward")); expect(frames(doc)).toEqual([f1, f3, f2]);
    const domOrder = [...screen.getByTestId("canvas-world").querySelectorAll("[data-testid^=maker-frame-], [data-testid^=canvas-node-]")].map((e) => e.getAttribute("data-testid"));
    expect(domOrder.indexOf(`canvas-node-${a}`)).toBeGreaterThan(domOrder.indexOf(`maker-frame-${f2}`));

    pickNode(`maker-node-${s1}`); host.focus();
    pressKey(host, "]", { metaKey: true }); expect(frameChildren(doc, f1).map((n) => n.id)).toEqual([s2, s1]);
    pressKey(host, "L", { metaKey: true, shiftKey: true }); expect(frameChildren(doc, f1).find((n) => n.id === s1)!.locked).toBe(true);
    undoKey(host); expect(frameChildren(doc, f1).find((n) => n.id === s1)!.locked).toBe(false);
    undoKey(host); expect(frameChildren(doc, f1).map((n) => n.id)).toEqual([s1, s2]);

    host.focus(); pressKey(host, "Escape");
    for (const [k, extra] of [["[", { metaKey: true }], ["]", { ctrlKey: true }], ["]", {}], ["L", { metaKey: true, shiftKey: true }]] as const) {
      expect([pressKey(host, k, extra), pressKey(document.body, k, extra)]).toEqual([true, true]);
    }
    pickNode(`canvas-node-${a}`); (document.activeElement as HTMLElement | null)?.blur();
    expect(pressKey(document.body, "]")).toBe(true);
    const handle = screen.getByTestId(`canvas-node-resize-${a}-w`); handle.focus();
    expect(pressKey(handle, "]")).toBe(false); expect(cards(doc)).toEqual([b, a, c]);
    expect(pressKey(handle, "[", { metaKey: true })).toBe(false); expect(cards(doc)).toEqual([a, b, c]);
    pressKey(handle, "L", { metaKey: true, shiftKey: true });
    expect([document.activeElement, pressKey(host, "]")]).toEqual([host, false]);
    expect(screen.getByTestId("canvas-error").textContent).toContain("A is locked");
    expect(pressKey(host, "L", { metaKey: true, shiftKey: true })).toBe(false);

    host.focus();
    pressKey(host, "]", { isComposing: true }); pressKey(host, "]", { keyCode: 229 }); pressKey(host, "]", { altKey: true });
    expect(cards(doc)).toEqual([a, b, c]);
    const input = document.createElement("input"); host.append(input); input.focus();
    expect(pressKey(input, "]")).toBe(true); input.remove();
  });

  it("blocks Display on locked cards, guards locked kit parts/selections on Delete, and guards lock/arrange during gestures & inspector rows", () => {
    const doc = createCanvasDoc(), a = card(doc, 0, "A"), b = card(doc, 600, "B");
    const kit = ops.placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: 1500, y: 0, cache: { title: "Kit", width: 400, height: 500 }, parts: ["palette"] }, LOCAL);
    const [part] = ops.explode(doc, kit, LOCAL), f = frame(doc, 0, "F");
    const t1 = addText(doc, { frameId: f, text: "T1", width: 300, height: 100 }, LOCAL);
    const t2 = addText(doc, { frameId: f, text: "T2", width: 300, height: 100, x: 400 }, LOCAL);
    const host = mountArrange(doc);

    pickNode(`canvas-node-${a}`); fireEvent.click(moreTool("canvas-tool-lock"));
    expect([(moreTool("canvas-tool-display") as HTMLButtonElement).disabled, (screen.getByTestId("canvas-tool-delete") as HTMLButtonElement).disabled]).toEqual([true, true]);
    expect(() => ops.setDisplay(doc, a, "sheet", LOCAL)).toThrow(/locked/);
    pickNode(`canvas-node-${b}`, 7, { shiftKey: true }); host.focus(); pressKey(host, "Backspace");
    expect([cards(doc).includes(a), cards(doc).includes(b), screen.getByTestId(`canvas-node-${a}`).getAttribute("data-selected")]).toEqual([true, false, "true"]);
    fireEvent.click(moreTool("canvas-tool-lock")); fireEvent.click(moreTool("canvas-tool-display"));
    expect(cardOf(doc, a).display).toBe("sheet");

    pickNode(`canvas-node-${part}`); fireEvent.click(moreTool("canvas-tool-lock"));
    pickNode(`canvas-node-${kit}`); host.focus(); pressKey(host, "Delete");
    expect(screen.getByTestId("canvas-error").textContent).toContain("the Palette part of Kit is locked; unlock it first");
    expect(cards(doc)).toEqual(expect.arrayContaining([kit, part]));

    pickNode(`canvas-node-${a}`);
    const w0 = cardOf(doc, a).width;
    dragNode(`canvas-node-resize-${a}`, [100, 100], [160, 140], { pointerId: 4, release: false });
    host.focus(); pressKey(host, "L", { metaKey: true, shiftKey: true }); pressKey(host, "]");
    expect(cardOf(doc, a).locked).toBe(false);
    pressKey(host, "Escape"); expect(cardOf(doc, a).width).toBe(w0);

    pickNode(`maker-node-${t1}`); fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    const before = frameChildren(doc, f).map((k) => k.id);
    dragNode(`maker-node-${t1}`, [100, 100], [160, 140], { pointerId: 5, release: false });
    fireEvent.click(screen.getByTestId("maker-arrange-front")); fireEvent.click(screen.getByTestId(`maker-layer-lock-${t1}`));
    expect([frameChildren(doc, f).map((k) => k.id), frameChildren(doc, f).find((k) => k.id === t1)!.locked]).toEqual([before, false]);
    host.focus(); pressKey(host, "Escape");
    fireEvent.click(screen.getByTestId(`maker-layer-lock-${t2}`));
    expect([frameChildren(doc, f).find((k) => k.id === t2)!.locked, frameChildren(doc, f).find((k) => k.id === t1)!.locked]).toEqual([true, false]);
    fireEvent.click(screen.getByTestId("maker-arrange-forward")); expect(frameChildren(doc, f).map((k) => k.id)).toEqual([t2, t1]);
    undoKey(host); expect(frameChildren(doc, f).map((k) => k.id)).toEqual([t1, t2]);

    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    let l = "";
    act(() => { l = addLayer(doc, { frameId: f, itemId: "photo", itemKind: "image", media: { root: "library", path: "media/stub.jpg" }, mediaKind: "image", x: 100, y: 100, width: 200, height: 200 }, LOCAL); });
    pickNode(`maker-node-${l}`);
    dragNode(`maker-node-${l}`, [200, 250], [1000, 400], { pointerId: 6 });
    fireEvent.click(screen.getByTestId(`maker-layer-lock-${l}`));
    expect(frameChildren(doc, f).find((k) => k.id === l)?.locked ?? false).toBe(false);
  });
});

describe("resize maths and CanvasHost resize", () => {
  const B = { x: 0, y: 0, w: 200, h: 100 };

  it("computes corner/edge/Shift/min-edge resizeBox, resizeGroup floor, and groupLocksRatio", () => {
    for (const [h, dx, dy, opts, out] of [
      ["se", 50, 30, undefined, { x: 0, y: 0, w: 250, h: 130 }], ["nw", 50, 30, undefined, { x: 50, y: 30, w: 150, h: 70 }],
      ["ne", 20, -10, undefined, { x: 0, y: -10, w: 220, h: 110 }], ["sw", -20, 10, undefined, { x: -20, y: 0, w: 220, h: 110 }],
      ["e", 40, 999, undefined, { x: 0, y: 0, w: 240, h: 100 }], ["w", 40, 999, undefined, { x: 40, y: 0, w: 160, h: 100 }],
      ["n", 999, -20, undefined, { x: 0, y: -20, w: 200, h: 120 }], ["s", 999, 20, undefined, { x: 0, y: 0, w: 200, h: 120 }],
      ["se", -500, -500, undefined, { x: 0, y: 0, w: MIN_EDGE, h: MIN_EDGE }], ["nw", 500, 500, undefined, { x: 200 - MIN_EDGE, y: 100 - MIN_EDGE, w: MIN_EDGE, h: MIN_EDGE }],
      ["se", 100, 10, { lock: true }, { x: 0, y: 0, w: 300, h: 150 }], ["nw", -100, 0, { lock: true }, { x: -100, y: -50, w: 300, h: 150 }],
      ["e", 200, 0, { lock: true }, { x: 0, y: -50, w: 400, h: 200 }],
    ] as const) expect(resizeBox(B, h, dx, dy, opts)).toEqual(out);
    const tiny = resizeBox(B, "se", -1000, 0, { lock: true });
    expect(tiny.h).toBe(MIN_EDGE); expect(tiny.w / tiny.h).toBeCloseTo(2);

    const thin = { x: 0, y: 0, w: 20, h: 100 }, wide = { x: 100, y: 0, w: 200, h: 100 };
    for (const h of ["se", "nw", "e", "w"] as const) {
      const out = resizeGroup([thin, wide], h, h.includes("w") ? 5000 : -5000, h.includes("n") ? 5000 : -5000);
      expect(out[0]!.w).toBeCloseTo(MIN_EDGE); expect(out[1]!.w / wide.w).toBeCloseTo(out[0]!.w / thin.w);
    }
    const from = boundsOf([thin, wide])!;
    expect(resizeGroup([thin, wide], "se", 300, 100)).toEqual([scaleInto(from, resizeBox(from, "se", 300, 100), thin), scaleInto(from, resizeBox(from, "se", 300, 100), wide)]);
    expect([groupLocksRatio("se", true, false), groupLocksRatio("se", true, true), groupLocksRatio("e", true, false), groupLocksRatio("nw", false, false), groupLocksRatio("nw", false, true)]).toEqual([true, false, false, false, true]);
    expect([isMediaNode({ type: "item", itemKind: "design-kit", part: "assets[2]" }), isMediaNode({ type: "item", itemKind: "design-kit", part: "palette" }), isMediaNode({ type: "frame" })]).toEqual([true, false, false]);
  });

  it("resizes single nodes (handles, keyboard, Alt pointerup, pointer ownership/lost capture) and groups (media ratio lock & shrink floor)", () => {
    const doc = createCanvasDoc(), id = card(doc, 0, "Main", 200, 100), other = card(doc, 300, "Other", 100, 100);
    const { host } = renderHost(doc);
    pickNode(`canvas-node-${id}`);
    expect(screen.getByTestId(`canvas-node-resize-${id}`).dataset.handle).toBe("se");
    for (const h of HANDLES.filter((x) => x !== "se")) expect(screen.getByTestId(`canvas-node-resize-${id}-${h}`)).toBeTruthy();

    const se = screen.getByTestId(`canvas-node-resize-${id}`);
    se.focus(); pressKey(se, "ArrowRight"); pressKey(se, "ArrowDown", { shiftKey: true });
    expect(boxOf(doc, id)).toEqual([-100, -50, 210, 150]);
    undoKey(host); undoKey(host); expect(boxOf(doc, id)).toEqual([-100, -50, 200, 100]);

    dragNode(`canvas-node-resize-${id}`, [600, 450], [710, 450], { pointerId: 2, altKey: true, steps: [[630, 450]] });
    expect(boxOf(doc, id)[2]).toBe(310); undoKey(host);

    dragNode(`canvas-node-resize-${id}-nw`, [400, 350], [380, 340], { pointerId: 7 }); expect(boxOf(doc, id)).toEqual([-120, -60, 220, 110]);
    dragNode(`canvas-node-resize-${id}-e`, [600, 400], [640, 450], { pointerId: 7 }); expect(boxOf(doc, id)).toEqual([-120, -60, 260, 110]);
    dragNode(`canvas-node-resize-${id}`, [640, 450], [900, 460], { pointerId: 7, shiftKey: true }); expect(boxOf(doc, id)[2]).toBe(520);
    undoKey(host); undoKey(host); undoKey(host); expect(boxOf(doc, id)).toEqual([-100, -50, 200, 100]);

    fireEvent.pointerDown(se, { button: 0, clientX: 600, clientY: 450, pointerId: 7 });
    fireEvent.pointerMove(host, { clientX: 900, clientY: 900, pointerId: 8 });
    dragNode(`canvas-node-${other}`, [800, 400], [850, 400], { pointerId: 8 });
    expect(boxOf(doc, other)).toEqual([250, -50, 100, 100]);
    fireEvent.lostPointerCapture(screen.getByTestId(`canvas-node-${id}`), { pointerId: 7 });
    fireEvent.pointerMove(host, { clientX: 640, clientY: 450, pointerId: 7 });
    expect(boxOf(doc, id)).toEqual([-100, -50, 240, 100]);
    fireEvent.lostPointerCapture(host, { pointerId: 7 });
    fireEvent.pointerMove(host, { clientX: 700, clientY: 450, pointerId: 7 });
    expect(boxOf(doc, id)).toEqual([-100, -50, 240, 100]);
    undoKey(host); expect(boxOf(doc, id)).toEqual([-100, -50, 200, 100]);
    cleanup();

    const d2 = createCanvasDoc();
    const a = ops.placeItem(d2, { itemId: "a", itemKind: "image", x: 50, y: 50, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
    const b = ops.placeItem(d2, { itemId: "b", itemKind: "image", x: 250, y: 125, width: 100, height: 50, cache: { title: "B" } }, LOCAL);
    const k = ops.placeItem(d2, { itemId: "kit", itemKind: "design-kit", x: 50, y: 400, width: 100, height: 100, cache: { title: "Kit" } }, LOCAL);
    const h2 = renderHost(d2).host;
    const select = (ids: string[]) => ids.forEach((x, i) => pickNode(`canvas-node-${x}`, 10 + i, { shiftKey: i > 0 }));
    select([a, b]);
    expect([screen.getByTestId("canvas-group-bounds").style.width, screen.queryByTestId(`canvas-node-resize-${a}`)]).toEqual(["300px", null]);
    dragNode("canvas-group-resize", [800, 550], [1100, 550], { pointerId: 3 }); expect(boxOf(d2, a)).toEqual([0, 0, 200, 200]); undoKey(h2);
    dragNode("canvas-group-resize", [800, 550], [1100, 550], { pointerId: 3, shiftKey: true }); expect(boxOf(d2, a)).toEqual([0, 0, 200, 100]); undoKey(h2);
    dragNode("canvas-group-resize", [800, 550], [-4000, -4000], { pointerId: 4 });
    expect(boxOf(d2, b)[3]).toBeCloseTo(MIN_EDGE); expect(boxOf(d2, a)[3] / boxOf(d2, b)[3]).toBeCloseTo(2); undoKey(h2);

    select([a, k]);
    const g = screen.getByTestId("canvas-group-bounds").style;
    const cx = 500 + Number.parseFloat(g.left) + Number.parseFloat(g.width), cy = 400 + Number.parseFloat(g.top) + Number.parseFloat(g.height);
    dragNode("canvas-group-resize", [cx, cy], [cx + 100, cy], { pointerId: 5 });
    expect(boxOf(d2, a)[2]).toBeCloseTo(200); expect(boxOf(d2, a)[3]).toBeCloseTo(100);
  });
});
