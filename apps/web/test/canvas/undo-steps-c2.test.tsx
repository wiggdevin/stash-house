/**
 * Canvas audit W05: two quick standalone edits each get their own undo step. Y.UndoManager merges writes less than
 * 500 ms apart, so a Delete right after a Delete (or a Duplicate right after a Duplicate) used to undo as one.
 */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1000, height: 800 };

function renderHost(doc = createCanvasDoc()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return host;
}
const place = (doc: ReturnType<typeof createCanvasDoc>, x: number) =>
  ops.placeItem(doc, { itemId: `item-${x}`, itemKind: "image", x, y: 0, width: 100, height: 100, cache: { title: `At ${x}` } }, LOCAL);
/** Click a node (press and release without moving): it becomes the selection. */
function select(host: HTMLElement, id: string, clientX: number) {
  fireEvent.pointerDown(screen.getByTestId(`canvas-node-${id}`), { button: 0, clientX, clientY: 400, pointerId: 1 });
  fireEvent.pointerUp(host, { clientX, clientY: 400, pointerId: 1 });
}
const lefts = (doc: ReturnType<typeof createCanvasDoc>) => ops.listItemNodes(doc).map((n) => n.left).sort((a, b) => a - b);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

it("two quick Deletes undo one at a time", () => {
  const doc = createCanvasDoc();
  const a = place(doc, -300);
  const b = place(doc, 300);
  const host = renderHost(doc);
  // Keyboard selection (Enter on a focused card): no press in between that would close the step by itself.
  fireEvent.keyDown(screen.getByTestId(`canvas-node-${a}`), { key: "Enter" });
  fireEvent.keyDown(host, { key: "Delete" });
  fireEvent.keyDown(screen.getByTestId(`canvas-node-${b}`), { key: "Enter" });
  fireEvent.keyDown(host, { key: "Delete" });
  expect(lefts(doc)).toEqual([]);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(lefts(doc)).toEqual([300]);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(lefts(doc)).toEqual([-300, 300]);
});

it("two quick Duplicates undo one at a time", () => {
  const doc = createCanvasDoc();
  const a = place(doc, 0);
  const host = renderHost(doc);
  select(host, a, 500);
  fireEvent.keyDown(host, { key: "d", metaKey: true });
  fireEvent.keyDown(host, { key: "d", metaKey: true });
  expect(ops.listItemNodes(doc)).toHaveLength(3);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(ops.listItemNodes(doc)).toHaveLength(2);
});

it("a New note right after a Delete is its own step", () => {
  const doc = createCanvasDoc();
  const a = place(doc, 0);
  const host = renderHost(doc);
  select(host, a, 500);
  fireEvent.keyDown(host, { key: "Delete" });
  fireEvent.click(screen.getByTestId("canvas-tool-new-frame"));
  fireEvent.click(screen.getByTestId("canvas-tool-add-note"));
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  // The note is gone; the deleted card is still deleted.
  expect(ops.listItemNodes(doc)).toHaveLength(0);
  expect(doc.getMap("artboards").size).toBe(0);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(lefts(doc)).toEqual([0]);
});

it("a held arrow key's repeats stay one step", () => {
  const doc = createCanvasDoc();
  const a = place(doc, 0);
  const host = renderHost(doc);
  select(host, a, 500);
  fireEvent.keyDown(host, { key: "ArrowRight" });
  fireEvent.keyDown(host, { key: "ArrowRight", repeat: true });
  fireEvent.keyDown(host, { key: "ArrowRight", repeat: true });
  fireEvent.keyDown(host, { key: "ArrowRight" });
  expect(lefts(doc)).toEqual([40]);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(lefts(doc)).toEqual([30]);
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(lefts(doc)).toEqual([0]);
});
