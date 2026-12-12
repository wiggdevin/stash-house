/**
 * N3 last batch (verify round, GPT-6.2 Sol): own item read (no joined or cached reply), attached cards, live narrow width.
 * Adapted from the verify probes; fixtures only, no library data. The real CanvasHost and Yjs ops run; only the item GET is stood in.
 */
import { applyMembership, createCanvasDoc, createFrame, createSection, frameChildren, getFrame, listFrames, LOCAL, ops, orderMembership, planCardToLayer, updateProblem } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { WORLD_LIMIT, type StashItem } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { cardToMotion } from "@/maker-canvas/card-to-motion";
import { moreTool } from "./more-tool";

const SIZE = { width: 1200, height: 800 };
type Doc = ReturnType<typeof createCanvasDoc>;

const image = (id: string, width: number | null, height: number | null): StashItem =>
  ({ ...FIXTURES.image, id, title: `Image ${id}`, payload: { ...FIXTURES.image.payload, width, height } }) as StashItem;
const WIDE = image("fx-wide", 1600, 900);
const TALL = image("fx-tall", 900, 1600);

const ok = (item: StashItem) => new Response(JSON.stringify({ item }), { status: 200 });
const gone = () => new Response(JSON.stringify({ error: "not found" }), { status: 404 });
function serve(items: readonly StashItem[] = [WIDE, TALL]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) => {
      const hit = items.find((i) => String(url).endsWith(`/api/items/${i.id}`));
      return hit ? ok(hit) : gone();
    }),
  );
}
/** The WIDE GET waits until `answer` is called. */
function holdWide() {
  let answer: ((r: Response) => void) | undefined;
  const fetch = vi.fn((url: unknown) => (String(url).endsWith(`/api/items/${WIDE.id}`) ? new Promise<Response>((r) => (answer = r)) : Promise.resolve(gone())));
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    answer: async (r: Response) => {
      expect(answer).toBeDefined();
      await act(async () => answer!(r));
    },
  };
}

function renderHost(doc: Doc, o: { size?: typeof SIZE; staleTime?: number; view?: { x: number; y: number; zoom: number } } = {}) {
  const size = o.size ?? SIZE;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: o.staleTime ?? 0 } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={size} initialViewport={o.view ?? { x: size.width / 2, y: size.height / 2, zoom: 0.25 }} />
    </QueryClientProvider>,
  );
  const host = screen.getByTestId("canvas-host");
  host.getBoundingClientRect = () => ({ left: 0, top: 0, right: size.width, bottom: size.height, width: size.width, height: size.height, x: 0, y: 0, toJSON: () => ({}) });
  return host;
}

const card = (doc: Doc, item: StashItem, x: number, y = 0) => {
  const p = item.payload as { width: number; height: number };
  return ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y, cache: { title: item.title, width: p.width, height: p.height } }, LOCAL);
};
const nodeJson = (doc: Doc, id: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).toJSON() as never;
const boxOf = (n: { left: number; top: number; width: number; height: number }) => ({ l: n.left - n.width / 2, t: n.top - n.height / 2, r: n.left + n.width / 2, b: n.top + n.height / 2 });
const overlaps = (a: ReturnType<typeof boxOf>, b: ReturnType<typeof boxOf>) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const fork = (from: Y.Doc) => {
  const d = createCanvasDoc();
  Y.applyUpdate(d, Y.encodeStateAsUpdate(from));
  return d;
};
const sleep = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

function pick(testId: string, pointerId = 1) {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: 10, clientY: 10, pointerId });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId });
}
const tool = () => moreTool("canvas-tool-motion") as HTMLButtonElement;
const notice = () => screen.queryByTestId("canvas-error")?.textContent ?? "";
const selected = (id: string) => screen.getByTestId(`canvas-node-${id}`).getAttribute("data-selected");

beforeEach(() => serve());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});


describe("fix batch verify: additional checks", () => {
  function setup(doc: Doc, size = SIZE) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
    const ui = (d: Doc, s: typeof SIZE) => <QueryClientProvider client={client}><CanvasHost canvasId="test" doc={d} viewportSize={s} initialViewport={{x:600,y:400,zoom:1}} /></QueryClientProvider>;
    const view = render(ui(doc,size));
    return {client, ...view, redraw:(d:Doc,s=size)=>view.rerender(ui(d,s))};
  }
  it("refusing a mismatched action GET should not replace correct cached card with another identity", async () => {
    const doc = createCanvasDoc();
    const c = card(doc,WIDE,0);
    const d = card(doc,WIDE,500);
    const {client} = setup(doc);
    const itemCard = (id: string) => screen.getByTestId(`canvas-node-${id}`).querySelector('[data-testid="item-card"]');
    await waitFor(() => expect(itemCard(c)?.getAttribute("data-item-id")).toBe(WIDE.id));
    const wrong = {...TALL, id: "fx-wrong"};
    vi.stubGlobal("fetch",vi.fn(async () => ok(wrong)));
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await sleep(100);
    console.log("cache refusal:", {notice:notice(),frames:listFrames(doc).length,cache:client.getQueryData<StashItem>(itemQueryKey(WIDE.id))?.id,card:itemCard(c)?.getAttribute("data-item-id"),otherCard:itemCard(d)?.getAttribute("data-item-id")});
    expect(client.getQueryData<StashItem>(itemQueryKey(WIDE.id))?.id).toBe(WIDE.id);
    expect(itemCard(d)?.getAttribute("data-item-id")).toBe(WIDE.id);
  });

  it("fresh action read does not join a card GET whose server response predates the click and deletion", async () => {
    const doc=createCanvasDoc();
    const c=card(doc,WIDE,0);
    const server=fork(doc);
    let release!:()=>void;
    let deleted=false, reads=0;
    vi.stubGlobal("fetch",vi.fn((url:unknown)=>{
      if (!String(url).endsWith(`/api/items/${WIDE.id}`)) return Promise.resolve(gone());
      reads++;
      if(deleted) return Promise.resolve(gone());
      // This response is computed before the click, only delivery is held.
      const prior=ok(WIDE);
      return new Promise<Response>(r=>release=()=>r(prior));
    }));
    setup(doc);
    await waitFor(()=>expect(reads).toBe(1));
    deleted=true;
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await act(async()=>release());
    await sleep(80);
    const problem=updateProblem(server,Y.encodeStateAsUpdate(doc,Y.encodeStateVector(server)),{resolveItem:()=>null});
    console.log("old GET pending at click:", {reads,frames:listFrames(doc).length,refusedBySync:!!problem,notice:notice()});
    expect(reads).toBe(2);
    expect(listFrames(doc)).toHaveLength(0);
    expect(problem).toBeNull();
  });

  it("attached-to-card while awaiting is no longer top-level, despite type=item", async () => {
    const doc = createCanvasDoc();
    const c = card(doc,WIDE,0);
    const parent = card(doc,TALL,1100);
    const peer = fork(doc);
    const {answer} = holdWide();
    setup(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    (peer.getMap("artboards").get(c) as Y.Map<unknown>).set("parentId", parent);
    const update=Y.encodeStateAsUpdate(peer,Y.encodeStateVector(doc));
    expect(updateProblem(doc,update,{resolveItem:id=>id===WIDE.id?WIDE:TALL})).toBeNull();
    act(()=>Y.applyUpdate(doc,update));
    await answer(ok(WIDE));
    await sleep(50);
    console.log("attached during read:", {frames:listFrames(doc).length,parent:(doc.getMap("artboards").get(c) as Y.Map<unknown>).get("parentId")===parent,selected:selected(c)});
    expect(listFrames(doc)).toHaveLength(0);
    expect(selected(c)).toBe("true");
  });

  it("a card inside a section is still top-level: it makes a frame", async () => {
    const doc = createCanvasDoc();
    const section = createSection(doc, { left: 0, top: 0, width: 4000, height: 3000, name: "S" }, LOCAL);
    const p = WIDE.payload as { width: number; height: number };
    const c = ops.placeItem(doc, { itemId: WIDE.id, itemKind: WIDE.kind, x: 0, y: 0, parentId: section, cache: { title: WIDE.title, width: p.width, height: p.height } }, LOCAL);
    expect((doc.getMap("artboards").get(c) as Y.Map<unknown>).get("parentId")).toBe(section);
    setup(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await waitFor(() => expect(listFrames(doc)).toHaveLength(1));
  });

  it("resize from wide to narrow during read opens sheet based on current screen width", async () => {
    const doc = createCanvasDoc();
    const c = card(doc,WIDE,0);
    const {answer} = holdWide();
    const {redraw} = setup(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    redraw(doc,{width:500,height:800});
    await answer(ok(WIDE));
    await waitFor(()=>expect(listFrames(doc)).toHaveLength(1));
    await sleep(30);
    console.log("width changed while read held:", {inspector:!!screen.queryByTestId("maker-inspector"),chip:!!screen.queryByTestId("maker-inspector-open"),hidden:screen.getByTestId("maker-panel-slot").hidden});
    expect(screen.queryByTestId("maker-inspector")).not.toBeNull();
    expect(screen.getByTestId("maker-panel-slot").hidden).toBe(false);
  });

  it("narrow refused read leaves inspector closed, selection unchanged, and tool available", async () => {
    const doc = createCanvasDoc();
    const c = card(doc,WIDE,0);
    const {answer} = holdWide();
    renderHost(doc,{size:{width:500,height:800}});
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await answer(gone());
    await waitFor(()=>expect(notice()).toContain("no longer in the library"));
    expect(listFrames(doc)).toHaveLength(0);
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
    expect(selected(c)).toBe("true");
    expect(tool().disabled).toBe(false);
  });

  it("busy clears on HTTP failure and retry succeeds", async () => {
    const doc = createCanvasDoc();
    const c = card(doc,WIDE,0);
    const {client} = setup(doc);
    await waitFor(()=>expect(client.getQueryData(itemQueryKey(WIDE.id))).toBeTruthy());
    vi.stubGlobal("fetch",vi.fn(async()=>new Response("failed",{status:500})));
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await waitFor(()=>expect(notice()).toContain("failed: 500"));
    expect(listFrames(doc)).toHaveLength(0);
    expect(tool().disabled).toBe(false);
    serve();
    fireEvent.click(tool());
    await waitFor(()=>expect(listFrames(doc)).toHaveLength(1));
  });

  it("doc switch prevents old write, clears busy once read settles, new doc succeeds", async () => {
    const oldDoc=createCanvasDoc();
    const c=card(oldDoc,WIDE,0);
    const newDoc=createCanvasDoc();
    const b=card(newDoc,TALL,0);
    const {answer} = holdWide();
    const {redraw}=setup(oldDoc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    redraw(newDoc);
    pick(`canvas-node-${b}`);
    console.log("new doc while old read in flight:", {toolDisabled:tool().disabled});
    await answer(ok(WIDE));
    await waitFor(()=>expect(tool().disabled).toBe(false));
    expect(listFrames(oldDoc)).toHaveLength(0);
    expect(listFrames(newDoc)).toHaveLength(0);
    expect(selected(b)).toBe("true");
    serve();
    fireEvent.click(tool());
    await waitFor(()=>expect(listFrames(newDoc)).toHaveLength(1));
  });

  it("unmount with destroyed doc, followed by new host: no late write; new host operates", async () => {
    const doc=createCanvasDoc();
    const c=card(doc,WIDE,0);
    const {answer} = holdWide();
    const {unmount}=setup(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    unmount();
    doc.destroy();
    const fresh=createCanvasDoc();
    const b=card(fresh,TALL,0);
    setup(fresh);
    await answer(ok(WIDE));
    expect(listFrames(doc)).toHaveLength(0);
    pick(`canvas-node-${b}`);
    serve();
    fireEvent.click(tool());
    await waitFor(()=>expect(listFrames(fresh)).toHaveLength(1));
  });

  it("left fallback for rotated/scaled card stays clear when preferred spot unoccupied", () => {
    const doc=createCanvasDoc();
    const c=ops.placeItem(doc,{itemId:WIDE.id,itemKind:"image",x:WORLD_LIMIT-100,y:0,width:200,height:1000},LOCAL);
    const n=doc.getMap("artboards").get(c) as Y.Map<unknown>;
    n.set("angle",90);
    n.set("scaleX",2);
    n.set("scaleY",1.5);
    const f=getFrame(doc,cardToMotion(doc,nodeJson(doc,c),WIDE).frameId)!;
    expect(boxOf(f).r).toBeLessThanOrEqual(WORLD_LIMIT-100-750-80);
    expect(Math.abs(f.left)).toBeLessThanOrEqual(WORLD_LIMIT);
  });
});
