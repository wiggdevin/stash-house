/** The canvas as a maker surface (Maker-A): frames and their layers drawn, edited, inspected and dropped into. */
import { addLayer, addShape, addSwatch, addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops, remove, setLocked, updateProblem } from "@stash/doc";
import * as Y from "yjs";
import { FIXTURES } from "@stash/schema/fixtures";
import type { TextNode } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { summaryFromItem } from "@/canvas/summary";
import { NewFrameMenu } from "@/maker-canvas/NewFrameMenu";

const RECT = (w: number, h: number) => () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0, toJSON: () => ({}) });

function renderHost(doc = createCanvasDoc(), extra: Partial<Parameters<typeof CanvasHost>[0]> = {}) {
  const size = extra.viewportSize ?? { width: 1200, height: 800 };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={size} initialViewport={{ x: size.width / 2, y: size.height / 2, zoom: 1 }} {...extra} />
    </QueryClientProvider>,
  );
  screen.getByTestId("canvas-host").getBoundingClientRect = RECT(size.width, size.height);
  return { ...utils, doc, client };
}

/** A 1080 square ad at the world origin holding one of each layer type. */
function seeded() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Moodboard" }, LOCAL);
  const text = addText(doc, { frameId: frame, text: "Hello", x: 100, y: 100, width: 600, height: 120, style: { fontSize: 96 } }, LOCAL);
  const shape = addShape(doc, { frameId: frame, shape: "rect", x: 900, y: 600, width: 300, height: 300, name: "Block" }, LOCAL);
  const swatch = addSwatch(doc, { frameId: frame, hex: "#ff3366", label: "#ff3366", x: 100, y: 1300, width: 120, height: 120 }, LOCAL);
  const layer = addLayer(
    doc,
    { frameId: frame, itemId: "fx-image", itemKind: "image", media: { root: "store", path: "uploads/a.jpg" }, mediaKind: "image", x: 1400, y: 200, width: 800, height: 600, name: "Photo" },
    LOCAL,
  );
  return { doc, frame, text, shape, swatch, layer };
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("frames on the canvas", () => {
  it("draws a frame with text, a shape, a swatch and a media layer, each named for assistive tech", () => {
    const { frame, text, shape, swatch, layer, doc } = seeded();
    renderHost(doc);
    const f = screen.getByTestId(`maker-frame-${frame}`);
    expect(f.getAttribute("aria-label")).toBe("Frame Moodboard, 2400 by 1600");
    expect(screen.getByTestId(`maker-node-${text}`).textContent).toBe("Hello");
    expect(screen.getByTestId(`maker-node-${text}`).getAttribute("aria-label")).toBe("Text: Hello");
    expect(screen.getByTestId(`maker-node-${shape}`).dataset.nodeType).toBe("shape");
    expect(screen.getByTestId(`maker-node-${swatch}`).dataset.nodeType).toBe("swatch");
    expect(screen.getByTestId(`maker-node-${layer}`).querySelector("img")?.getAttribute("src")).toContain("uploads/a.jpg");
    expect(screen.queryByTestId("canvas-empty")).toBeNull();
    expect(screen.getByTestId("canvas-status").textContent).toContain("0 items · 1 frame");
  });

  it("selects a layer, shows the inspector, edits its style, and Cmd+Z undoes it", () => {
    const { doc, text } = seeded();
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${text}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const inspector = screen.getByTestId("maker-inspector");
    expect(within(inspector).getByTestId("maker-inspector-type")).toBeTruthy();
    const size = within(inspector).getByTestId("maker-text-size") as HTMLInputElement;
    fireEvent.change(size, { target: { value: "48" } });
    fireEvent.keyDown(size, { key: "Enter" });
    expect((doc.getMap("artboards").get(text) as { get(k: string): unknown }).get("fontSize")).toBe(48);
    // The inspector is a hotkey boundary; undo from the canvas.
    screen.getByTestId("canvas-host").focus();
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "z", metaKey: true });
    expect((doc.getMap("artboards").get(text) as { get(k: string): unknown }).get("fontSize")).toBe(96);
    // Every inspector control has an accessible name.
    for (const el of inspector.querySelectorAll("input, select, button")) {
      const named =
        el.getAttribute("aria-label") || (el.id && inspector.querySelector(`label[for="${el.id}"]`)) || el.getAttribute("aria-labelledby") || el.textContent?.trim();
      expect(named, el.outerHTML.slice(0, 80)).toBeTruthy();
    }
  });

  it("Cmd+Z from a control inside the inspector undoes and redoes the canvas; a text field keeps its own undo (3x e)", () => {
    const { doc, frame, shape } = seeded();
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const visible = () => frameChildren(doc, frame).find((k) => k.id === shape)!.visible;
    const toggle = screen.getByTestId(`maker-layer-visible-${shape}`);
    fireEvent.click(toggle);
    expect(visible()).toBe(false);
    // Focus stays on the button inside the inspector (a hotkey boundary): the canvas still takes Cmd+Z.
    fireEvent.keyDown(toggle, { key: "z", metaKey: true });
    expect(visible()).not.toBe(false);
    fireEvent.keyDown(toggle, { key: "z", metaKey: true, shiftKey: true });
    expect(visible()).toBe(false);
    // A text field in the inspector keeps Cmd+Z for its own text: the canvas does not undo.
    fireEvent.click(screen.getByRole("button", { name: "Rename frame Moodboard" }));
    const name = within(screen.getByTestId("maker-inspector")).getByLabelText("Frame name") as HTMLInputElement;
    fireEvent.keyDown(name, { key: "z", metaKey: true });
    expect(visible()).toBe(false);
  });

  it("Cmd+Z with focus on <body> undoes and redoes the canvas (3x e: a panel button that disables itself drops focus)", () => {
    const { doc, frame, shape } = seeded();
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const visible = () => frameChildren(doc, frame).find((k) => k.id === shape)!.visible;
    fireEvent.click(screen.getByTestId(`maker-layer-visible-${shape}`));
    expect(visible()).toBe(false);
    fireEvent.keyDown(document.body, { key: "z", metaKey: true });
    expect(visible()).not.toBe(false);
    fireEvent.keyDown(document.body, { key: "z", metaKey: true, shiftKey: true });
    expect(visible()).toBe(false);
  });

  it("puts the make panel slot above the layer fields on a motion frame, below them elsewhere (3x m)", () => {
    const order = (makeType: "motion" | "board", presetId: string) => {
      const doc = createCanvasDoc();
      const frame = createFrame(doc, { makeType, presetId, x: 0, y: 0, name: "F" }, LOCAL);
      const text = addText(doc, { frameId: frame, text: "Hi", x: 10, y: 10, width: 200, height: 60 }, LOCAL);
      renderHost(doc);
      fireEvent.pointerDown(screen.getByTestId(`maker-node-${text}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
      const slot = screen.getByTestId("maker-panel-slot");
      const fields = screen.getByTestId("maker-inspector-type");
      const before = !!(slot.compareDocumentPosition(fields) & Node.DOCUMENT_POSITION_FOLLOWING);
      cleanup();
      return before;
    };
    expect(order("motion", "motion-wide")).toBe(true);
    expect(order("board", "board-free")).toBe(false);
  });

  it("keeps type, media, shape and swatch editing visible and groups geometry with layer actions", () => {
    const { doc, text, layer, shape, swatch } = seeded();
    renderHost(doc);
    const select = (id: string) => {
      fireEvent.pointerDown(screen.getByTestId(`maker-node-${id}`), { button: 0, pointerId: 1 });
      fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    };
    for (const [id, control] of [[text, "maker-text-size"], [layer, "maker-layer-fit-cover"], [swatch, "maker-swatch-hex"], [shape, "maker-shape-stroke"]] as const) {
      select(id);
      expect(screen.getByTestId(control)).toBeTruthy();
      expect(screen.queryByTestId("maker-node-w")).toBeNull();
      expect(screen.queryByTestId("maker-node-h")).toBeNull();
      expect(screen.queryByTestId("maker-shape-fill")).toBeNull();
    }
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    for (const id of ["maker-node-x", "maker-node-y", "maker-node-w", "maker-node-h", "maker-node-opacity", "maker-shape-fill", "maker-node-delete", "maker-node-duplicate"]) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    fireEvent.click(screen.getByTestId(`maker-layer-row-${text}`), { shiftKey: true });
    expect(screen.getByTestId("maker-inspector-title").textContent).toBe("2 layers selected");
    expect(screen.getByTestId("maker-layers").querySelectorAll('[aria-current="true"]')).toHaveLength(2);
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
    expect(screen.getByTestId("maker-frame-name")).toBeTruthy();
    expect(screen.getByTestId("maker-frame-preset")).toBeTruthy();
    expect(screen.queryByTestId("maker-frame-lock")).toBeNull();
    fireEvent.click(screen.getByTestId("maker-frame-settings-toggle"));
  });

  it("hides and locks a layer from the layers list", () => {
    const { doc, frame, shape } = seeded();
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    expect(screen.getByTestId("maker-layers").querySelectorAll("li")).toHaveLength(4);
    fireEvent.click(screen.getByTestId(`maker-layer-visible-${shape}`));
    expect(frameChildren(doc, frame).find((k) => k.id === shape)!.visible).toBe(false);
    fireEvent.click(screen.getByTestId(`maker-layer-lock-${shape}`));
    expect(frameChildren(doc, frame).find((k) => k.id === shape)!.locked).toBe(true);
    fireEvent.click(screen.getByTestId(`maker-layer-row-${shape}`));
    expect(screen.getByTestId("maker-inspector-title").textContent).toBe("Block");
  });

  it.each(["motion", "ad"] as const)("moves the selected %s frame by its layer, but still picks the layer on click", (makeType) => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType, x: 0, y: 0, width: 300, height: 200 }, LOCAL);
    const layer = addShape(doc, { frameId: frame, shape: "rect", width: 300, height: 200 }, LOCAL);
    renderHost(doc);
    const host = screen.getByTestId("canvas-host");
    const press = (target: string, dx = 0) => {
      fireEvent.pointerDown(screen.getByTestId(target), { button: 0, pointerId: 1, clientX: 600, clientY: 400 });
      if (dx) fireEvent.pointerMove(host, { pointerId: 1, clientX: 600 + dx, clientY: 400 });
      fireEvent.pointerUp(host, { pointerId: 1, clientX: 600 + dx, clientY: 400 });
    };
    press(`maker-frame-label-${frame}`);
    press(`maker-node-${layer}`, 60);
    expect(getFrame(doc, frame)?.left).toBe(60);
    expect(frameChildren(doc, frame)[0]?.left).toBe(60);
    expect(screen.getByTestId(`maker-frame-${frame}`).dataset.selected).toBe("true");
    press(`maker-node-${layer}`);
    expect(screen.getByTestId(`maker-resize-${layer}`)).toBeTruthy();
    press(`maker-node-${layer}`, 30);
    expect(getFrame(doc, frame)?.left).toBe(60);
    expect(frameChildren(doc, frame)[0]?.left).toBe(90);
  });

  it("dragging a locked layer selects it and moves neither the layer nor its frame (N4, UX baseline row 15)", () => {
    const { doc, frame, shape } = seeded();
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(screen.getByTestId(`maker-layer-lock-${shape}`));
    const f0 = getFrame(doc, frame)!;
    const s0 = frameChildren(doc, frame).find((k) => k.id === shape)!;
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${shape}`), { button: 0, clientX: 100, clientY: 100, pointerId: 2 });
    fireEvent.pointerMove(screen.getByTestId("canvas-host"), { clientX: 300, clientY: 250, pointerId: 2 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { clientX: 300, clientY: 250, pointerId: 2 });
    expect(getFrame(doc, frame)).toMatchObject({ left: f0.left, top: f0.top });
    expect(frameChildren(doc, frame).find((k) => k.id === shape)).toMatchObject({ left: s0.left, top: s0.top, locked: true });
    expect(screen.getByTestId("maker-inspector-title").textContent).toBe("Block");
  });

  it("opens the New frame menu right of the left rail, from its button down, inside the screen (2026-12-11)", () => {
    const { unmount } = render(<NewFrameMenu onCreate={() => {}} side={64} />);
    const tool = screen.getByTestId("canvas-tool-new-frame");
    tool.getBoundingClientRect = () => ({ top: 100, bottom: 136, left: 14, right: 50, width: 36, height: 36, x: 14, y: 100, toJSON() {} }) as DOMRect;
    fireEvent.click(tool);
    const menu = screen.getByTestId("maker-new-frame-menu");
    expect(menu.style.left).toBe("72px");
    expect(menu.style.top).toBe("100px");
    expect(menu.style.bottom).toBe("auto");
    expect(menu.style.maxHeight).toBe("min(70dvh, 560px)");
    // Its place belongs to the window it opened in: a resize closes it, focus back on the tool (review rail WARN 7).
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(screen.queryByTestId("maker-new-frame-menu")).toBeNull();
    expect(document.activeElement).toBe(tool);
    unmount();
    render(<NewFrameMenu onCreate={() => {}} />);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    expect(screen.getByTestId("maker-new-frame-menu").style.left).toBe("");
  });

  it("caps Add above overlapping chat only and lets Tab move past its trigger", () => {
    render(<><NewFrameMenu onCreate={() => {}} side={64} choices={[]} />
      <div data-agent-dock-root=""><aside><div data-testid="agent-pill" /></aside></div></>);
    const button = screen.getByTestId("canvas-tool-new-frame");
    const pill = screen.getByTestId("agent-pill");
    pill.getBoundingClientRect = () => new DOMRect(500, 340, 440, 52);
    fireEvent.click(button);
    const menu = screen.getByTestId("maker-new-frame-menu");
    expect(menu.style.maxHeight).toBe("min(70dvh, 560px)");
    expect(fireEvent.keyDown(menu, { key: "Tab" })).toBe(true);
    expect(screen.queryByTestId("maker-new-frame-menu")).toBeNull();
    pill.getBoundingClientRect = () => new DOMRect(100, 340, 440, 52);
    fireEvent.click(button);
    const clipped = screen.getByTestId("maker-new-frame-menu");
    expect(clipped.style.maxHeight).toBe(`min(70dvh, ${340 - parseFloat(clipped.style.top) - 8}px)`);
  });

  it("creates a phone frame from the New frame menu, then adds text and edits it in place", () => {
    const { doc } = renderHost();
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    fireEvent.click(screen.getByTestId("maker-new-frame-site-phone"));
    const frames = doc.getMap("artboards").toJSON() as Record<string, { type: string; width: number; height: number; id: string }>;
    const frame = Object.values(frames).find((n) => n.type === "frame")!;
    expect([frame.width, frame.height]).toEqual([390, 844]);
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    expect((screen.getByTestId("canvas-tool-add-text") as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId("canvas-tool-add-text"));
    const kid = frameChildren(doc, frame.id)[0] as TextNode;
    const editor = screen.getByTestId(`maker-text-editor-${kid.id}`) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Summer drop" } });
    fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    expect((frameChildren(doc, frame.id)[0] as TextNode).text).toBe("Summer drop");
    expect(screen.queryByTestId(`maker-text-editor-${kid.id}`)).toBeNull();
  });

  it("Escape cancels a text edit without writing", () => {
    const { doc, text } = seeded();
    renderHost(doc);
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
    const editor = screen.getByTestId(`maker-text-editor-${text}`);
    fireEvent.change(editor, { target: { value: "Nope" } });
    fireEvent.keyDown(editor, { key: "Escape" });
    expect((doc.getMap("artboards").get(text) as { get(k: string): unknown }).get("text")).toBe("Hello");
  });

  it("snaps a dragged layer to the nearest sibling line and shows a guide", () => {
    const { doc, frame, shape } = seeded();
    renderHost(doc, { initialViewport: { x: 600, y: 400, zoom: 0.25 } });
    const node = screen.getByTestId(`maker-node-${shape}`);
    // Pointer points over the frame (screen 300..900 x 200..600 at this viewport): the release stays inside it (N4).
    fireEvent.pointerDown(node, { button: 0, clientX: 800, clientY: 300, pointerId: 1 });
    // The 300px shape starts at frame-local x 900; 223 screen px left = 892 world px puts it at 8 (centre 158). The
    // threshold is 6 / 0.25 = 24 world px: the swatch centre (160) is nearer than the frame edge (0), so it wins.
    fireEvent.pointerMove(screen.getByTestId("canvas-host"), { clientX: 800 - 223, clientY: 300, pointerId: 1 });
    expect(screen.getAllByTestId("maker-guide").length).toBeGreaterThan(0);
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { clientX: 800 - 223, clientY: 300, pointerId: 1 });
    expect(screen.queryAllByTestId("maker-guide")).toHaveLength(0);
    const f = getFrame(doc, frame)!;
    const n = frameChildren(doc, frame).find((k) => k.id === shape)!;
    expect(n.left - n.width / 2 - (f.left - f.width / 2)).toBe(10);
  });

  it("once the pointer leaves the layer's frame, snaps it to open-canvas neighbours, not inside the frame (N4, N5)", () => {
    const { doc, frame, shape } = seeded();
    renderHost(doc, { initialViewport: { x: 600, y: 400, zoom: 0.25 } });
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${shape}`), { button: 0, clientX: 800, clientY: 300, pointerId: 1 });
    // 373 screen px right = 1492 world px: the shape's left edge lands at frame-local 2392, 8 px from the frame's right
    // edge (2400). The pointer (x 1173) is outside the frame (screen 300..900), so no in-frame guide: the frame is now
    // an open-canvas neighbour, and the shape's left edge snaps to its outside right edge (N5; before N5 it followed
    // the pointer to 2392).
    fireEvent.pointerMove(screen.getByTestId("canvas-host"), { clientX: 800 + 373, clientY: 300, pointerId: 1 });
    expect(screen.queryAllByTestId("maker-guide")).toHaveLength(0);
    expect(screen.getAllByTestId("canvas-guide").length).toBeGreaterThan(0);
    const f = getFrame(doc, frame)!;
    const at = () => {
      const n = frameChildren(doc, frame).find((k) => k.id === shape)!;
      return n.left - n.width / 2 - (f.left - f.width / 2);
    };
    expect(at()).toBe(2400);
    // Alt held: it follows the pointer exactly, as before N5.
    fireEvent.pointerMove(screen.getByTestId("canvas-host"), { clientX: 800 + 373, clientY: 301, pointerId: 1, altKey: true });
    expect(at()).toBe(2392);
    expect(screen.queryAllByTestId("canvas-guide")).toHaveLength(0);
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
  });

  it("keeps the frame clear at phone width: the inspector starts as a chip", () => {
    const { doc, frame } = seeded();
    renderHost(doc, { viewportSize: { width: 390, height: 844 } });
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
    fireEvent.click(screen.getByTestId("maker-inspector-close"));
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
  });

  it("mounts the board panel inside the inspector and lays out the frame", () => {
    const { doc, frame } = seeded();
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const panel = screen.getByTestId("maker-board-panel");
    expect(screen.getByTestId("maker-inspector").contains(panel)).toBe(true);
    // A portal bubbles React events to the host: pressing a panel button must not deselect the frame.
    fireEvent.pointerDown(screen.getByTestId("maker-board-layout-grid"), { button: 0, pointerId: 2 });
    expect(screen.getByTestId("maker-board-panel")).toBeTruthy();
    fireEvent.click(screen.getByTestId("maker-board-layout-grid"));
    expect(screen.getByTestId("maker-board-note").textContent).toMatch(/Grid: 4 layers placed/);
    fireEvent.click(screen.getByTestId("maker-board-apply-swatches"));
    expect(screen.getByTestId("maker-board-note").textContent).toMatch(/Applied the frame's swatches/);
  });
});

describe("tray drops into a frame (layer drop mode)", () => {
  const image = summaryFromItem(FIXTURES.image);
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.startsWith("/api/items?")
          ? Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } })
          : url === `/api/items/${image.id}`
            ? Response.json({ item: FIXTURES.image })
            : new Response("{}", { status: 404 }),
      ),
    );
  });

  it("highlights the frame under the drag and drops the item as a layer inside it", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    renderHost(doc, { trayOpen: true, initialViewport: { x: 600, y: 400, zoom: 0.5 } });
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 620, clientY: 420, pointerId: 7 });
    expect(screen.getByTestId(`maker-frame-${frame}`).textContent).toContain("Drop as layer");
    await act(async () => fireEvent.pointerUp(window, { clientX: 620, clientY: 420, pointerId: 7 }));
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    const layer = frameChildren(doc, frame)[0]!;
    expect(layer.type === "layer" && layer.itemId).toBe(image.id);
    expect(ops.listItemNodes(doc)).toHaveLength(0);
  });
});

/**
 * N4 fix 1 (review of 21390cd): a move ends where the pointer is released, goes back whole when it does not end in a
 * release on the canvas, never starts on a locked node, and keeps the layer's id when it leaves its frame.
 */
describe("moving layers in and out of frames (N4 fix 1)", () => {
  const VP = { initialViewport: { x: 600, y: 400, zoom: 0.25 } };
  const host = () => screen.getByTestId("canvas-host");
  const nodeOf = (doc: ReturnType<typeof createCanvasDoc>, id: string) => (doc.getMap("artboards").get(id) as { toJSON(): Record<string, unknown> }).toJSON();
  const undoKey = () => {
    host().focus();
    fireEvent.keyDown(host(), { key: "z", metaKey: true });
  };
  /** The server's item GET answers these items (a release that changes a card or layer reads them; BLOCK 3). */
  const serve = (...items: { id: string }[]) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        const hit = items.find((i) => String(url).includes(`/api/items/${i.id}`));
        return hit ? new Response(JSON.stringify({ item: hit }), { status: 200 }) : new Response("{}", { status: 404 });
      }),
    );
  /** The Photo layer (centre at screen 750,325 at VP) dragged to a client point and released there. */
  const dragPhoto = (layer: string, x: number, y: number, up = true) => {
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${layer}`), { button: 0, clientX: 750, clientY: 325, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1, altKey: true });
    if (up) fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1, altKey: true });
  };

  it("a press on a locked layer moves nothing even with its frame selected, says why, and adds no undo step (B5)", () => {
    const { doc, frame, shape } = seeded();
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(host(), { clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.click(screen.getByTestId(`maker-layer-lock-${shape}`));
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    // Shift keeps the frame in the selection: the press is still on the locked layer.
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${shape}`), { button: 0, shiftKey: true, clientX: 100, clientY: 100, pointerId: 2 });
    fireEvent.pointerMove(host(), { clientX: 300, clientY: 250, pointerId: 2 });
    fireEvent.pointerUp(host(), { clientX: 300, clientY: 250, pointerId: 2 });
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
    expect(screen.getByTestId("canvas-error").textContent).toContain("is locked; unlock it to move it");
    // The newest undo step is still the lock itself.
    undoKey();
    expect(frameChildren(doc, frame).find((k) => k.id === shape)!.locked).not.toBe(true);
  });

  it("the release point's own delta is applied (W1): moved to 700, released at 701", () => {
    const doc = createCanvasDoc();
    const c = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${c}`), { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: 700, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host(), { clientX: 701, clientY: 400, pointerId: 1 });
    expect(nodeOf(doc, c)).toMatchObject({ left: 101, top: 0 });
  });

  it("keeps the last in-host move on release outside and undoes it in one step", () => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: 810, clientY: 500, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: 1250, clientY: 410, pointerId: 1 });
    fireEvent.pointerUp(host(), { clientX: 1300, clientY: 400, pointerId: 1 });
    expect(nodeOf(doc, id)).toMatchObject({ left: 210, top: 100 });
    undoKey();
    expect(nodeOf(doc, id)).toMatchObject({ left: 0, top: 0 });
  });

  for (const [name, end] of [
    ["pointercancel", () => fireEvent.pointerCancel(host(), { pointerId: 1 })],
    ["lost capture", () => fireEvent.lostPointerCapture(host(), { pointerId: 1 })],
  ] as const) {
    it(`${name} puts the move back whole and leaves no undo step (W2)`, () => {
      const doc = createCanvasDoc();
      const c = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
      renderHost(doc);
      // An earlier step to tell the stacks apart: a nudge of 10.
      fireEvent.pointerDown(screen.getByTestId(`canvas-node-${c}`), { button: 0, clientX: 600, clientY: 400, pointerId: 9 });
      fireEvent.pointerUp(host(), { clientX: 600, clientY: 400, pointerId: 9 });
      host().focus();
      fireEvent.keyDown(host(), { key: "ArrowRight" });
      expect(nodeOf(doc, c).left).toBe(10);
      fireEvent.pointerDown(screen.getByTestId(`canvas-node-${c}`), { button: 0, clientX: 610, clientY: 400, pointerId: 1 });
      fireEvent.pointerMove(host(), { clientX: 810, clientY: 500, pointerId: 1 });
      expect(nodeOf(doc, c)).toMatchObject({ left: 210, top: 100 });
      end();
      expect(nodeOf(doc, c)).toMatchObject({ left: 10, top: 0 });
      undoKey();
      expect(nodeOf(doc, c)).toMatchObject({ left: 0, top: 0 });
    });
  }

  it("a cancelled move a peer fully overwrote takes back no older step (W2)", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
    const b = ops.placeItem(doc, { itemId: "y", itemKind: "image", x: 300, y: 0, width: 100, height: 100, cache: { title: "B" } }, LOCAL);
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${b}`), { button: 0, clientX: 900, clientY: 400, pointerId: 9 });
    fireEvent.pointerUp(host(), { clientX: 900, clientY: 400, pointerId: 9 });
    host().focus();
    fireEvent.keyDown(host(), { key: "ArrowRight" });
    expect(nodeOf(doc, b).left).toBe(310);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 600, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: 700, clientY: 400, pointerId: 1 });
    act(() => ops.moveNodes(doc, [a], 5, 5, "server"));
    fireEvent.pointerCancel(host(), { pointerId: 1 });
    expect(nodeOf(doc, a)).toMatchObject({ left: 105, top: 5 });
    expect(nodeOf(doc, b).left).toBe(310);
  });

  it("a second finger turns a touch move into a pinch and puts the move back whole (W2)", () => {
    const doc = createCanvasDoc();
    const c = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "A" } }, LOCAL);
    renderHost(doc);
    const t = { pointerType: "touch", button: 0 };
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${c}`), { ...t, pointerId: 1, clientX: 600, clientY: 400 });
    fireEvent.pointerMove(host(), { ...t, pointerId: 1, clientX: 650, clientY: 400 });
    expect(nodeOf(doc, c).left).toBe(50);
    fireEvent.pointerDown(screen.getByTestId("canvas-world"), { ...t, pointerId: 2, clientX: 900, clientY: 400 });
    expect(nodeOf(doc, c).left).toBe(0);
    undoKey();
    expect(nodeOf(doc, c).left).toBe(0);
  });

  it("a layer dragged out of its frame is drawn unclipped while dragged, with no write before release (W6)", async () => {
    const { doc, frame, layer } = seeded();
    serve(FIXTURES.image);
    const { client } = renderHost(doc, VP);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    dragPhoto(layer, 1000, 325, false);
    expect(screen.getByTestId(`maker-drag-preview-${layer}`)).toBeTruthy();
    expect(nodeOf(doc, layer)).toMatchObject({ type: "layer", parentId: frame });
    expect(screen.getByTestId(`maker-frame-clip-${frame}`).className).toContain("overflow-hidden");
    // Back inside its frame: no preview.
    fireEvent.pointerMove(host(), { clientX: 760, clientY: 325, pointerId: 1, altKey: true });
    expect(screen.queryByTestId(`maker-drag-preview-${layer}`)).toBeNull();
    fireEvent.pointerMove(host(), { clientX: 1000, clientY: 325, pointerId: 1, altKey: true });
    fireEvent.pointerUp(host(), { clientX: 1000, clientY: 325, pointerId: 1, altKey: true });
    await waitFor(() => expect(screen.queryByTestId(`maker-drag-preview-${layer}`)).toBeNull());
    expect(nodeOf(doc, layer)).toMatchObject({ type: "item", itemId: "fx-image", parentId: null, left: 1600, top: -300 });
  });

  it("a text layer dragged out is refused with the reason and goes back (B7)", () => {
    const { doc, frame, text } = seeded();
    renderHost(doc, VP);
    const before = nodeOf(doc, text);
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${text}`), { button: 0, clientX: 400, clientY: 230, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: 1000, clientY: 230, pointerId: 1, altKey: true });
    fireEvent.pointerUp(host(), { clientX: 1000, clientY: 230, pointerId: 1, altKey: true });
    expect(nodeOf(doc, text)).toEqual(before);
    expect(frameChildren(doc, frame).some((k) => k.id === text)).toBe(true);
    expect(screen.getByTestId("canvas-error").textContent).toContain("a text layer has no library item, so it stays in a frame");
  });

  it("undo of a layer-out after a peer deleted the frame keeps the card and says why (B2)", async () => {
    const { doc, frame, layer } = seeded();
    serve(FIXTURES.image);
    const { client } = renderHost(doc, VP);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    dragPhoto(layer, 1000, 325);
    await waitFor(() => expect(nodeOf(doc, layer).type).toBe("item"));
    act(() => remove(doc, [frame], "server"));
    expect(getFrame(doc, frame)).toBeFalsy();
    undoKey();
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("its frame was deleted, so it stays a card"));
    expect(nodeOf(doc, layer)).toMatchObject({ type: "item", parentId: null });
  });
});

/**
 * N4 fix 2 (Sol verify of 04e5fca): a move that does not settle is put back by writing its start values (no undo on
 * the live document), undo judges the real step, a release reads its items from the server, and the locked, mark,
 * message and preview details.
 */
describe("moving layers in and out of frames (N4 fix 2)", () => {
  const VP = { initialViewport: { x: 600, y: 400, zoom: 0.25 } };
  const host = () => screen.getByTestId("canvas-host");
  const nodeOf = (doc: Y.Doc, id: string) => (doc.getMap("artboards").get(id) as { toJSON(): Record<string, unknown> } | undefined)?.toJSON();
  const world = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());
  const key = (k: string, extra: Record<string, unknown> = {}) => {
    host().focus();
    fireEvent.keyDown(host(), { key: k, ...extra });
  };
  const serve = (...items: { id: string }[]) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        const hit = items.find((i) => String(url).includes(`/api/items/${i.id}`));
        return hit ? new Response(JSON.stringify({ item: hit }), { status: 200 }) : new Response("{}", { status: 404 });
      }),
    );
  const fork = (d: Y.Doc, id: number) => {
    const v = createCanvasDoc();
    v.clientID = id;
    Y.applyUpdate(v, Y.encodeStateAsUpdate(d));
    return v;
  };
  const delta = (d: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(d, Y.encodeStateVector(base));
  /**
   * The server takes both updates in the given order and relays the peer's to us as it lands (Hocuspocus relays each
   * update when it is applied, encoded after Yjs collects, so a write that lost to ours on the server comes collected).
   */
  const relay = (server: Y.Doc, us: Y.Doc, peer: Y.Doc, first: string) => {
    if (first === "us") expect(gate(server, us)).toBeNull();
    expect(gate(server, peer)).toBeNull();
    const out = delta(server, us);
    if (first !== "us") expect(gate(server, us)).toBeNull();
    return out;
  };
  /** The sync server's gate: a peer's update is applied only when valid. */
  const gate = (server: Y.Doc, from: Y.Doc) => {
    const p = updateProblem(server, delta(from, server));
    if (!p) Y.applyUpdate(server, delta(from, server));
    return p;
  };
  const place = (doc: Y.Doc, itemId: string, itemKind: string, x: number) =>
    ops.placeItem(doc, { itemId, itemKind: itemKind as never, x, y: 0, width: 250, height: 100, cache: { title: itemId } }, LOCAL);
  const press = (id: string, x: number, y = 400, extra: Record<string, unknown> = {}) => fireEvent.pointerDown(screen.getByTestId(id), { button: 0, clientX: x, clientY: y, pointerId: 1, ...extra });
  const moveTo = (x: number, y = 400) => fireEvent.pointerMove(host(), { clientX: x, clientY: y, pointerId: 1, altKey: true });
  const release = (x: number, y = 400, extra: Record<string, unknown> = {}) => fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 1, altKey: true, ...extra });

  // Yjs gives a concurrent map write to the higher client id, whatever the order: with us 222 our write wins the key.
  // The sync server collects a losing write before it relays it, so when it got ours first the peer's value is gone and
  // the start value comes back; in every other case the peer's value does. The document is valid in all four.
  it.each([
    [222, 111, "peer", "peer"],
    [222, 111, "us", "start"],
    [111, 222, "peer", "peer"],
    [111, 222, "us", "peer"],
  ])("a cancelled move a peer moved at the same time stays valid, no key emptied (BLOCK 4; us %i, peer %i, server gets %s first: %s place)", (us, them, first, ends) => {
    const seed = createCanvasDoc();
    const c = place(seed, "fx-image", "image", 1400);
    const top0 = nodeOf(seed, c)?.top as number;
    const a = fork(seed, us),
      b = fork(seed, them),
      server = fork(seed, 333);
    renderHost(a, VP);
    press(`canvas-node-${c}`, 950);
    moveTo(1000);
    expect(nodeOf(a, c)?.left).toBe(1600);
    ops.moveNodes(b, [c], 100, 25, LOCAL);
    act(() => Y.applyUpdate(a, relay(server, a, b, first)));
    fireEvent.pointerCancel(host(), { pointerId: 1 });
    expect(updateProblem(server, delta(a, server))).toBeNull();
    // Only the peer moved top, so its top always stands; left is the key both wrote.
    const want = { left: ends === "peer" ? 1500 : 1400, top: top0 + 25 };
    expect(nodeOf(a, c)).toMatchObject(want);
    // Both peers end in the same place.
    Y.applyUpdate(server, delta(a, server));
    Y.applyUpdate(b, delta(server, b));
    expect(nodeOf(b, c)).toMatchObject(want);
  });

  it.each([
    [222, 111, "peer", "peer"],
    [222, 111, "us", "start"],
    [111, 222, "peer", "peer"],
    [111, 222, "us", "peer"],
  ])("a refused move a peer moved at the same time stays valid (BLOCK 4; us %i, peer %i, server gets %s first: %s place)", (us, them, first, ends) => {
    const seed = createCanvasDoc();
    createFrame(seed, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const c = place(seed, "fx-palette", "palette", 1400);
    const top0 = nodeOf(seed, c)?.top as number;
    const a = fork(seed, us),
      b = fork(seed, them),
      server = fork(seed, 333);
    renderHost(a, VP);
    press(`canvas-node-${c}`, 950);
    moveTo(800);
    ops.moveNodes(b, [c], 70, 33, LOCAL);
    act(() => Y.applyUpdate(a, relay(server, a, b, first)));
    release(800);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/palette card stays a card/);
    expect(updateProblem(server, delta(a, server))).toBeNull();
    // Only the peer moved top, so its top always stands; left is the key both wrote.
    expect(nodeOf(a, c)).toMatchObject({ left: ends === "peer" ? 1470 : 1400, top: top0 + 33 });
  });

  it("a cancelled move leaves no undo step and keeps the redo step from before it (WARN 5)", () => {
    const doc = createCanvasDoc();
    const c = place(doc, "x", "image", 0);
    renderHost(doc);
    press(`canvas-node-${c}`, 600);
    release(600);
    key("ArrowRight");
    expect(nodeOf(doc, c)?.left).toBe(10);
    key("z", { metaKey: true });
    expect(nodeOf(doc, c)?.left).toBe(0);
    press(`canvas-node-${c}`, 600);
    moveTo(700);
    expect(nodeOf(doc, c)?.left).toBe(100);
    fireEvent.pointerCancel(host(), { pointerId: 1 });
    expect(nodeOf(doc, c)?.left).toBe(0);
    key("z", { metaKey: true, shiftKey: true });
    expect(nodeOf(doc, c)?.left).toBe(10);
    key("z", { metaKey: true });
    expect(nodeOf(doc, c)?.left).toBe(0);
  });

  it("a refused undo keeps the stack: pressing undo again refuses again and changes nothing (BLOCK 2)", async () => {
    const { doc, frame, layer } = seeded();
    serve(FIXTURES.image);
    const { client } = renderHost(doc, VP);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    press(`maker-node-${layer}`, 750, 325);
    moveTo(1000, 325);
    release(1000, 325);
    await waitFor(() => expect(nodeOf(doc, layer)?.type).toBe("item"));
    act(() => remove(doc, [frame], "server"));
    const before = world(doc);
    for (let i = 0; i < 2; i++) {
      fireEvent.pointerDown(host(), { button: 0, clientX: 1150, clientY: 50, pointerId: 5 });
      fireEvent.pointerUp(host(), { clientX: 1150, clientY: 50, pointerId: 5 });
      key("z", { metaKey: true });
      await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("its frame was deleted, so it stays a card"));
      expect(world(doc)).toBe(before);
    }
  });

  it("a release reads the item from the server: a cached item the server no longer has is refused (BLOCK 3)", async () => {
    const { doc, frame, layer } = seeded();
    const { client } = renderHost(doc, VP);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    const before = world(doc);
    press(`maker-node-${layer}`, 750, 325);
    moveTo(1000, 325);
    release(1000, 325);
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/fx-image|Photo/));
    expect(screen.getByTestId("canvas-error").textContent).toContain("its library item is gone");
    expect(world(doc)).toBe(before);
    expect(nodeOf(doc, layer)).toMatchObject({ type: "layer", parentId: frame });
  });

  it("a layer whose item never loaded leaves its frame on the first try (BLOCK 3, WARN 3)", async () => {
    const { doc, layer } = seeded();
    serve(FIXTURES.image);
    renderHost(doc, VP);
    press(`maker-node-${layer}`, 750, 325);
    moveTo(1000, 325);
    release(1000, 325);
    await waitFor(() => expect(nodeOf(doc, layer)).toMatchObject({ type: "item", parentId: null }));
    expect(screen.queryByTestId("canvas-error")).toBeNull();
  });

  it("undo of a layer-out whose item is gone now is refused and changes nothing (BLOCK 3)", async () => {
    const { doc, layer } = seeded();
    serve(FIXTURES.image);
    const { client } = renderHost(doc, VP);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    press(`maker-node-${layer}`, 750, 325);
    moveTo(1000, 325);
    release(1000, 325);
    await waitFor(() => expect(nodeOf(doc, layer)?.type).toBe("item"));
    serve();
    const before = world(doc);
    key("z", { metaKey: true });
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("library item is gone"));
    expect(world(doc)).toBe(before);
  });

  const down500 = () => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));

  it("a release whose items cannot be read (server error) writes nothing and says why (BLOCK 3)", async () => {
    const { doc, frame, layer } = seeded();
    down500();
    renderHost(doc, VP);
    const before = world(doc);
    press(`maker-node-${layer}`, 750, 325);
    moveTo(1000, 325);
    release(1000, 325);
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("the library could not be read"));
    expect(world(doc)).toBe(before);
    expect(nodeOf(doc, layer)).toMatchObject({ type: "layer", parentId: frame });
  });

  it("an undo whose items cannot be read (server error) changes nothing, and undo works again once the server answers (BLOCK 3)", async () => {
    const { doc, layer } = seeded();
    serve(FIXTURES.image);
    renderHost(doc, VP);
    press(`maker-node-${layer}`, 750, 325);
    moveTo(1000, 325);
    release(1000, 325);
    await waitFor(() => expect(nodeOf(doc, layer)?.type).toBe("item"));
    down500();
    const before = world(doc);
    key("z", { metaKey: true });
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("Undo: the library could not be read"));
    expect(world(doc)).toBe(before);
    // The seeded layer's media is uploads/a.jpg: the item the server answers with now carries the same media.
    serve({ ...FIXTURES.image, payload: { ...FIXTURES.image.payload, media: { root: "store", path: "uploads/a.jpg" } } } as typeof FIXTURES.image);
    key("z", { metaKey: true });
    await waitFor(() => expect(nodeOf(doc, layer)?.type).toBe("layer"));
  });

  it("a card joining a frame is refused when the server no longer has its item, even with a cached copy (BLOCK 3)", async () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const c = place(doc, "fx-image", "image", 1400);
    serve();
    const { client } = renderHost(doc, VP);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    const before = world(doc);
    press(`canvas-node-${c}`, 950);
    moveTo(800);
    expect(screen.getByText("Drop as layer")).toBeTruthy();
    release(800);
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("its library item is gone"));
    expect(world(doc)).toBe(before);
    expect(nodeOf(doc, c)?.type).toBe("item");
  });

  it("a plain click on a locked selected layer narrows the selection; an arrow key during a locked press moves nothing (WARN 1)", () => {
    const { doc, frame, shape } = seeded();
    setLocked(doc, [shape], true, LOCAL);
    renderHost(doc);
    press(`maker-frame-${frame}`, 10, 10);
    release(10, 10);
    press(`maker-node-${shape}`, 100, 100, { shiftKey: true });
    release(100, 100, { shiftKey: true });
    expect(screen.getByTestId(`maker-frame-${frame}`).hasAttribute("data-selected")).toBe(true);
    // Pressed, not yet released: an arrow key moves nothing.
    const before = world(doc);
    press(`maker-node-${shape}`, 100, 100);
    key("ArrowRight");
    expect(world(doc)).toBe(before);
    release(100, 100);
    // The plain click narrowed the selection to the locked layer, so the frame no longer moves either.
    expect(screen.getByTestId(`maker-frame-${frame}`).hasAttribute("data-selected")).toBe(false);
    key("ArrowRight");
    expect(world(doc)).toBe(before);
  });

  it("no drop mark for a card the frame will refuse, and the reason clears on the next canvas press (WARN 6)", () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const p = place(doc, "fx-palette", "palette", 1400);
    const img = place(doc, "fx-image", "image", 1400 + 600);
    const before = world(doc);
    const { client } = renderHost(doc, VP);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    press(`canvas-node-${p}`, 950);
    moveTo(800);
    expect(screen.queryByText("Drop as layer")).toBeNull();
    release(800);
    expect(world(doc)).toBe(before);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/palette card stays a card/);
    fireEvent.pointerDown(host(), { button: 0, clientX: 1150, clientY: 50, pointerId: 2 });
    fireEvent.pointerUp(host(), { clientX: 1150, clientY: 50, pointerId: 2 });
    expect(screen.queryByTestId("canvas-error")).toBeNull();
    // An image card the frame takes still shows the mark.
    press(`canvas-node-${img}`, 1100);
    moveTo(800);
    expect(screen.getByText("Drop as layer")).toBeTruthy();
    fireEvent.pointerCancel(host(), { pointerId: 1 });
  });

  it("a layer dragged out draws only its preview: its own copy is hidden with its media unmounted (NIT)", () => {
    const { doc, layer } = seeded();
    renderHost(doc, VP);
    const own = () => screen.getByTestId(`maker-node-${layer}`);
    expect(own().querySelector("img")).toBeTruthy();
    press(`maker-node-${layer}`, 750, 325);
    moveTo(1000, 325);
    expect(screen.getByTestId(`maker-drag-preview-${layer}`).querySelector("img")).toBeTruthy();
    expect(own().querySelector("img")).toBeNull();
    expect(own().style.visibility).toBe("hidden");
    moveTo(760, 325);
    expect(own().querySelector("img")).toBeTruthy();
    fireEvent.pointerCancel(host(), { pointerId: 1 });
  });
});

it("includes frames and their layers only on request", () => {
  const {doc,frame,layer} = seeded();
  renderHost(doc);
  const api = window.stash!.canvas!;
  expect(api.nodes()).toEqual([]);
  const rows = api.nodes({ frames: true });
  expect(rows).toContainEqual(expect.objectContaining({kind:"frame",id:frame,parentId:null,width:expect.any(Number)}));
  expect(rows).toContainEqual(expect.objectContaining({kind:"layer",id:layer,parentId:frame,itemId:"fx-image"}));
});
