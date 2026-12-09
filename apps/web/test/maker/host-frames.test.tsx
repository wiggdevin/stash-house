/** The canvas host must survive a doc that already holds maker frames and native nodes (before Maker-A draws them). */
import { LOCAL, addText, createCanvasDoc, createFrame, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CanvasHost with maker nodes", () => {
  it("renders item nodes next to a frame with text without throwing", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    addText(doc, { frameId: f, width: 400, height: 80, text: "Hello" }, LOCAL);
    ops.placeItem(doc, { itemId: "item-1", itemKind: "image", x: 2000, y: 0, cache: { title: "One", width: 400, height: 500 } }, LOCAL);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 0.2 }} />
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("Canvas test")).toBeTruthy();
  });
});
