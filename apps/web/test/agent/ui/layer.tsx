import { createCanvasDoc } from "@stash/doc";
import type { CanvasItemNode } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";

export function node(id: string, over: Partial<CanvasItemNode> = {}): CanvasItemNode {
  return {
    id,
    type: "item",
    name: id,
    orderIndex: "a0",
    parentId: null,
    left: 0,
    top: 0,
    width: 200,
    height: 250,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    visible: true,
    locked: false,
    itemId: `item-${id}`,
    itemKind: "image",
    part: null,
    display: "card",
    cache: { title: `Title ${id}`, cover: "/media/x.png", width: 400, height: 500 },
    ...over,
  };
}

export function renderLayer(props: Partial<Parameters<typeof CanvasAgentLayer>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const all = {
    canvasId: "main",
    doc: createCanvasDoc(),
    selectedNodeIds: [] as string[],
    nodes: [] as CanvasItemNode[],
    viewport: { x: 640, y: 400, zoom: 1 },
    ...props,
  };
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasAgentLayer {...all} />
    </QueryClientProvider>,
  );
  return { ...utils, client };
}

/** Dock v2 merged the prompt bar into the dock: open the capsule, then switch the composer to Make. */
export function openMake() {
  fireEvent.click(screen.getByTestId("agent-dock-toggle"));
  fireEvent.click(screen.getByTestId("agent-mode-make"));
}
