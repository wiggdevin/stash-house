/**
 * Canvas audit W06: a tray tile dropped on a frame waits for its item read. A peer deletes the frame before the read
 * answers. The drop used to vanish with no word; now the item lands as a loose card at the drop point (as a desktop
 * file drop does), in one undo step, and the notice says the frame was deleted.
 */
import { createCanvasDoc, createFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as Y from "yjs";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { summaryFromItem } from "@/canvas/summary";

const SIZE = { width: 1000, height: 800 };
const image = summaryFromItem(FIXTURES.image);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

it("a tray drop whose frame a peer deletes during the read lands loose at the drop point and says so", async () => {
  let answer!: () => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.startsWith("/api/items?")) return Response.json({ items: [image], pageInfo: { nextCursor: null, total: 1 } });
      if (url.startsWith(`/api/items/${image.id}`)) return new Promise<Response>((done) => (answer = () => done(Response.json({ item: FIXTURES.image }))));
      return new Response("{}", { status: 404 });
    }),
  );
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} trayOpen />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });

  const tile = await screen.findByTestId(`canvas-tray-item-${image.id}`);
  fireEvent.pointerDown(tile, { button: 0, clientX: 60, clientY: 60, pointerId: 7, pointerType: "mouse" });
  fireEvent.pointerMove(window, { clientX: 300, clientY: 200, pointerId: 7 });
  fireEvent.pointerMove(window, { clientX: 560, clientY: 450, pointerId: 7 });
  fireEvent.pointerUp(window, { clientX: 560, clientY: 450, pointerId: 7 });
  await waitFor(() => expect(answer).toBeTypeOf("function"));

  // A peer deletes the frame while the read is in flight.
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  ops.deleteNodes(peer, [frameId], LOCAL);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), "server");
  answer();

  await waitFor(() => expect(ops.listItemNodes(doc).map((n) => n.itemId)).toEqual([image.id]));
  const card = ops.listItemNodes(doc)[0]!;
  // Loose (no frame), centred on the drop point: screen (560, 450) is world (60, 50) at this view.
  expect(card.parentId ?? null).toBeNull();
  expect([card.left, card.top]).toEqual([60, 50]);
  expect(screen.getByTestId("canvas-error").textContent).toMatch(/frame was deleted/i);
  // One undo step takes the card away again.
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(ops.listItemNodes(doc)).toEqual([]);
});
