/**
 * C2 review BLOCK 2: with a card move held, keyboard Enter opened a frame text layer for editing, and Ctrl+Enter
 * closed the editor before the host refused the write: the draft was lost. Edit entry is now refused while a gesture
 * is held, and a refused commit leaves the editor open with its draft.
 */
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { FrameLayer } from "@/maker-canvas/FrameLayer";

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 }))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

function setup() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const text = addText(doc, { frameId: frame, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
  const card = ops.placeItem(doc, { itemId: "other", itemKind: "image", x: 200, y: 0, width: 100, height: 100 }, LOCAL);
  const size = { width: 1000, height: 800 };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={size} initialViewport={{ x: 500, y: 400, zoom: 0.25 }} trayOpen={false} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, x: 0, y: 0, toJSON: () => ({}) });
  const hold = () => {
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${card}`), { button: 0, clientX: 550, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 600, clientY: 400, pointerId: 1 });
  };
  const release = () => fireEvent.pointerUp(host, { clientX: 600, clientY: 400, pointerId: 1 });
  const textOf = () => (doc.getMap("artboards").get(text) as Y.Map<unknown>).get("text");
  return { text, hold, release, textOf };
}

it("keyboard editing of a frame text layer does not start during a held move, and says why", () => {
  const { text, hold, release, textOf } = setup();
  hold();
  const layer = screen.getByTestId(`maker-node-${text}`);
  layer.focus();
  fireEvent.keyDown(layer, { key: "Enter" });
  fireEvent.keyDown(layer, { key: "Enter" });
  expect(screen.queryByTestId(`maker-text-editor-${text}`)).toBeNull();
  expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Text did nothing while a drag was held/);
  release();
  expect(textOf()).toBe("Before");
});

it("a double-click on a frame text layer during a held move opens no editor either", () => {
  const { text, hold } = setup();
  hold();
  fireEvent.doubleClick(screen.getByTestId(`maker-node-${text}`));
  expect(screen.queryByTestId(`maker-text-editor-${text}`)).toBeNull();
  expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Text did nothing while a drag was held/);
});

/**
 * In the host a press or pinch saves an open editor before its gesture starts, so a refused commit is a fallback.
 * The editor's side of it: a refused commit (false) keeps the editor and its draft, and a later accepted one saves.
 */
it("a text editor whose commit the host refuses stays open with its draft", () => {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
  const text = addText(doc, { frameId: frame, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
  let accept = false;
  const commits: string[] = [];
  const noop = () => undefined;
  render(
    <FrameLayer
      frames={[getFrame(doc, frame)!]}
      childrenOf={new Map([[frame, frameChildren(doc, frame)]])}
      selected={new Set([text])}
      zoom={0.5}
      view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }}
      editingId={text}
      dropTargetId={null}
      guides={[]}
      onNodeDown={noop}
      onResizeDown={noop}
      onEditText={noop}
      onCommitText={(_id, value) => {
        commits.push(value);
        return accept ? undefined : false;
      }}
      onCancelEdit={noop}
    />,
  );
  const editor = screen.getByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: "Draft" } });
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  expect(editor.value).toBe("Draft");
  accept = true;
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
  expect(commits).toEqual(["Draft", "Draft"]);
});
