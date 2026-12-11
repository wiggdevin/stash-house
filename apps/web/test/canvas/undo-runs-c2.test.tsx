/**
 * C2 review WARN 7: undo boundaries in the host (sequences from the review's host probe). One arrow press and its
 * repeats are one step even when the first repeat comes after the 500 ms capture timeout; a sheet edit right after an
 * arrow release is its own step; two quick recipe step clicks are two steps; typing with a pause in one field is one.
 */
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import * as Y from "yjs";

function view(doc: ReturnType<typeof createCanvasDoc>, width = 1000, opts = { zoom: 1, trayOpen: false }) {
  const size = { width, height: 800 };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><CanvasHost canvasId="review" doc={doc} viewportSize={size} initialViewport={{ x: width / 2, y: 400, zoom: opts.zoom }} trayOpen={opts.trayOpen} /></QueryClientProvider>);
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: size.width, bottom: size.height, ...size, x: 0, y: 0, toJSON: () => ({}) });
  return host;
}
const arrow = (host: HTMLElement, repeat = false) => fireEvent.keyDown(host, {key: "ArrowRight", repeat});
const undo = (host: HTMLElement) => fireEvent.keyDown(host, {key: "z", metaKey: true});
const enter = (el: HTMLElement) => fireEvent.keyDown(el, {key: "Enter"});
const node = (d: Y.Doc, id: string) => d.getMap<Y.Map<unknown>>("artboards").get(id)!;
const load = (fixture: typeof FIXTURES[keyof typeof FIXTURES], url: string) => url.startsWith('/api/items/' + fixture.id);
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const item = [FIXTURES.link, FIXTURES.recipe, FIXTURES["site-template"], FIXTURES["font-family"]].find((item) => load(item, url));
    return item ? Response.json({item}) : new Response("{}", {status:404});
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("one arrow press and its repeats after a 560 ms first-repeat delay undo as one", async () => {
  const doc = createCanvasDoc();
  const id = ops.placeItem(doc, {itemId: FIXTURES.link.id, itemKind:"link", x:0, y:0}, LOCAL);
  const host = view(doc);
  enter(screen.getByTestId("canvas-node-" + id));
  arrow(host);
  await act(async () => { await new Promise((done) => setTimeout(done, 560)); });
  arrow(host, true);
  arrow(host, true);
  fireEvent.keyUp(host, {key: "ArrowRight"});
  expect(node(doc,id).get("left")).toBe(30);
  undo(host);
  expect(node(doc,id).get("left")).toBe(0);
});

it("two quick recipe step clicks at 390 px undo one at a time", async () => {
  const doc = createCanvasDoc();
  const id = ops.placeItem(doc, {itemId:FIXTURES.recipe.id, itemKind:"recipe", x:0, y:0, width:400, height:400, display:"sheet"}, LOCAL);
  const host = view(doc, 390);
  fireEvent.click(await screen.findByTestId("recipe-step-next"));
  expect(node(doc,id).get("viewStep")).toBe(2);
  fireEvent.click(screen.getByTestId("recipe-step-prev"));
  expect(node(doc,id).get("viewStep")).toBe(1);
  undo(host);
  expect(node(doc,id).get("viewStep")).toBe(2);
});

it("undo of a sheet edit right after an arrow release leaves the nudged card where it is", async () => {
  const doc = createCanvasDoc();
  const link = ops.placeItem(doc, {itemId:FIXTURES.link.id, itemKind:"link", x:-250, y:0, width:400, height:400, display:"sheet"}, LOCAL);
  const card = ops.placeItem(doc, {itemId:"other", itemKind:"image", x:275, y:0, width:100, height:100}, LOCAL);
  const host = view(doc);
  const title = await screen.findByTestId("link-view-title");
  enter(screen.getByTestId("canvas-node-" + card));
  arrow(host);
  fireEvent.keyUp(host, {key:"ArrowRight"});
  title.focus();
  fireEvent.change(title, {target:{value:"Draft"}});
  expect(node(doc,link).get("viewTitle")).toBe("Draft");
  expect(node(doc,card).get("left")).toBe(285);
  undo(host);
  expect(node(doc,card).get("left")).toBe(285);
  expect(node(doc,link).get("viewTitle")).toBeUndefined();
});

it("typing with a 560 ms pause in one sheet field undoes as one", async () => {
  const doc = createCanvasDoc();
  const id = ops.placeItem(doc, {itemId:FIXTURES.link.id, itemKind:"link", x:0, y:0, width:400, height:400, display:"sheet"}, LOCAL);
  const host = view(doc);
  const title = await screen.findByTestId("link-view-title");
  title.focus();
  fireEvent.change(title, {target:{value:"D"}});
  await act(async () => { await new Promise((done) => setTimeout(done, 560)); });
  fireEvent.change(title, {target:{value:"Draft"}});
  undo(host);
  expect(node(doc,id).get("viewTitle")).toBeUndefined();
});

it("two quick font weight preset clicks undo one at a time", async () => {
  const doc = createCanvasDoc();
  const id = ops.placeItem(doc, {itemId:FIXTURES["font-family"].id, itemKind:"font-family", x:0, y:0, width:600, height:600, display:"sheet"}, LOCAL);
  const host = view(doc);
  const click = (el: HTMLElement) => {
    fireEvent.pointerDown(el, {button:0, pointerId:3});
    fireEvent.pointerUp(el, {button:0, pointerId:3});
    fireEvent.click(el);
  };
  click(await screen.findByTestId("font-sheet-weight-100"));
  click(screen.getByTestId("font-sheet-weight-900"));
  expect(node(doc,id).get("viewFontWeight")).toBe(900);
  undo(host);
  expect(node(doc,id).get("viewFontWeight")).toBe(100);
});
