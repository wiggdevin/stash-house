/**
 * C2 item 5: the two host writes that bypassed the held-drag guard. A sheet's view control (here a recipe's Next step)
 * used during a held move joined the move's undo step. A frame text edit committed by the blur after a resize press
 * joined the resize, so Escape took the typed text back with the resize.
 */
import { addText, createCanvasDoc, createFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

const SIZE = { width: 1000, height: 800 };
const HELD = "did nothing while a drag was held. Try again.";

function renderHost(doc: ReturnType<typeof createCanvasDoc>, zoom = 1) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return host;
}

beforeEach(() => {
  const recipe = FIXTURES.recipe;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === `/api/items/${recipe.id}` ? Response.json({ item: recipe }) : new Response("{}", { status: 404 }))));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("a sheet's view control during a held move writes nothing and says so", async () => {
  const doc = createCanvasDoc();
  const sheet = ops.placeItem(doc, { itemId: FIXTURES.recipe.id, itemKind: "recipe", x: -250, y: 0, width: 400, height: 300, display: "sheet", cache: { title: "Recipe" } }, LOCAL);
  const card = ops.placeItem(doc, { itemId: "other", itemKind: "image", x: 250, y: 0, width: 200, height: 200, cache: { title: "Card" } }, LOCAL);
  const host = renderHost(doc);
  const next = await screen.findByTestId("recipe-step-next");
  fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 750, clientY: 400, pointerId: 1 });
  for (const x of [770, 810]) fireEvent.pointerMove(host, { clientX: x, clientY: 400, pointerId: 1 });
  fireEvent.click(next);
  expect(screen.queryByTestId("canvas-error")?.textContent).toBe(`View ${HELD}`);
  fireEvent.pointerUp(host, { clientX: 810, clientY: 400, pointerId: 1 });
  const view = ops.listItemNodes(doc).find((n) => n.id === sheet) as unknown as Record<string, unknown>;
  expect(view.viewStep).toBeUndefined();
});

it("a frame text edit is saved before a press on another layer starts its move, so Escape keeps the text", () => {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const text = addText(doc, { frameId: frame, text: "Hello", x: 100, y: 100, width: 600, height: 120, style: { fontSize: 96 } }, LOCAL);
  const other = addText(doc, { frameId: frame, text: "Other", x: 100, y: 600, width: 600, height: 120, style: { fontSize: 96 } }, LOCAL);
  const host = renderHost(doc, 0.25);
  fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
  const editor = screen.getByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement;
  expect(document.activeElement).toBe(editor);
  fireEvent.change(editor, { target: { value: "Summer" } });
  const box = () => (doc.getMap("artboards").get(other) as { get(k: string): unknown }).get("top");
  const top = box();
  fireEvent.pointerDown(screen.getByTestId(`maker-node-${other}`), { button: 0, clientX: 600, clientY: 600, pointerId: 1 });
  // The browser's own blur comes after the press (jsdom moves no focus on a synthetic press), if the editor is still there.
  if (editor.isConnected) fireEvent.blur(editor);
  for (const y of [620, 660]) fireEvent.pointerMove(host, { clientX: 600, clientY: y, pointerId: 1 });
  fireEvent.keyDown(window, { key: "Escape" });
  expect((doc.getMap("artboards").get(text) as { get(k: string): unknown }).get("text")).toBe("Summer");
  expect(box()).toBe(top);
});

it("typing in a sheet field stays one undo step, as before the per-action steps", async () => {
  const link = FIXTURES.link;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === `/api/items/${link.id}` ? Response.json({ item: link }) : new Response("{}", { status: 404 }))));
  const doc = createCanvasDoc();
  const sheet = ops.placeItem(doc, { itemId: link.id, itemKind: "link", x: 0, y: 0, width: 400, height: 400, display: "sheet", cache: { title: "Link" } }, LOCAL);
  const host = renderHost(doc);
  const title = await screen.findByTestId("link-view-title");
  for (const value of ["N", "Ne", "New"]) fireEvent.change(title, { target: { value } });
  const viewTitle = () => (ops.listItemNodes(doc).find((n) => n.id === sheet) as unknown as Record<string, unknown>).viewTitle;
  expect(viewTitle()).toBe("New");
  fireEvent.keyDown(host, { key: "z", metaKey: true });
  expect(viewTitle()).toBeUndefined();
});
