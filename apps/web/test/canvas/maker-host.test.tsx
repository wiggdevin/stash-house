/** The canvas as a maker surface (Maker-A): frames and their layers drawn, edited, inspected and dropped into. */
import { addLayer, addShape, addSwatch, addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import type { TextNode } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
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
    const name = within(screen.getByTestId("maker-inspector")).getByLabelText("Name") as HTMLInputElement;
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

  it("opens the New frame menu above the measured bottom chrome, else 80px up (3x seam: no row under the agent pill)", () => {
    const { unmount } = render(<NewFrameMenu onCreate={() => {}} bottom={148} />);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    const menu = screen.getByTestId("maker-new-frame-menu");
    expect(menu.style.bottom).toBe("148px");
    expect(menu.style.maxHeight).toContain("100dvh - 204px");
    unmount();
    render(<NewFrameMenu onCreate={() => {}} />);
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    expect(screen.getByTestId("maker-new-frame-menu").style.bottom).toBe("");
  });

  it("creates a phone frame from the New frame menu, then adds text and edits it in place", () => {
    const { doc } = renderHost();
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
    fireEvent.click(screen.getByTestId("maker-new-frame-site-phone"));
    const frames = doc.getMap("artboards").toJSON() as Record<string, { type: string; width: number; height: number; id: string }>;
    const frame = Object.values(frames).find((n) => n.type === "frame")!;
    expect([frame.width, frame.height]).toEqual([390, 844]);
    expect(screen.getByTestId("maker-inspector")).toBeTruthy();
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
    fireEvent.pointerDown(node, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    // The 300px shape starts at frame-local x 900; 223 screen px left = 892 world px puts it at 8 (centre 158). The
    // threshold is 6 / 0.25 = 24 world px: the swatch centre (160) is nearer than the frame edge (0), so it wins.
    fireEvent.pointerMove(screen.getByTestId("canvas-host"), { clientX: 100 - 223, clientY: 100, pointerId: 1 });
    expect(screen.getAllByTestId("maker-guide").length).toBeGreaterThan(0);
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    expect(screen.queryAllByTestId("maker-guide")).toHaveLength(0);
    const f = getFrame(doc, frame)!;
    const n = frameChildren(doc, frame).find((k) => k.id === shape)!;
    expect(n.left - n.width / 2 - (f.left - f.width / 2)).toBe(10);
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
