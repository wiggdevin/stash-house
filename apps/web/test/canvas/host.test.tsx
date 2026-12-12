import { createCanvasDoc, LOCAL, ops, setItemParts, setLocked } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { cullNodes, lodFor, tileSizeFor } from "@/canvas/cull";
import { summaryFromItem } from "@/canvas/summary";
import { fitInsets, fitViewport, screenToWorld, worldToScreen, zoomAt } from "@/canvas/viewport";
import { moreTool } from "./more-tool";

const SIZE = { width: 1000, height: 800 };

function renderHost(doc = createCanvasDoc(), extra: Partial<Parameters<typeof CanvasHost>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} {...extra} />
    </QueryClientProvider>,
  );
  // The host has its real size: a release outside it takes the move back (N4 fix 1).
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return { ...utils, doc, client };
}

const place = (doc: ReturnType<typeof createCanvasDoc>, x: number, y: number, extra: Partial<Parameters<typeof ops.placeItem>[1]> = {}) =>
  ops.placeItem(doc, { itemId: `item-${x}-${y}`, itemKind: "image", x, y, cache: { title: `At ${x},${y}`, width: 400, height: 500 }, ...extra }, LOCAL);

beforeEach(() => {
  // No API server in tests: every item is "missing", nodes draw from their cache.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("CanvasHost", () => {
  it("renders the host, toolbar and the nodes in view, and culls nodes far off-screen", async () => {
    const doc = createCanvasDoc();
    const near = place(doc, 0, 0);
    const far = place(doc, 50_000, 50_000);
    renderHost(doc);

    const host = screen.getByTestId("canvas-host");
    expect(host.getAttribute("aria-label")).toBe("Canvas test");
    expect(host.dataset.status).toBe("local");
    expect(screen.getByRole("toolbar", { name: "Canvas tools" })).toBe(screen.getByTestId("canvas-toolbar"));
    for (const b of screen.getByTestId("canvas-toolbar").querySelectorAll("button")) expect(b.getAttribute("aria-label")).toBeTruthy();

    const node = screen.getByTestId(`canvas-node-${near}`);
    expect(node.getAttribute("aria-label")).toBe("Image: At 0,0");
    expect(screen.queryByTestId(`canvas-node-${far}`)).toBeNull();
    expect(screen.getByTestId("canvas-status").textContent).toContain("2 items");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-missing-${near}`)).toBeTruthy());
  });

  it("mounts a culled node once the doc moves it into view (remote edits re-render)", () => {
    const doc = createCanvasDoc();
    const far = place(doc, 50_000, 0);
    renderHost(doc);
    expect(screen.queryByTestId(`canvas-node-${far}`)).toBeNull();
    act(() => ops.moveNodes(doc, [far], -50_000, 0, "agent:test"));
    expect(screen.getByTestId(`canvas-node-${far}`)).toBeTruthy();
  });

  it("switches level of detail by on-screen size", () => {
    const doc = createCanvasDoc();
    const id = place(doc, 0, 0);
    renderHost(doc, { initialViewport: { x: 500, y: 400, zoom: 0.02 } });
    expect(screen.getByTestId(`canvas-node-${id}`).dataset.lod).toBe("dot");
  });

  it("selects, deletes with the keyboard and toolbar, and undoes its own edits", () => {
    const doc = createCanvasDoc();
    const id = place(doc, 0, 0);
    renderHost(doc);
    const node = screen.getByTestId(`canvas-node-${id}`);
    fireEvent.pointerDown(node, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    expect(node.dataset.selected).toBe("true");
    expect(screen.getByTestId(`canvas-node-resize-${id}`).getAttribute("aria-label")).toBe("Resize At 0,0");
    expect((screen.getByTestId("canvas-tool-delete") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(node, { key: "ArrowRight" });
    expect(ops.listItemNodes(doc)[0]!.left).toBe(10);
    fireEvent.click(screen.getByTestId("canvas-tool-delete"));
    expect(ops.listItemNodes(doc)).toHaveLength(0);
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)).toHaveLength(1);
  });

  it("keeps focus on the host after the Delete key removes the focused node, so Cmd+Z still undoes", () => {
    const doc = createCanvasDoc();
    const id = place(doc, 0, 0);
    renderHost(doc);
    const node = screen.getByTestId(`canvas-node-${id}`);
    fireEvent.pointerDown(node, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    node.focus();
    fireEvent.keyDown(node, { key: "Delete" });
    expect(ops.listItemNodes(doc)).toHaveLength(0);
    expect(document.activeElement).toBe(screen.getByTestId("canvas-host"));
    fireEvent.keyDown(document.activeElement!, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)).toHaveLength(1);

    // Toolbar delete while the node itself holds focus (a click that does not focus the button).
    const again = screen.getByTestId(`canvas-node-${id}`);
    fireEvent.pointerDown(again, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    again.focus();
    fireEvent.click(screen.getByTestId("canvas-tool-delete"));
    expect(ops.listItemNodes(doc)).toHaveLength(0);
    expect(document.activeElement).toBe(screen.getByTestId("canvas-host"));
    fireEvent.keyDown(document.activeElement!, { key: "z", metaKey: true });
    expect(ops.listItemNodes(doc)).toHaveLength(1);
  });

  it("does not delete a locked node with the Delete key", () => {
    const doc = createCanvasDoc();
    const id = place(doc, 0, 0);
    setLocked(doc, [id], true, LOCAL);
    renderHost(doc);
    const node = screen.getByTestId(`canvas-node-${id}`);
    fireEvent.pointerDown(node, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.keyDown(screen.getByTestId("canvas-host"), { key: "Delete" });
    expect(ops.listItemNodes(doc)).toHaveLength(1);
  });

  it("ignores canvas keys from inside a hotkey boundary", () => {
    const doc = createCanvasDoc();
    const id = place(doc, 0, 0);
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    const host = screen.getByTestId("canvas-host");
    const boundary = document.createElement("div");
    boundary.setAttribute("data-hotkey-boundary", "");
    const inner = document.createElement("span");
    boundary.appendChild(inner);
    host.appendChild(boundary);
    fireEvent.keyDown(inner, { key: "Delete" });
    expect(ops.listItemNodes(doc)).toHaveLength(1);
    boundary.remove();
  });

  it("leaves Delete and arrow keys to a focused control inside the host", () => {
    const doc = createCanvasDoc();
    const id = place(doc, 0, 0);
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    const button = screen.getByTestId("canvas-tool-delete");
    fireEvent.keyDown(button, { key: "Backspace" });
    fireEvent.keyDown(button, { key: "ArrowRight" });
    expect(ops.listItemNodes(doc)).toHaveLength(1);
    expect(ops.listItemNodes(doc)[0]!.left).toBe(0);
  });

  it("drags a node through moveNodes in world units", () => {
    const doc = createCanvasDoc();
    const id = place(doc, 0, 0);
    renderHost(doc, { initialViewport: { x: 500, y: 400, zoom: 0.5 } });
    const node = screen.getByTestId(`canvas-node-${id}`);
    fireEvent.pointerDown(node, { button: 0, clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(screen.getByTestId("canvas-host"), { clientX: 150, clientY: 120, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { clientX: 150, clientY: 120, pointerId: 1 });
    const n = ops.listItemNodes(doc)[0]!;
    expect([n.left, n.top]).toEqual([100, 40]);
  });

  it("explodes a design kit and detaches a part from the toolbar", async () => {
    // Detach reads the item first (canvas audit W07): it must still be in the library.
    const kit = { ...FIXTURES["design-kit"], id: "kit-1" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === "/api/items/kit-1" ? Response.json({ item: kit }) : new Response("{}", { status: 404 }))));
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "kit-1", itemKind: "design-kit", x: 0, y: 0, cache: { title: "Kit", width: 400, height: 300 } }, LOCAL);
    setItemParts(doc, id, ["palette", "typefaces[0]"], LOCAL);
    renderHost(doc, { initialViewport: { x: 300, y: 400, zoom: 0.5 } });
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.click(moreTool("canvas-tool-explode"));
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(3));
    const palette = ops.listItemNodes(doc).find((n) => n.part === "palette")!;
    expect(palette.parentId).toBe(id);
    // Explode selects all parts; a plain click narrows the selection to one part on release.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${palette.id}`), { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(moreTool("canvas-tool-detach"));
    await waitFor(() => expect(ops.listItemNodes(doc).find((n) => n.part === "palette")!.detachedFrom).toBe(id));
    // The detached copy has a new id (canvas audit B04 review) and is the selection.
    const after = ops.listItemNodes(doc).find((n) => n.part === "palette")!;
    expect(after.id).not.toBe(palette.id);
    expect(screen.getByTestId(`canvas-node-${after.id}`).getAttribute("data-selected")).toBe("true");
    expect(after.detachedFrom).toBe(id);
    expect(after.parentId).toBeNull();
  });

  it("explode loads the item's parts from /api/items/:id when the node has none", async () => {
    const kit = FIXTURES["design-kit"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === `/api/items/${kit.id}` ? Response.json({ item: kit }) : new Response("{}", { status: 404 }),
      ),
    );
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, cache: { title: kit.title, width: 1600, height: 1200 } }, LOCAL);
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.click(moreTool("canvas-tool-explode"));
    await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.part)).toEqual([null, ...kit.canvas.parts]));
  });

  it("resizes from the handle keeping the top-left corner, without dragging exploded parts", async () => {
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: "kit-2", itemKind: "design-kit", x: 0, y: 0, width: 200, height: 100, cache: { title: "Kit" } }, LOCAL);
    setItemParts(doc, id, ["palette"], LOCAL);
    const [part] = ops.explode(doc, id, LOCAL);
    const before = ops.listItemNodes(doc).find((n) => n.id === part)!;
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 0, clientY: 0, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const host = screen.getByTestId("canvas-host");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-resize-${id}`), { button: 0, clientX: 100, clientY: 50, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 140, clientY: 70, pointerId: 2 });
    fireEvent.pointerMove(host, { clientX: 150, clientY: 80, pointerId: 2 });
    fireEvent.pointerUp(host, { clientX: 150, clientY: 80, pointerId: 2 });
    const n = ops.listItemNodes(doc).find((x) => x.id === id)!;
    expect([n.width, n.height, n.left - n.width / 2, n.top - n.height / 2]).toEqual([250, 130, -100, -50]);
    const after = ops.listItemNodes(doc).find((x) => x.id === part)!;
    expect([after.left, after.top]).toEqual([before.left, before.top]);
  });

  it("installs window.stash.canvas with agent origin and removes it on unmount", () => {
    const doc = createCanvasDoc();
    const origins: unknown[] = [];
    doc.on("afterTransaction", (t) => origins.push(t.origin));
    const { unmount } = renderHost(doc);
    const api = window.stash?.canvas;
    expect(api?.canvasId()).toBe("test");
    expect(() => api!.place("unknown-item")).toThrow(/unknown/);
    const id = place(doc, 0, 0);
    act(() => api!.move([id], 5, 5));
    expect(origins.at(-1)).toBe("agent:window");
    expect(api!.nodes()).toEqual([expect.objectContaining({ id, x: 5, y: 5 })]);
    expect(api!.viewport()).toEqual({ x: 500, y: 400, zoom: 1 });
    unmount();
    expect(window.stash?.canvas).toBeUndefined();
  });
});

describe("tray drag and placement", () => {
  const image = summaryFromItem(FIXTURES.image);
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.startsWith("/api/items?")
          ? Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } })
          : // A placement reads the item first (canvas audit B02).
            url === `/api/items/${image.id}`
            ? Response.json({ item: FIXTURES.image })
            : new Response("{}", { status: 404 }),
      ),
    );
  });

  it("keeps the Direction card beside the open tray, and back at the edge when it closes (slice 2x)", async () => {
    renderHost(undefined, { trayOpen: true });
    await screen.findByTestId("canvas-tray");
    const card = () => screen.getByTestId("inspo-direction").style.getPropertyValue("--dir-left");
    // Beside the left rail (64) and the open tray (360); closed, beside the rail alone (2026-12-11).
    await waitFor(() => expect(card()).toBe("440px"));
    fireEvent.click(screen.getByTestId("canvas-sidebar-close"));
    await waitFor(() => expect(card()).toBe("80px"));
  });

  it("drags a tray tile with the pointer and drops it centred under the pointer", async () => {
    const { doc } = renderHost(undefined, { trayOpen: true });
    const host = screen.getByTestId("canvas-host");
    host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) });
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
    fireEvent.pointerMove(window, { clientX: 300, clientY: 200, pointerId: 7 });
    expect(screen.getByTestId("canvas-drag-ghost")).toBeTruthy();
    fireEvent.pointerMove(window, { clientX: 600, clientY: 500, pointerId: 7 });
    fireEvent.pointerUp(window, { clientX: 600, clientY: 500, pointerId: 7 });
    expect(screen.queryByTestId("canvas-drag-ghost")).toBeNull();
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(1));
    const nodes = ops.listItemNodes(doc);
    // Viewport {x:500, y:400, zoom:1}: screen (600,500) is world (100,100).
    expect([nodes[0]!.itemId, nodes[0]!.left, nodes[0]!.top]).toEqual([image.id, 100, 100]);
  });

  it.each(["Escape", "blur"])("%s cancels an Assets drag before release", async (cancel) => {
    const { doc } = renderHost(undefined, { trayOpen: true });
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, pointerId: 1, clientX: 100, clientY: 100, pointerType: "mouse" });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 700, clientY: 450, buttons: 1 });
    expect(screen.getByTestId("canvas-drag-ghost")).toBeTruthy();
    if (cancel === "Escape") fireEvent.keyDown(window, { key: "Escape" });
    else fireEvent.blur(window);
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 700, clientY: 450 });
    });
    expect(ops.listItemNodes(doc)).toHaveLength(0);
    expect(screen.queryByTestId("canvas-drag-ghost")).toBeNull();
  });

  it("removes the window listeners of a tray drag when the host unmounts mid-drag", async () => {
    const { unmount } = renderHost(undefined, { trayOpen: true });
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 9, pointerType: "mouse" });
    const off = vi.spyOn(window, "removeEventListener");
    unmount();
    const removed = off.mock.calls.map((c) => c[0]);
    expect(removed).toEqual(expect.arrayContaining(["pointermove", "pointerup", "pointercancel"]));
    off.mockRestore();
  });

  it("a press without movement places nothing", async () => {
    const { doc } = renderHost(undefined, { trayOpen: true });
    const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
    fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 3 });
    fireEvent.pointerUp(window, { clientX: 61, clientY: 60, pointerId: 3 });
    expect(ops.listItemNodes(doc)).toHaveLength(0);
  });

  it("Add places next to, never over, a node that covers the view centre", async () => {
    const doc = createCanvasDoc();
    place(doc, 200, 0); // 256x320 box at x 72..328: not over the view centre point (0,0), but over a card placed there
    renderHost(doc, { trayOpen: true });
    fireEvent.click(await screen.findByTestId(`canvas-tray-add-${image.id}`));
    await waitFor(() => expect(ops.listItemNodes(doc)).toHaveLength(2));
    const [a, b] = ops.listItemNodes(doc).map((n) => ({ l: n.left - n.width / 2, r: n.left + n.width / 2, t: n.top - n.height / 2, btm: n.top + n.height / 2 }));
    expect(a!.l < b!.r && a!.r > b!.l && a!.t < b!.btm && a!.btm > b!.t).toBe(false);
  });
});

describe("viewport and culling maths", () => {
  it("round-trips world and screen points and zooms about a fixed point", () => {
    const v = { x: 120, y: -40, zoom: 2.5 };
    const p = { x: 33, y: -7 };
    expect(screenToWorld(v, worldToScreen(v, p))).toEqual(p);
    const at = { x: 300, y: 200 };
    const z = zoomAt(v, 0.5, at);
    expect(worldToScreen(z, screenToWorld(v, at)).x).toBeCloseTo(at.x);
  });

  it("culls by viewport plus margin and picks LOD and tile size", () => {
    const doc = createCanvasDoc();
    place(doc, 0, 0);
    place(doc, 800, 0); // centre past the right edge, but its left edge (800 - 128) is inside the 200px margin
    place(doc, 900, 0); // left edge 772 is past 500 + 200: culled
    place(doc, 5000, 0);
    const shown = cullNodes(ops.listItemNodes(doc), { x: 500, y: 400, zoom: 1 }, SIZE);
    expect(shown.map((n) => n.left)).toEqual([0, 800]);
    expect(lodFor("sheet", 10)).toBe("dot");
    expect(lodFor("sheet", 500)).toBe("sheet");
    expect(lodFor("card", 500)).toBe("card");
    expect([tileSizeFor(100), tileSizeFor(300), tileSizeFor(400)]).toEqual(["small", "medium", "large"]);
    expect(fitViewport(null, SIZE)).toEqual({ x: 500, y: 400, zoom: 1 });
  });

  it("fits content to most of a phone screen (QA gap 11) and keeps the toolbar clear", () => {
    const phone = { width: 390, height: 844 };
    const r = { left: -600, top: -150, right: 600, bottom: 150 };
    const v = fitViewport(r, phone);
    const a = worldToScreen(v, { x: r.left, y: r.top });
    const b = worldToScreen(v, { x: r.right, y: r.bottom });
    expect((b.x - a.x) / phone.width).toBeGreaterThan(0.85);
    expect(a.x).toBeCloseTo(fitInsets(phone).left);
    expect(b.y).toBeLessThanOrEqual(phone.height - fitInsets(phone).bottom);
  });
});
