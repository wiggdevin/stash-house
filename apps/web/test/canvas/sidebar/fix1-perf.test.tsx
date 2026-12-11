/**
 * W2-4a fix batch 1, W4: on a 3,000-card canvas with Layers open, a geometry-only Yjs transaction (a card moved) and a
 * viewport pan build the tree 0 times and re-render 0 rows (counted, not timed). A name change still rebuilds.
 */
import { createCanvasDoc, LOCAL, moveBy, ops, setVisible } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

const count = vi.hoisted(() => ({ builds: 0, rows: 0 }));
vi.mock("@/canvas/sidebar/layer-tree", async (orig) => {
  const real = await orig<typeof import("@/canvas/sidebar/layer-tree")>();
  return {
    ...real,
    buildLayerRows: (input: Parameters<typeof real.buildLayerRows>[0]) => {
      count.builds++;
      return real.buildLayerRows(input);
    },
  };
});
// Each card row draws one RectangleHorizontal icon: its render count is the card rows' render count.
vi.mock("lucide-react", async (orig) => {
  const real = await orig<typeof import("lucide-react")>();
  const Icon = real.RectangleHorizontal;
  return {
    ...real,
    RectangleHorizontal: (p: ComponentProps<typeof Icon>) => {
      count.rows++;
      return <Icon {...p} />;
    },
  };
});

const N = 3000;

function renderBig() {
  localStorage.setItem("stash.canvas.sidebar", JSON.stringify({ open: true, tab: "layers", pinned: true }));
  const doc = createCanvasDoc();
  const ids: string[] = [];
  doc.transact(() => {
    for (let i = 0; i < N; i++)
      ids.push(ops.placeItem(doc, { itemId: `i${i}`, itemKind: "image", x: (i % 60) * 300, y: Math.floor(i / 60) * 400, cache: { title: `Card ${i}`, width: 200, height: 250 } }, LOCAL));
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1440, height: 900 }} initialViewport={{ x: 720, y: 450, zoom: 0.2 }} />
    </QueryClientProvider>,
  );
  return { doc, ids };
}

beforeEach(() => {
  localStorage.clear();
  count.builds = 0;
  count.rows = 0;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], boards: [] }), { status: 200 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// A 3,000-card render takes about 2s alone; under the full parallel run it passed the 5s default.
describe("W4: Layers on a 3,000-card canvas", { timeout: 30_000 }, () => {
  it("a geometry-only transaction and a pan: 0 tree builds, 0 row re-renders", () => {
    const { doc, ids } = renderBig();
    expect(screen.getAllByRole("button", { name: /^Card Card / }).length).toBe(N);
    const built = count.builds;
    const rows = count.rows;
    expect(built).toBeGreaterThan(0);
    expect(rows).toBeGreaterThanOrEqual(N);

    // A card moved: one Yjs transaction that changes geometry only.
    act(() => moveBy(doc, [ids[5]!], 40, 20, LOCAL));
    expect(count.builds - built).toBe(0);
    expect(count.rows - rows).toBe(0);

    // A pan (wheel without a modifier scrolls the view).
    fireEvent.wheel(screen.getByTestId("canvas-host"), { clientX: 900, clientY: 400, deltaX: 120, deltaY: 80 });
    expect(screen.getByTestId("canvas-world").style.transform).not.toBe("translate(720px, 450px) scale(0.2)");
    expect(count.builds - built).toBe(0);
    expect(count.rows - rows).toBe(0);
  });

  it("a row field change (a hidden card) still rebuilds, and only that row re-renders", () => {
    const { doc, ids } = renderBig();
    const built = count.builds;
    const rows = count.rows;
    act(() => setVisible(doc, [ids[7]!], false, LOCAL));
    expect(count.builds - built).toBe(1);
    expect(count.rows - rows).toBe(1);
    expect(screen.getByRole("button", { name: "Card Card 7, hidden" })).toBeTruthy();
  });

  it("the sections observer runs only while Layers shows", () => {
    localStorage.setItem("stash.canvas.sidebar", JSON.stringify({ open: true, tab: "assets", pinned: true }));
    const doc = createCanvasDoc();
    const map = doc.getMap("sections");
    const on = vi.spyOn(map, "observeDeep");
    const off = vi.spyOn(map, "unobserveDeep");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1440, height: 900 }} />
      </QueryClientProvider>,
    );
    const mine = () => on.mock.calls.length - off.mock.calls.length;
    const base = mine();
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-layers"));
    expect(mine()).toBe(base + 1);
    fireEvent.click(screen.getByTestId("canvas-sidebar-tab-assets"));
    expect(mine()).toBe(base);
  });
});
