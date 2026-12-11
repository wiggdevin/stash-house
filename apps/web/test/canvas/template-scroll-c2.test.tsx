/**
 * C2 review WARN 8: a template sheet scrolled while another card's move was held. The host refused the write, but the
 * sheet had already recorded the new fraction as saved: it kept showing a position that was never saved, and a later
 * report of the same position wrote nothing. The host now says when it refused, and the sheet puts back the saved one.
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
    const item = [FIXTURES.link, FIXTURES.recipe, FIXTURES["site-template"]].find((item) => load(item, url));
    return item ? Response.json({item}) : new Response("{}", {status:404});
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("a template scroll refused during a held move shows the saved position again, and a later scroll saves", async () => {
  const doc = createCanvasDoc();
  const item = FIXTURES["site-template"];
  const id = ops.placeItem(doc,{itemId:item.id,itemKind:"site-template",x:-250,y:0,width:400,height:400,display:"sheet"},LOCAL);
  const card = ops.placeItem(doc,{itemId:"other",itemKind:"image",x:200,y:0,width:100,height:100},LOCAL);
  const host = view(doc);
  const scroller = await screen.findByTestId("site-sheet-scroll");
  Object.defineProperties(scroller,{scrollHeight:{value:500},clientHeight:{value:200}});
  fireEvent.pointerDown(screen.getByTestId("canvas-node-"+card),{button:0,clientX:700,clientY:400,pointerId:1});
  fireEvent.pointerMove(host,{clientX:750,clientY:400,pointerId:1});
  scroller.scrollTop=150;
  fireEvent.scroll(scroller);
  expect(screen.getByTestId("canvas-error").textContent).toMatch(/View did nothing/);
  expect(scroller.scrollTop).toBe(0);
  expect(node(doc,id).get("viewScroll")).toBeUndefined();
  fireEvent.pointerUp(host,{clientX:750,clientY:400,pointerId:1});
  scroller.scrollTop=150;
  fireEvent.scroll(scroller);
  expect(node(doc,id).get("viewScroll")).toBe(0.5);
  expect(scroller.scrollTop).toBe(150);
});
