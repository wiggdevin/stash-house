/**
 * C2 review WARN 4: Detach reads the item, then writes. (1) While its read waits, a peer detaches the palette and
 * explodes the card again; the new attachment reuses the id, and the late write removed it (two copies). (2) The fresh
 * item no longer has the palette; Detach wrote a copy with no snapshot and said nothing. Both now write nothing and say why.
 */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { moreTool } from "./more-tool";

const SIZE = { width: 1000, height: 800 };
const kit = FIXTURES["design-kit"];
const withInk = { ...kit, payload: { ...kit.payload, palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] } };
const isKit = (url: string) => url.startsWith(`/api/items/${kit.id}`);
const copies = (doc: Y.Doc) => ops.listItemNodes(doc).filter((n) => n.detachedFrom);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

function view(doc: Y.Doc) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={{ x: 500, y: 400, zoom: 1 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
}

it("a Detach whose part a peer detached and re-exploded during the read leaves the new attachment alone", async () => {
  let answer: (() => void) | undefined;
  let wait = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (!isKit(url)) return new Response("{}", { status: 404 });
    if (!wait || answer) return Response.json({ item: withInk });
    return new Promise<Response>((done) => (answer = () => done(Response.json({ item: withInk }))));
  }));
  const doc = createCanvasDoc();
  const source = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", parts: ["palette"], x: 0, y: 0 }, LOCAL);
  const [part] = ops.explode(doc, source, LOCAL);
  view(doc);
  const el = await screen.findByTestId(`canvas-node-${part}`);
  await waitFor(() => expect(el.textContent).toContain("#111111"));
  fireEvent.keyDown(el, { key: "Enter" });
  wait = true;
  fireEvent.click(moreTool("canvas-tool-detach"));
  await waitFor(() => expect(answer).toBeTypeOf("function"));
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  ops.detach(peer, part!, "server", { palette: withInk.payload.palette });
  const [recreated] = ops.explode(peer, source, "server");
  expect(recreated).toBe(part);
  act(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), "peer"));
  answer!();
  await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Detach: someone else changed this part meanwhile/));
  expect(copies(doc)).toHaveLength(1);
  expect(doc.getMap("artboards").has(part!)).toBe(true);
});

it("a Detach whose fresh item no longer has the palette writes no empty copy and says so", async () => {
  let data: typeof withInk = withInk;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (isKit(url) ? Response.json({ item: data }) : new Response("{}", { status: 404 }))));
  const doc = createCanvasDoc();
  const parent = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", parts: ["palette"], x: 0, y: 0 }, LOCAL);
  const [part] = ops.explode(doc, parent, LOCAL);
  view(doc);
  const el = await screen.findByTestId(`canvas-node-${part}`);
  await waitFor(() => expect(el.textContent).toContain("#111111"));
  fireEvent.keyDown(el, { key: "Enter" });
  data = { ...data, canvas: { ...data.canvas, parts: [] }, payload: { ...data.payload, palette: [] } };
  fireEvent.click(moreTool("canvas-tool-detach"));
  await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toMatch(/^Detach: its palette is no longer in .*nothing was detached/));
  expect(copies(doc)).toHaveLength(0);
  expect(doc.getMap("artboards").has(part!)).toBe(true);
});
