/**
 * Bug audit 2026-12-15, wave 3 (canvas-doc batch): CanvasHost findings. Each test names its finding id. Fixture ids and
 * titles are synthetic or from the schema fixtures.
 */
import { addText, createCanvasDoc, createFrame, frameChildren, groupNodes, listGroups, LOCAL, ops, pinLivePanel, replaceItemNode, SERVER, setLocked } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { moreTool } from "./more-tool";

const SIZE = { width: 1000, height: 800 };
type Doc = ReturnType<typeof createCanvasDoc>;


function renderHost(doc: Doc, zoom = 1) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return host;
}
const world = () => screen.getByTestId("canvas-world").style.transform;
const viewOf = () => {
  const m = /translate\((-?[\d.e+]+)px, (-?[\d.e+]+)px\) scale\(([\d.e+-]+)\)/.exec(world())!;
  return { x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) };
};

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("astra-canvas-r1-3: Explode after a replace during the item read", () => {
  it("writes no parts of the old item onto the replaced node", async () => {
    const kit = FIXTURES["design-kit"];
    // Kit A's read is held until the replace has landed; any other read is a 404.
    let answer: (r: Response) => void = () => undefined;
    vi.stubGlobal("fetch", vi.fn((url: unknown) =>
      String(url).endsWith(`/api/items/${kit.id}`) ? new Promise<Response>((r) => (answer = r)) : Promise.resolve(new Response("{}", { status: 404 }))));
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, cache: { title: kit.title, width: 1600, height: 1200 } }, LOCAL);
    renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(moreTool("canvas-tool-explode"));
    act(() => void replaceItemNode(doc, id, { itemId: "syn-kit-b", itemKind: "design-kit", cache: { title: "Syn kit B", cover: null, width: 1600, height: 1200 } }, SERVER));
    await act(async () => {
      answer(Response.json({ item: kit }));
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(ops.listItemNodes(doc).map((n) => n.part ?? null)).toEqual([null]);
    expect(ops.listItemNodes(doc)[0]!.parts ?? []).toEqual([]);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/item changed while loading/);
  });
});

describe("neon-canvas-r1-5: sideways wheel over a sheet's horizontal strip", () => {
  it("lets the strip scroll while it has room, and pans the canvas at its edge", () => {
    renderHost(createCanvasDoc());
    const sheet = document.createElement("div");
    sheet.dataset.lod = "sheet";
    const strip = document.createElement("ol");
    strip.style.overflowX = "auto";
    Object.defineProperties(strip, { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
    sheet.appendChild(strip);
    screen.getByTestId("canvas-host").appendChild(sheet);
    const wheel = (deltaX: number) => fireEvent.wheel(strip, { deltaX, deltaY: 2, cancelable: true });
    const before = world();
    // fireEvent returns false when the default (native scroll) was prevented.
    expect(wheel(91)).toBe(true);
    expect(world()).toBe(before);
    strip.scrollLeft = 200;
    expect(wheel(91)).toBe(false);
    expect(world()).not.toBe(before);
  });
});

describe("neon-canvas-r1-3: last member of an auto-fit group dragged into a frame", () => {
  it("puts the emptied group back where the gesture began", async () => {
    const img = FIXTURES.image;
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) =>
      String(url).includes(`/api/items/${img.id}`) ? Response.json({ item: img }) : new Response("{}", { status: 404 })));
    const doc = createCanvasDoc();
    const c = ops.placeItem(doc, { itemId: img.id, itemKind: "image", x: 0, y: 0, width: 100, height: 100, cache: { title: "Syn card" } }, LOCAL);
    groupNodes(doc, [c], "Syn group", LOCAL);
    const frame = createFrame(doc, { makeType: "ad", presetId: "custom", x: 400, y: 0, width: 300, height: 300, name: "Syn frame" }, LOCAL);
    const original = listGroups(doc)[0]!.bounds;
    const host = renderHost(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${c}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    for (const x of [600, 800, 900]) fireEvent.pointerMove(host, { clientX: x, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 900, clientY: 400, pointerId: 1 });
    await waitFor(() => expect(frameChildren(doc, frame).map((n) => n.id)).toEqual([c]));
    expect(listGroups(doc)[0]).toMatchObject({ bounds: original, memberIds: [] });
    // One undo takes the whole move back: the card leaves the frame, rejoins its group, and the bounds stay put.
    host.focus();
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    await waitFor(() => expect(frameChildren(doc, frame)).toEqual([]));
    expect(listGroups(doc)[0]).toMatchObject({ bounds: original, memberIds: [c] });
  });
});

describe("astra-canvas-r1-5 / neon-canvas-r1-4: Fit to content and pinned panels", () => {
  it("fits a canvas whose only content is a pinned panel", () => {
    const doc = createCanvasDoc();
    pinLivePanel(doc, { libraryId: "syn-lib", version: 1, source: "export default 1", targetIds: [], x: 6000, y: 3000, width: 400, height: 300 }, LOCAL);
    renderHost(doc);
    fireEvent.click(moreTool("canvas-tool-fit"));
    const v = viewOf();
    const sx = v.x + 6000 * v.zoom;
    const sy = v.y + 3000 * v.zoom;
    expect(sx).toBeGreaterThan(0);
    expect(sx).toBeLessThan(SIZE.width);
    expect(sy).toBeGreaterThan(0);
    expect(sy).toBeLessThan(SIZE.height);
  });
});

describe("opus-canvas-r3-0: a peer locks a frame text layer while it is edited", () => {
  it("keeps the editor and its draft, and says why", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    renderHost(doc, 0.25);
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
    const editor = screen.getByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Draft" } });
    act(() => setLocked(doc, [text], true, SERVER));
    fireEvent.keyDown(screen.getByTestId(`maker-text-editor-${text}`), { key: "Enter", ctrlKey: true });
    const still = screen.queryByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement | null;
    expect(still?.value ?? "editor closed, draft lost").toBe("Draft");
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/locked/i);
    expect((doc.getMap("artboards").get(text) as Y.Map<unknown>).get("text")).toBe("Before");
  });

  it("with nothing typed, a press on another node closes the locked editor and selects that node", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    const other = addText(doc, { frameId: frame, text: "Other", x: 100, y: 400, width: 480, height: 110 }, LOCAL);
    renderHost(doc, 0.25);
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
    expect(screen.getByTestId(`maker-text-editor-${text}`)).toBeTruthy();
    act(() => setLocked(doc, [text], true, SERVER));
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${other}`), { button: 0, clientX: 520, clientY: 520, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    expect(screen.queryByTestId(`maker-text-editor-${text}`)).toBeNull();
    const nameOf = (id: string) => String((doc.getMap("artboards").get(id) as Y.Map<unknown>).get("name"));
    expect(screen.getByTestId("maker-inspector-title").textContent).toContain(nameOf(other));
  });

  it("keeps the editor and its draft when another node is pressed (Astra review BLOCK 1)", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    const other = addText(doc, { frameId: frame, text: "Other", x: 100, y: 400, width: 480, height: 110 }, LOCAL);
    renderHost(doc, 0.25);
    fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
    const editor = screen.getByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Draft" } });
    act(() => setLocked(doc, [text], true, SERVER));
    fireEvent.pointerDown(screen.getByTestId(`maker-node-${other}`), { button: 0, clientX: 520, clientY: 520, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const still = screen.queryByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement | null;
    expect(still?.value ?? "editor closed, draft lost").toBe("Draft");
    expect(document.activeElement).toBe(still);
    expect(screen.getByTestId("canvas-error").textContent).toMatch(/locked/i);
    expect((doc.getMap("artboards").get(text) as Y.Map<unknown>).get("text")).toBe("Before");
  });
});
