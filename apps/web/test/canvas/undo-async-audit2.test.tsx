/**
 * Audit 2026-12-15 (CanvasHost.tsx:413): an Undo of a frame membership step first reads its items from the server. A
 * write the person makes during that read (here: New note) pushes a new undo step. When the read returns, the Undo must
 * take the step it inspected or nothing, never the newer step that is now on top.
 */
import { createCanvasDoc, createFrame, frameChildren, listCards, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1000, height: 800 };
let holding = false;
let openRead!: () => void;
let reads = 0;

beforeEach(() => {
  holding = false;
  reads = 0;
  const gate = new Promise<void>((r) => (openRead = r));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === `/api/items/${FIXTURES.image.id}`) {
        reads++;
        if (holding) await gate;
        return Response.json({ item: FIXTURES.image });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

it("a New note made while a membership Undo reads its items is not undone in its place", async () => {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL);
  const card = ops.placeItem(doc, { itemId: FIXTURES.image.id, itemKind: "image", x: -750, y: 0, cache: { title: "move me", width: 200, height: 200 } }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 0.5 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  // Move the card into the frame: a membership step.
  fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 125, clientY: 400, pointerId: 1 });
  fireEvent.pointerMove(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
  fireEvent.pointerUp(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
  await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
  await act(async () => {});

  // Undo starts its read and waits; a New note goes in meanwhile.
  holding = true;
  const before = reads;
  host.focus();
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  await waitFor(() => expect(reads).toBeGreaterThan(before));
  fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
  fireEvent.click(screen.getByTestId("canvas-tool-add-note"));
  expect(listCards(doc)).toHaveLength(1);

  await act(async () => openRead());
  await act(async () => {});
  // The note stays, and so does the membership: that undo was not the newest step any more, so it did nothing.
  expect(listCards(doc)).toHaveLength(1);
  expect(frameChildren(doc, frame)).toHaveLength(1);
  expect(screen.getByTestId("canvas-error").textContent).toMatch(/Undo/);
  // The next Undo takes the note, the one after it the membership.
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(listCards(doc)).toHaveLength(0);
  holding = false;
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(0));
});
