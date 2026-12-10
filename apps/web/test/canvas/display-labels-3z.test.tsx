/**
 * 3z WARN 12: no developer vocabulary on creative surfaces. Engine slot layers keep their stored names
 * ("sb.still", "app.statusbar.*") but the Inspector shows plain names; tool lines say "layers", not "nodes";
 * motion fields and storyboard actions use plain words.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addShape, createCanvasDoc, createFrame, frameChildren, LOCAL } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { summarize } from "@/agent-server/runner";
import { TOOL_LABELS } from "@/agent-ui/thread";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const src = (f: string) => readFileSync(join(__dirname, "../../src", f), "utf8");

describe("3z WARN 12: display names, stored ids unchanged", () => {
  it("the layers list shows Still image and Status bar names; the stored names stay", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "app-screen", width: 390, height: 844, x: 0, y: 0, name: "Cart" }, LOCAL);
    const still = addShape(doc, { frameId: frame, shape: "rect", x: 0, y: 0, width: 10, height: 10, name: "sb.still" }, LOCAL);
    addShape(doc, { frameId: frame, shape: "rect", x: 0, y: 0, width: 10, height: 10, name: "app.statusbar.signal-4" }, LOCAL);
    addShape(doc, { frameId: frame, shape: "rect", x: 0, y: 0, width: 10, height: 10, name: "app.statusbar.battery-level" }, LOCAL);
    const view = { width: 1440, height: 900 };
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={view} initialViewport={{ x: 720, y: 450, zoom: 0.2 }} />
      </QueryClientProvider>,
    );
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    const list = await waitFor(() => screen.getByTestId("maker-layers"));
    expect(list.textContent).toContain("Still image");
    expect(list.textContent).toContain("Status bar · Signal bar 4");
    expect(list.textContent).toContain("Status bar · Battery level");
    expect(list.textContent).not.toMatch(/sb\.still|app\.statusbar/);
    expect(frameChildren(doc, frame).find((k) => k.id === still)?.name).toBe("sb.still");
  });

  it("tool lines and summaries say layers, not nodes", () => {
    expect(TOOL_LABELS.animate_nodes).toBe("Animate layers");
    expect(Object.values(TOOL_LABELS).join(" ")).not.toMatch(/\bnodes\b/);
    expect(summarize("get_canvas", JSON.stringify({ nodes: [1, 2, 3], sections: [] }))).toBe("0 frames, 3 items, 0 sections");
    expect(summarize("get_selection", JSON.stringify({ selectedNodes: [1], items: [1] }))).not.toMatch(/nodes/);
  });

  it("motion fields and storyboard actions use plain words", () => {
    const motion = src("genui/lib/motion/parts.tsx");
    expect(motion).not.toMatch(/"Expo out"|"Move X"|"Move Y"/);
    expect(motion).toContain('"Fast ease-out"');
    const sb = src("maker/panels/storyboard.tsx");
    expect(sb).toContain('"Export MP4"');
    expect(sb).toContain(">Transition in<");
  });
});
