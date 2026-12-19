import { createCanvasDoc, LOCAL, moveBy, ops, rename, setVisible, topLevel } from "@stash/doc";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHost, storeSidebar } from "./harness";

const count = vi.hoisted(() => ({ builds: 0, rows: 0 }));
vi.mock("@/canvas/sidebar/layer-tree", async (orig) => {
  const real = await orig<typeof import("@/canvas/sidebar/layer-tree")>();
  return { ...real, buildLayerRows: (input: Parameters<typeof real.buildLayerRows>[0]) => { count.builds++; return real.buildLayerRows(input); } };
});
vi.mock("lucide-react", async (orig) => {
  const real = await orig<typeof import("lucide-react")>();
  const Icon = real.RectangleHorizontal;
  return { ...real, RectangleHorizontal: (p: ComponentProps<typeof Icon>) => { count.rows++; return <Icon {...p} />; } };
});

const N = 3000;
function renderBig(n = N) {
  storeSidebar({ open: true, tab: "layers", pinned: true });
  const doc = createCanvasDoc();
  const ids: string[] = [];
  doc.transact(() => {
    for (let i = 0; i < n; i++)
      ids.push(ops.placeItem(doc, { itemId: `i${i}`, itemKind: "image", x: (i % 60) * 300, y: Math.floor(i / 60) * 400, cache: { title: `Card ${i}`, width: 200, height: 250 } }, LOCAL));
  });
  renderHost(1440, doc, { height: 900, chat: false, initialViewport: { x: 720, y: 450, zoom: 0.2 } });
  return { doc, ids };
}

beforeEach(() => { localStorage.clear(); count.builds = 0; count.rows = 0; vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], boards: [] }), { status: 200 }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Layers perf & minimal updates", { timeout: 30_000 }, () => {
  it("3,000 cards: 0 builds/renders on move & pan; 1 build & 1 row re-render on visibility change", () => {
    const { doc, ids } = renderBig();
    expect(screen.getAllByRole("button", { name: /^Card Card / }).length).toBe(N);
    const [built, rows] = [count.builds, count.rows];
    expect(built > 0 && rows >= N).toBe(true);
    act(() => moveBy(doc, [ids[5]!], 40, 20, LOCAL));
    expect([count.builds - built, count.rows - rows]).toEqual([0, 0]);
    fireEvent.wheel(screen.getByTestId("canvas-host"), { clientX: 900, clientY: 400, deltaX: 120, deltaY: 80 });
    expect(screen.getByTestId("canvas-world").style.transform).not.toBe("translate(720px, 450px) scale(0.2)");
    expect([count.builds - built, count.rows - rows]).toEqual([0, 0]);
    act(() => setVisible(doc, [ids[7]!], false, LOCAL));
    expect([count.builds - built, count.rows - rows]).toEqual([1, 1]);
    expect(screen.getByRole("button", { name: "Card Card 7, hidden" })).toBeTruthy();
  });

  it("600 cards: rename builds once & re-renders 1 row; back-to-front move is 1 update & 1 undo", () => {
    const { doc, ids } = renderBig(600);
    let [built, rows] = [count.builds, count.rows];
    act(() => rename(doc, ids[9]!, "Peer name", LOCAL));
    expect([count.builds - built, count.rows - rows]).toEqual([1, 1]);
    const row = screen.getByTestId(`canvas-layer-row-${ids[11]}`);
    [built, rows] = [count.builds, count.rows];
    row.focus(); fireEvent.keyDown(row, { key: "F2" });
    expect([count.builds - built, count.rows - rows]).toEqual([0, 1]);
    const input = screen.getByTestId<HTMLInputElement>(`canvas-layer-rename-${ids[11]}`);
    fireEvent.change(input, { target: { value: "Typed name" } });
    [built, rows] = [count.builds, count.rows];
    fireEvent.keyDown(input, { key: "Enter" });
    expect([count.builds - built, count.rows - rows]).toEqual([1, 1]);
    expect(screen.getByRole("button", { name: "Card Typed name" })).toBeTruthy();

    const back = ids[0]!;
    let updates = 0;
    doc.on("update", () => updates++);
    screen.getByTestId(`canvas-layer-row-${back}`).focus();
    fireEvent.keyDown(screen.getByTestId(`canvas-layer-row-${back}`), { key: "]", ctrlKey: true });
    expect([updates, topLevel(doc).map((n) => n.id).at(-1)]).toEqual([1, back]);
    fireEvent.keyDown(screen.getByTestId(`canvas-layer-row-${back}`), { key: "z", ctrlKey: true });
    expect(topLevel(doc).map((n) => n.id)[0]).toBe(back);
  });

  it("sections observer runs only while Layers tab is active", () => {
    storeSidebar({ open: true, tab: "assets", pinned: true });
    const doc = createCanvasDoc();
    const map = doc.getMap("sections");
    const [on, off] = [vi.spyOn(map, "observeDeep"), vi.spyOn(map, "unobserveDeep")];
    renderHost(1440, doc, { height: 900, chat: false });
    const mine = () => on.mock.calls.length - off.mock.calls.length;
    const base = mine();
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers"));
    expect(mine()).toBe(base + 1);
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-assets"));
    expect(mine()).toBe(base);
  });
});
