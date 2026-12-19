import type { LivePanelNode as LivePanel, MakerNode } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type * as Y from "yjs";
import { vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { PanelCanvas } from "@/genui/host";
import { LivePanelNode } from "@/genui/canvas/LivePanelNode";

export const rect = (w: number, h: number) => () => ({ left: 0, top: 0, right: w, bottom: h, width: w, height: h, x: 0, y: 0, toJSON: () => ({}) });

export function stubNotFoundFetch() {
  const spy = vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
  vi.stubGlobal("fetch", spy);
  return spy;
}

export const inCanvas = (doc: Y.Doc | null, ui: ReactNode, opts: { frameId?: string | null; canvasId?: string; focusNodes?: (ids: readonly string[]) => void } = {}) =>
  render(<PanelCanvas.Provider value={{ doc, frameId: opts.frameId ?? null, canvasId: opts.canvasId ?? "main", focusNodes: opts.focusNodes }}>{ui}</PanelCanvas.Provider>);

export const mountLivePanel = (doc: Y.Doc, panel: LivePanel, opts: { frames?: ReadonlyMap<string, MakerNode>; canvasId?: string; focusNodes?: (ids: readonly string[]) => void } = {}) =>
  render(<LivePanelNode doc={doc} panel={panel} frames={opts.frames ?? new Map()} canvasId={opts.canvasId} focusNodes={opts.focusNodes} zoom={1} selected={false} handles onPointerDown={() => {}} onResizeDown={() => {}} />);

export function renderCanvasHost(doc: Y.Doc, zoom = 0.5, size = { width: 1200, height: 800 }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(<QueryClientProvider client={client}><CanvasHost canvasId="test" doc={doc} viewportSize={size} initialViewport={{ x: size.width / 2, y: size.height / 2, zoom }} /></QueryClientProvider>);
  screen.getByTestId("canvas-host").getBoundingClientRect = rect(size.width, size.height);
  return { ...utils, doc };
}
