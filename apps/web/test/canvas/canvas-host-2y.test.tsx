/** Canvas host fixes from the wave 2 design review (design/2y). */
import { createCanvasDoc } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

function renderHost(doc = createCanvasDoc()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("canvas host (design/2y)", () => {
  it("BLOCK 4: clips instead of hiding overflow, so focusing a control low in a panel cannot scroll the host", () => {
    renderHost();
    const cls = screen.getByTestId("canvas-host").className.split(/\s+/);
    expect(cls).toContain("overflow-clip");
    expect(cls).not.toContain("overflow-hidden");
  });
});
