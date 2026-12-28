import { addLayer, addShape, addSwatch, addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops, remove, setLocked, updateProblem } from "@stash/doc";
import type { TextNode } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { summaryFromItem } from "@/canvas/summary";
import { NewFrameMenu } from "@/maker-canvas/NewFrameMenu";
import { dragNode, nodeJson, pickNode, pressKey, redoKey, renderHost, stubFetch, touchPtr, undoKey } from "./helpers";

const SIZE = { width: 1200, height: 800 };
const mountMaker = (doc = createCanvasDoc(), extra: Parameters<typeof renderHost>[1] = {}) =>
  renderHost(doc, { viewportSize: SIZE, initialViewport: { x: 600, y: 400, zoom: 1 }, ...extra });

function seeded() {
  const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Moodboard" }, LOCAL);
  const text = addText(doc, { frameId: frame, text: "Hello", x: 100, y: 100, width: 600, height: 120, style: { fontSize: 96 } }, LOCAL);
  const shape = addShape(doc, { frameId: frame, shape: "rect", x: 900, y: 600, width: 300, height: 300, name: "Block" }, LOCAL);
  const swatch = addSwatch(doc, { frameId: frame, hex: "#ff3366", label: "#ff3366", x: 100, y: 1300, width: 120, height: 120 }, LOCAL);
  const layer = addLayer(doc, { frameId: frame, itemId: "fx-image", itemKind: "image", media: { root: "store", path: "uploads/a.jpg" }, mediaKind: "image", x: 1400, y: 200, width: 800, height: 600, name: "Photo" }, LOCAL);
  return { doc, frame, text, shape, swatch, layer };
}

const host = () => screen.getByTestId("canvas-host");
const world = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());
const serve = (...items: { id: string }[]) => stubFetch(Object.fromEntries(items.map((i) => [i.id, i as never])));
const hostKey = (k: string, extra: Partial<KeyboardEventInit> = {}) => { host().focus(); pressKey(host(), k, extra); };

beforeEach(() => { stubFetch(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.stash; });

describe("frames, inspector, menus, and board panel", () => {
  it("draws frames/layers with accessible names, supports inspector controls, undo boundaries, panel slot order, and api.nodes", () => {
    const { doc, frame, text, shape, swatch, layer } = seeded();
    mountMaker(doc);
    expect([
      screen.getByTestId(`maker-frame-${frame}`).getAttribute("aria-label"),
      screen.getByTestId(`maker-node-${text}`).getAttribute("aria-label"),
      screen.getByTestId(`maker-node-${shape}`).dataset.nodeType,
      screen.getByTestId(`maker-node-${swatch}`).dataset.nodeType,
    ]).toEqual(["Frame Moodboard, 2400 by 1600", "Text: Hello", "shape", "swatch"]);
    expect(screen.getByTestId(`maker-node-${layer}`).querySelector("img")?.getAttribute("src")).toContain("uploads/a.jpg");
    expect(screen.getByTestId("canvas-status").textContent).toContain("0 items · 1 frame");

    const api = window.stash!.canvas!;
    expect(api.nodes()).toEqual([]);
    expect(api.nodes({ frames: true })).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "frame", id: frame, parentId: null }),
      expect.objectContaining({ kind: "layer", id: layer, parentId: frame, itemId: "fx-image" }),
    ]));

    for (const [id, ctrl] of [[text, "maker-text-size"], [layer, "maker-layer-fit-cover"], [swatch, "maker-swatch-hex"], [shape, "maker-shape-stroke"]] as const) {
      pickNode(`maker-node-${id}`);
      expect([!!screen.getByTestId(ctrl), screen.queryByTestId("maker-node-w")]).toEqual([true, null]);
    }
    const inspector = screen.getByTestId("maker-inspector");
    for (const el of inspector.querySelectorAll("input, select, button")) {
      const named = el.getAttribute("aria-label") || (el.id && inspector.querySelector(`label[for="${el.id}"]`)) || el.getAttribute("aria-labelledby") || el.textContent?.trim();
      expect(named, el.outerHTML.slice(0, 80)).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    for (const id of ["maker-node-x", "maker-node-y", "maker-node-w", "maker-node-h", "maker-node-opacity", "maker-shape-fill", "maker-node-delete", "maker-node-duplicate"]) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    fireEvent.click(screen.getByTestId(`maker-layer-row-${text}`), { shiftKey: true });
    expect(screen.getByTestId("maker-inspector-title").textContent).toBe("2 layers selected");

    pickNode(`maker-node-${text}`);
    const size = within(inspector).getByTestId("maker-text-size") as HTMLInputElement;
    fireEvent.change(size, { target: { value: "48" } }); pressKey(size, "Enter");
    expect(nodeJson(doc, text)?.fontSize).toBe(48);
    undoKey(); expect(nodeJson(doc, text)?.fontSize).toBe(96);

    pickNode(`maker-frame-${frame}`);
    expect(screen.getByTestId("maker-layers").querySelectorAll("li")).toHaveLength(4);
    const visBtn = screen.getByTestId(`maker-layer-visible-${shape}`), vis = () => frameChildren(doc, frame).find((k) => k.id === shape)!.visible;
    fireEvent.click(visBtn); expect(vis()).toBe(false);
    pressKey(visBtn, "z", { metaKey: true }); expect(vis()).not.toBe(false);
    pressKey(document.body, "z", { metaKey: true, shiftKey: true }); expect(vis()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Rename frame Moodboard" }));
    pressKey(within(screen.getByTestId("maker-inspector")).getByLabelText("Frame name"), "z", { metaKey: true });
    expect(vis()).toBe(false);

    fireEvent.click(visBtn);
    expect(screen.getByTestId("maker-inspector").contains(screen.getByTestId("maker-board-panel"))).toBe(true);
    fireEvent.pointerDown(screen.getByTestId("maker-board-layout-grid"), { button: 0, pointerId: 2 });
    fireEvent.click(screen.getByTestId("maker-board-layout-grid"));
    expect(screen.getByTestId("maker-board-note").textContent).toMatch(/Grid: 4 layers placed/);
    fireEvent.click(screen.getByTestId("maker-board-apply-swatches"));
    expect(screen.getByTestId("maker-board-note").textContent).toMatch(/Applied the frame's swatches/);

    const slotBefore = (type: "motion" | "board", presetId: string) => {
      cleanup();
      const d = createCanvasDoc(), f = createFrame(d, { makeType: type, presetId, x: 0, y: 0, name: "F" }, LOCAL);
      const t = addText(d, { frameId: f, text: "Hi", x: 10, y: 10, width: 200, height: 60 }, LOCAL);
      mountMaker(d); pickNode(`maker-node-${t}`);
      return !!(screen.getByTestId("maker-panel-slot").compareDocumentPosition(screen.getByTestId("maker-inspector-type")) & Node.DOCUMENT_POSITION_FOLLOWING);
    };
    expect([slotBefore("motion", "motion-wide"), slotBefore("board", "board-free")]).toEqual([true, false]);
  });

  it("handles NewFrameMenu placement/overlap/Tab, phone inspector chip, text create/commit/Escape, and selected frame drag via layer", () => {
    const { unmount } = render(<NewFrameMenu onCreate={() => {}} side={64} />), tool = screen.getByTestId("canvas-tool-new-frame");
    tool.getBoundingClientRect = () => new DOMRect(14, 100, 36, 36);
    fireEvent.click(tool);
    const menu = screen.getByTestId("maker-new-frame-menu");
    expect([menu.style.left, menu.style.top, menu.style.bottom, menu.style.maxHeight]).toEqual(["72px", "100px", "auto", "min(70dvh, 560px)"]);
    act(() => void window.dispatchEvent(new Event("resize")));
    expect([screen.queryByTestId("maker-new-frame-menu"), document.activeElement]).toEqual([null, tool]);
    unmount();

    render(<><NewFrameMenu onCreate={() => {}} side={64} choices={[]} /><div data-agent-dock-root=""><aside><div data-testid="agent-pill" /></aside></div></>);
    screen.getByTestId("agent-pill").getBoundingClientRect = () => new DOMRect(100, 340, 440, 52);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    const clipped = screen.getByTestId("maker-new-frame-menu");
    expect(clipped.style.maxHeight).toBe(`min(70dvh, ${340 - parseFloat(clipped.style.top) - 8}px)`);
    expect(pressKey(clipped, "Tab")).toBe(true);
    expect(screen.queryByTestId("maker-new-frame-menu")).toBeNull();
    cleanup();

    const { doc } = mountMaker(createCanvasDoc(), { viewportSize: { width: 390, height: 844 }, initialViewport: { x: 195, y: 422, zoom: 1 } });
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame")); fireEvent.click(screen.getByTestId("maker-new-frame-site-phone"));
    const frame = Object.values(doc.getMap("artboards").toJSON() as Record<string, { type: string; width: number; height: number; id: string }>).find((n) => n.type === "frame")!;
    expect([frame.width, frame.height, screen.queryByTestId("maker-inspector")]).toEqual([390, 844, null]);
    fireEvent.click(screen.getByTestId("maker-inspector-open")); expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    fireEvent.click(screen.getByTestId("maker-inspector-close"));
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame")); fireEvent.click(screen.getByTestId("canvas-tool-add-text"));
    const kid = frameChildren(doc, frame.id)[0] as TextNode, editor = () => screen.getByTestId(`maker-text-editor-${kid.id}`) as HTMLTextAreaElement;
    fireEvent.change(editor(), { target: { value: "Summer drop" } }); pressKey(editor(), "Enter", { metaKey: true });
    expect((frameChildren(doc, frame.id)[0] as TextNode).text).toBe("Summer drop");
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${kid.id}`));
    fireEvent.change(editor(), { target: { value: "Nope" } }); pressKey(editor(), "Escape");
    expect((frameChildren(doc, frame.id)[0] as TextNode).text).toBe("Summer drop");
    cleanup();

    for (const makeType of ["motion", "ad"] as const) {
      const d = createCanvasDoc(), f = createFrame(d, { makeType, x: 0, y: 0, width: 300, height: 200 }, LOCAL);
      const l = addShape(d, { frameId: f, shape: "rect", width: 300, height: 200 }, LOCAL);
      mountMaker(d);
      pickNode(`maker-frame-label-${f}`); dragNode(`maker-node-${l}`, [600, 400], [660, 400], { pointerId: 1 });
      expect([getFrame(d, f)?.left, frameChildren(d, f)[0]?.left]).toEqual([60, 60]);
      pickNode(`maker-node-${l}`); dragNode(`maker-node-${l}`, [600, 400], [630, 400], { pointerId: 1 });
      expect([getFrame(d, f)?.left, frameChildren(d, f)[0]?.left]).toEqual([60, 90]);
      cleanup();
    }
  });

  it("snaps dragged layers inside frame, snaps to canvas outside frame, and supports tray drops into frame", async () => {
    const { doc, frame, shape } = seeded();
    mountMaker(doc, { initialViewport: { x: 600, y: 400, zoom: 0.25 } });
    const f = getFrame(doc, frame)!, shapeX = () => { const n = frameChildren(doc, frame).find((k) => k.id === shape)!; return n.left - n.width / 2 - (f.left - f.width / 2); };

    dragNode(`maker-node-${shape}`, [800, 300], [577, 300], { pointerId: 1, release: false });
    expect(screen.getAllByTestId("maker-guide").length).toBeGreaterThan(0);
    fireEvent.pointerUp(host(), { clientX: 577, clientY: 300, pointerId: 1 });
    expect(shapeX()).toBe(10);

    dragNode(`maker-node-${shape}`, [577, 300], [1173, 300], { pointerId: 1, release: false });
    expect([screen.queryAllByTestId("maker-guide").length, screen.getAllByTestId("canvas-guide").length > 0, shapeX()]).toEqual([0, true, 2400]);
    fireEvent.pointerMove(host(), { clientX: 1173, clientY: 301, pointerId: 1, altKey: true });
    expect(shapeX()).toBe(2394);
    fireEvent.pointerUp(host(), { pointerId: 1 });
    cleanup();

    const image = summaryFromItem(FIXTURES.image);
    stubFetch({ [image.id]: FIXTURES.image }, (u) => (u.startsWith("/api/items?") ? Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } }) : null));
    const d2 = createCanvasDoc(), ad = createFrame(d2, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    mountMaker(d2, { trayOpen: true, initialViewport: { x: 600, y: 400, zoom: 0.5 } });
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 620, clientY: 420, pointerId: 7 });
    expect(screen.getByTestId(`maker-frame-${ad}`).textContent).toContain("Drop as layer");
    await act(async () => fireEvent.pointerUp(window, { clientX: 620, clientY: 420, pointerId: 7 }));
    await waitFor(() => expect(frameChildren(d2, ad)).toHaveLength(1));
    expect(ops.listItemNodes(d2)).toHaveLength(0);
  });
});

describe("inspector controls on the shared UI", () => {
  it("names units, marks one radio per segment, hints icon choices, and shows layer state on its toggles", async () => {
    const { doc, frame, text, layer } = seeded();
    mountMaker(doc);
    pickNode(`maker-node-${text}`);
    const inspector = within(screen.getByTestId("maker-inspector"));
    expect(inspector.getByLabelText("Stroke px")).toBe(screen.getByTestId("maker-text-stroke-width"));
    const align = within(inspector.getByRole("radiogroup", { name: "Align" }));
    expect(align.getAllByRole("radio").map((r) => [r.getAttribute("aria-label"), r.getAttribute("aria-checked"), r.hasAttribute("aria-pressed"), r.hasAttribute("title")])).toEqual([
      ["Align left", "true", false, false], ["Align centre", "false", false, false], ["Align right", "false", false, false],
    ]);
    fireEvent.click(align.getByRole("radio", { name: "Align centre" }));
    expect((nodeJson(doc, text) as { align?: string }).align).toBe("center");
    fireEvent.pointerMove(align.getByRole("radio", { name: "Align right" }), { pointerType: "mouse" });
    expect((await screen.findByRole("tooltip")).textContent).toContain("Align right");

    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    expect(inspector.getByLabelText("Opacity %")).toBe(screen.getByTestId("maker-node-opacity"));
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));

    const lock = screen.getByTestId(`maker-layer-lock-${layer}`);
    expect([lock.getAttribute("aria-label"), lock.getAttribute("aria-pressed")]).toEqual(["Lock Photo", "false"]);
    fireEvent.click(lock);
    expect([lock.getAttribute("aria-label"), lock.getAttribute("aria-pressed"), frameChildren(doc, frame).find((k) => k.id === layer)!.locked]).toEqual(["Unlock Photo", "true", true]);
    fireEvent.click(screen.getByTestId(`maker-layer-row-${layer}`), { shiftKey: true });
    expect(screen.getByTestId("maker-inspector-multi").textContent).toBe("Pick one layer to edit its style.");
  });
});

describe("moving layers in/out of frames, cancellation, concurrent peer moves, and server reads", () => {
  const VP = { initialViewport: { x: 600, y: 400, zoom: 0.25 } };
  const press = (id: string, x: number, y = 400, extra: Record<string, unknown> = {}) =>
    fireEvent.pointerDown(screen.getByTestId(id), { button: 0, clientX: x, clientY: y, pointerId: 1, ...extra });
  const moveTo = (x: number, y = 400) => fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1, altKey: true });
  const release = (x: number, y = 400, extra: Record<string, unknown> = {}) => fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1, altKey: true, ...extra });
  const place = (doc: Y.Doc, itemId: string, itemKind: string, x: number) =>
    ops.placeItem(doc, { itemId, itemKind: itemKind as never, x, y: 0, width: 250, height: 100, cache: { title: itemId } }, LOCAL);

  it("handles locked layer press, release delta, outside release, cancel/lost-capture/pinch revert, and redo preservation", () => {
    const { doc, frame, shape } = seeded();
    setLocked(doc, [shape], true, LOCAL); mountMaker(doc);
    pickNode(`maker-frame-${frame}`); pickNode(`maker-node-${shape}`, 1, { shiftKey: true });
    const before = world(doc);
    press(`maker-node-${shape}`, 100, 100); hostKey("ArrowRight");
    expect(world(doc)).toBe(before);
    release(100, 100);
    expect(screen.getByTestId(`maker-frame-${frame}`).hasAttribute("data-selected")).toBe(false);
    dragNode(`maker-node-${shape}`, [100, 100], [300, 250], { pointerId: 1, altKey: true });
    expect(screen.getByTestId("canvas-error").textContent).toContain("is locked; unlock it to move it");
    cleanup();

    const d2 = createCanvasDoc(), c = place(d2, "x", "image", 0);
    mountMaker(d2);
    press(`canvas-node-${c}`, 600); moveTo(700); release(701);
    expect(nodeJson(d2, c)?.left).toBe(101);
    undoKey(); expect(nodeJson(d2, c)?.left).toBe(0);

    press(`canvas-node-${c}`, 600); moveTo(810, 500); moveTo(1250, 410); release(1300, 400);
    expect(nodeJson(d2, c)).toMatchObject({ left: 210, top: 100 });
    undoKey();

    hostKey("ArrowRight"); undoKey();
    for (const end of [() => fireEvent.pointerCancel(host(), { pointerId: 1 }), () => fireEvent.lostPointerCapture(host(), { pointerId: 1 })]) {
      press(`canvas-node-${c}`, 600); moveTo(700); end();
      expect(nodeJson(d2, c)?.left).toBe(0);
    }
    redoKey(); expect(nodeJson(d2, c)?.left).toBe(10); undoKey();

    touchPtr("pointerDown", screen.getByTestId(`canvas-node-${c}`), 1, 600, 400);
    touchPtr("pointerMove", host(), 1, 650, 400);
    touchPtr("pointerDown", screen.getByTestId("canvas-world"), 2, 900, 400);
    expect(nodeJson(d2, c)?.left).toBe(0);
  });

  it("handles unclipped drag preview, text/palette/404/500 refusals, deleted-frame undo, and server-retry undo", async () => {
    const { doc, frame, layer, text } = seeded();
    serve(FIXTURES.image);
    const { client } = mountMaker(doc, VP), own = () => screen.getByTestId(`maker-node-${layer}`);

    press(`maker-node-${layer}`, 750, 325); moveTo(1000, 325);
    expect([!!screen.getByTestId(`maker-drag-preview-${layer}`).querySelector("img"), own().querySelector("img"), own().style.visibility]).toEqual([true, null, "hidden"]);
    moveTo(760, 325);
    expect([screen.queryByTestId(`maker-drag-preview-${layer}`), !!own().querySelector("img")]).toEqual([null, true]);
    moveTo(1000, 325); release(1000, 325);
    await waitFor(() => expect(nodeJson(doc, layer)).toMatchObject({ type: "item", itemId: "fx-image", parentId: null, left: 1600, top: -300 }));

    const tBefore = nodeJson(doc, text);
    dragNode(`maker-node-${text}`, [400, 230], [1000, 230], { pointerId: 1, altKey: true });
    expect(nodeJson(doc, text)).toEqual(tBefore);
    expect(screen.getByTestId("canvas-error").textContent).toContain("a text layer has no library item, so it stays in a frame");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    const wBefore = world(doc);
    undoKey();
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("Undo: the library could not be read"));
    expect(world(doc)).toBe(wBefore);
    serve({ ...FIXTURES.image, payload: { ...FIXTURES.image.payload, media: { root: "store", path: "uploads/a.jpg" } } } as typeof FIXTURES.image);
    undoKey();
    await waitFor(() => expect(nodeJson(doc, layer)?.type).toBe("layer"));

    serve(); client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    dragNode(`maker-node-${layer}`, [750, 325], [1000, 325], { pointerId: 1, altKey: true });
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("its library item is gone"));
    expect(nodeJson(doc, layer)?.type).toBe("layer");

    serve(FIXTURES.image);
    dragNode(`maker-node-${layer}`, [750, 325], [1000, 325], { pointerId: 1, altKey: true });
    await waitFor(() => expect(nodeJson(doc, layer)?.type).toBe("item"));
    act(() => remove(doc, [frame], "server"));
    for (let i = 0; i < 2; i++) {
      undoKey();
      await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("its frame was deleted, so it stays a card"));
      expect(nodeJson(doc, layer)).toMatchObject({ type: "item", parentId: null });
    }
    cleanup();

    const d2 = createCanvasDoc();
    createFrame(d2, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const p = place(d2, "fx-palette", "palette", 1400), img = place(d2, "fx-image", "image", 2000);
    serve();
    const { client: c2 } = mountMaker(d2, VP);
    c2.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    press(`canvas-node-${p}`, 950); moveTo(800); expect(screen.queryByText("Drop as layer")).toBeNull(); release(800);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/palette card stays a card/);
    fireEvent.pointerDown(host(), { button: 0, clientX: 1150, clientY: 50, pointerId: 2 });
    fireEvent.pointerUp(host(), { clientX: 1150, clientY: 50, pointerId: 2 });
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    press(`canvas-node-${img}`, 1100); moveTo(800); expect(screen.getByText("Drop as layer")).toBeTruthy(); release(800);
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("its library item is gone"));
  });

  it.each([
    [222, 111, "peer", "peer"], [222, 111, "us", "start"], [111, 222, "peer", "peer"], [111, 222, "us", "peer"],
  ])("concurrent peer move stays valid on cancel and refusal (us %i, peer %i, %s first -> %s)", (us, them, first, ends) => {
    const fork = (d: Y.Doc, id: number) => { const v = createCanvasDoc(); v.clientID = id; Y.applyUpdate(v, Y.encodeStateAsUpdate(d)); return v; };
    const delta = (d: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(d, Y.encodeStateVector(base));
    const gate = (s: Y.Doc, from: Y.Doc) => { const p = updateProblem(s, delta(from, s)); if (!p) Y.applyUpdate(s, delta(from, s)); return p; };
    const relay = (s: Y.Doc, a: Y.Doc, b: Y.Doc) => {
      if (first === "us") expect(gate(s, a)).toBeNull();
      expect(gate(s, b)).toBeNull();
      const out = delta(s, a);
      if (first !== "us") expect(gate(s, a)).toBeNull();
      return out;
    };

    for (const mode of ["cancel", "refuse"] as const) {
      const seed = createCanvasDoc();
      if (mode === "refuse") createFrame(seed, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
      const c = place(seed, mode === "refuse" ? "fx-palette" : "fx-image", mode === "refuse" ? "palette" : "image", 1400);
      const top0 = nodeJson(seed, c)?.top as number;
      const a = fork(seed, us), b = fork(seed, them), server = fork(seed, 333);
      mountMaker(a, VP);
      press(`canvas-node-${c}`, 950); moveTo(mode === "refuse" ? 800 : 1000);
      ops.moveNodes(b, [c], 70, 25, LOCAL);
      act(() => Y.applyUpdate(a, relay(server, a, b)));
      if (mode === "cancel") fireEvent.pointerCancel(host(), { pointerId: 1 }); else release(800);
      expect(updateProblem(server, delta(a, server))).toBeNull();
      const want = { left: ends === "peer" ? 1470 : 1400, top: top0 + 25 };
      expect(nodeJson(a, c)).toMatchObject(want);
      Y.applyUpdate(server, delta(a, server)); Y.applyUpdate(b, delta(server, b));
      expect(nodeJson(b, c)).toMatchObject(want);
      cleanup();
    }
  });
});
