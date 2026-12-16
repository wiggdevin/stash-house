/** Audit 2026-12-15 wave 3 (opus-maker-rest-r2-1): selecting another board frame starts the board panel fresh. */
import { LOCAL, addShape, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Panel } from "@/maker/panels/board";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("board panel on another frame", () => {
  it("does not keep frame A's note under frame B", () => {
    vi.stubGlobal("fetch", async () => Response.json({ items: [], pageInfo: { nextCursor: null, total: 0 } }));
    const doc = createCanvasDoc();
    const a = createFrame(doc, { makeType: "board", width: 800, height: 600, x: 0, y: 0, name: "A" }, LOCAL);
    const b = createFrame(doc, { makeType: "board", width: 800, height: 600, x: 2000, y: 0, name: "B" }, LOCAL);
    for (const f of [a, b]) addShape(doc, { frameId: f, x: 10, y: 10, width: 50, height: 50, shape: "rect" }, LOCAL);
    const BoardPanel = Panel!;
    const qc = new QueryClient();
    const view = (id: string) => (
      <QueryClientProvider client={qc}>
        <BoardPanel canvasId="c-board" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} />
      </QueryClientProvider>
    );
    const r = render(view(a));
    fireEvent.click(screen.getByTestId("maker-board-layout-grid"));
    expect(screen.getByTestId("maker-board-note").textContent).toMatch(/Grid: 1 layer placed/);
    r.rerender(view(b));
    expect(screen.queryByTestId("maker-board-note")).toBeNull();
  });
});
