/**
 * Dock intent decision 2 (amendment 2026-12-08, Neon audit D6): a mock result on the canvas is labelled as a placeholder.
 * Its item is saved, so the node shows no "missing" badge; a real image gets no placeholder label.
 */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { FIXTURES } from "@stash/schema/fixtures";
import type { CanvasItemNode } from "@stash/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasNode } from "@/canvas/CanvasNode";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function nodeFor(itemId: string): CanvasItemNode {
  const doc = createCanvasDoc();
  const id = ops.placeItem(doc, { itemId, itemKind: "image", x: 0, y: 0, cache: { title: "A red chair", width: 400, height: 500 } }, LOCAL);
  return ops.listItemNodes(doc).find((n) => n.id === id)!;
}

function show(node: CanvasItemNode, provider: "mock" | "higgsfield") {
  const item = {
    ...FIXTURES.image,
    id: node.itemId,
    title: provider === "mock" ? "Placeholder: A red chair" : "A red chair",
    provenance: { ...FIXTURES.image.provenance, generation: { jobId: "g_1", mode: "generate", provider, model: "m", prompt: "a red chair", sourceItemIds: [] } },
  };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ item })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasNode node={node} zoom={1} selected={false} onPointerDown={() => {}} onResizeDown={() => {}} onViewChange={() => {}} />
    </QueryClientProvider>,
  );
}

describe("a mock result on the canvas (decision 2)", () => {
  it("shows a placeholder label and no missing badge", async () => {
    const node = nodeFor("item-mock-1");
    show(node, "mock");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-placeholder-${node.id}`).textContent).toBe("placeholder"));
    expect(screen.queryByTestId(`canvas-node-missing-${node.id}`)).toBeNull();
  });

  it("a real generated image has no placeholder label", async () => {
    const node = nodeFor("item-real-1");
    show(node, "higgsfield");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-${node.id}`)).toBeTruthy());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId(`canvas-node-placeholder-${node.id}`)).toBeNull();
  });
});
