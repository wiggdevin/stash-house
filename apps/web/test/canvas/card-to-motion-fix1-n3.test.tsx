/**
 * N3 fix batch 1 (review GPT-6.2 Sol: B1, B3, W1–W5). Adapted from the review's probes; fixtures only, no library data.
 * The real CanvasHost and Yjs ops run; only the item GET is stood in.
 */
import { applyMembership, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, LOCAL, ops, orderMembership, planCardToLayer, updateProblem } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { WORLD_LIMIT, type StashItem } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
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

describe("Make motion fix 1: the item read (B1)", () => {
  it("reads the item fresh under the app's 60 s cache: an item deleted since writes nothing and says why", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    const server = fork(doc);
    let deleted = false;
    let gets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        if (!String(url).endsWith(`/api/items/${WIDE.id}`)) return gone();
        gets++;
        return deleted ? gone() : ok(WIDE);
      }),
    );
    renderHost(doc, { staleTime: 60_000, view: { x: 600, y: 400, zoom: 1 } });
    await waitFor(() => expect(gets).toBe(1)); // the card's own load fills the cache
    await sleep(30);
    pick(`canvas-node-${c}`);
    deleted = true;
    fireEvent.click(tool());
    await waitFor(() => expect(notice()).toContain("no longer in the library"));
    expect(gets).toBe(2);
    expect(listFrames(doc)).toHaveLength(0);
    expect(updateProblem(server, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(server)), { resolveItem: () => null })).toBeNull();
  });

  it.each([
    ["another kind", { ...FIXTURES.palette, id: WIDE.id, cover: { media: FIXTURES.image.payload.media, width: 1600, height: 900 } }, "only image and video items"],
    ["another media kind", { ...FIXTURES.video, id: WIDE.id }, "the item is now a video, the card says image"],
    ["another id", { ...WIDE, id: "fx-other" }, "the card's item has changed"],
  ])("refuses with a reason when the read returns %s", async (_, answer, reason) => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    vi.stubGlobal("fetch", vi.fn(async (url: unknown) => (String(url).endsWith(`/api/items/${WIDE.id}`) ? ok(answer as StashItem) : gone())));
    renderHost(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await waitFor(() => expect(notice()).toContain(reason));
    expect(listFrames(doc)).toHaveLength(0);
  });
});

describe("Make motion fix 1: an undo reading its items (B3)", () => {
  it("does not write while a membership undo waits for its read; that undo then returns its own card", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL);
    const a = card(doc, WIDE, -750);
    const b = card(doc, TALL, -750, -700);
    let hold = false;
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        if (String(url).endsWith(`/api/items/${WIDE.id}`)) {
          reads++;
          if (hold) await gate;
          return ok(WIDE);
        }
        return String(url).endsWith(`/api/items/${TALL.id}`) ? ok(TALL) : gone();
      }),
    );
    const host = renderHost(doc, { view: { x: 500, y: 400, zoom: 0.5 } });
    // The real N4 move of card A into the ad frame.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 125, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    fireEvent.pointerUp(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    await sleep(30);
    const before = reads;
    hold = true;
    host.focus();
    fireEvent.keyDown(host, { key: "z", metaKey: true });
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    pick(`canvas-node-${b}`);
    fireEvent.click(tool()); // ignored at click time: the undo owns the stack
    await sleep(40);
    expect(listFrames(doc)).toHaveLength(1);
    release();
    await sleep(80);
    expect(frameChildren(doc, frame)).toHaveLength(0);
    expect(listFrames(doc)).toHaveLength(1);
  });

  it("a read that ends while an undo reads its items writes nothing", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 320, y: 0 }, LOCAL);
    const a = card(doc, TALL, -750);
    const b = card(doc, WIDE, -750, -700);
    let releaseUndo!: () => void;
    const undoGate = new Promise<void>((r) => (releaseUndo = r));
    let holdUndo = false;
    let answerMotion: (() => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) => {
        if (String(url).endsWith(`/api/items/${TALL.id}`)) {
          if (holdUndo) await undoGate;
          return ok(TALL);
        }
        if (String(url).endsWith(`/api/items/${WIDE.id}`)) {
          if (holdUndo) await new Promise<void>((r) => (answerMotion = r));
          return ok(WIDE);
        }
        return gone();
      }),
    );
    const host = renderHost(doc, { view: { x: 500, y: 400, zoom: 0.5 } });
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 125, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    fireEvent.pointerUp(host, { clientX: 660, clientY: 400, pointerId: 1, altKey: true });
    await waitFor(() => expect(frameChildren(doc, frame)).toHaveLength(1));
    await sleep(30);
    holdUndo = true;
    pick(`canvas-node-${b}`);
    fireEvent.click(tool()); // the motion read starts first
    await waitFor(() => expect(answerMotion).toBeDefined());
    host.focus();
    fireEvent.keyDown(host, { key: "z", metaKey: true }); // then an undo starts its read
    await sleep(20);
    await act(async () => answerMotion!()); // the motion read ends while the undo still reads
    await sleep(40);
    expect(listFrames(doc)).toHaveLength(1);
    releaseUndo();
    await sleep(80);
    expect(frameChildren(doc, frame)).toHaveLength(0);
    expect(listFrames(doc)).toHaveLength(1);
  });
});

describe("Make motion fix 1: one at a time, authorised again after the read (W1)", () => {
  it("a second click while reading does nothing; the button shows it is busy and frees itself after", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    const { fetch, answer } = holdWide();
    renderHost(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await waitFor(() => expect(tool().disabled).toBe(true));
    expect(tool().title).toBe("Make motion (reading the item…)");
    fireEvent.click(tool());
    await answer(ok(WIDE));
    await waitFor(() => expect(listFrames(doc)).toHaveLength(1));
    await sleep(50);
    expect(listFrames(doc)).toHaveLength(1);
    expect(fetch.mock.calls.filter(([u]) => String(u).endsWith(`/api/items/${WIDE.id}`)).length).toBeLessThanOrEqual(2); // the card's own load and one action read
  });

  it("the busy flag clears after a failed read: the next click works", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    serve([]);
    renderHost(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await waitFor(() => expect(notice()).toContain("no longer in the library"));
    expect(tool().disabled).toBe(false);
    serve();
    fireEvent.click(tool());
    await waitFor(() => expect(listFrames(doc)).toHaveLength(1));
  });

  it("writes nothing and keeps the new selection when the selection changed during the read", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    const other = card(doc, TALL, 900);
    const { answer } = holdWide();
    renderHost(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    pick(`canvas-node-${other}`);
    await answer(ok(WIDE));
    await sleep(60);
    expect(listFrames(doc)).toHaveLength(0);
    expect(selected(other)).toBe("true");
  });

  it("writes nothing when a peer moved the card into a frame during the read", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 2000, y: 0, name: "Existing" }, LOCAL);
    const peer = fork(doc);
    const { answer } = holdWide();
    renderHost(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    const plan = planCardToLayer(peer, c, f, WIDE as never);
    if (typeof plan === "string") throw new Error(plan);
    const ordered = orderMembership(peer, [plan]);
    if (typeof ordered === "string") throw new Error(ordered);
    applyMembership(peer, ordered, LOCAL);
    act(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc))));
    await waitFor(() => expect(frameChildren(doc, f)).toHaveLength(1));
    await answer(ok(WIDE));
    await sleep(60);
    expect(listFrames(doc).map((x) => x.id)).toEqual([f]);
  });
});

describe("Make motion fix 1: narrow screen (W2)", () => {
  it("opens the inspector sheet on the new layer so the motion controls show", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    renderHost(doc, { size: { width: 500, height: 800 } });
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    await waitFor(() => expect(listFrames(doc)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId("maker-inspector")).not.toBeNull());
    expect(screen.queryByTestId("maker-inspector-open")).toBeNull();
    const slot = screen.getByTestId("maker-panel-slot");
    expect(slot.hidden).toBe(false);
    expect(slot.closest("[hidden]")).toBeNull();
    expect(screen.getByTestId("motion-preset-fade-up")).toBeTruthy();
  });
});

describe("Make motion fix 1: placement (W3)", () => {
  it("at the right world edge goes left of the card, inside the limit", () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, WORLD_LIMIT - 100);
    const { frameId } = cardToMotion(doc, nodeJson(doc, c), WIDE);
    const f = getFrame(doc, frameId)!;
    expect(f.left + f.width / 2).toBeLessThanOrEqual(WORLD_LIMIT);
    expect(boxOf(f).r).toBeLessThanOrEqual(boxOf(nodeJson(doc, c)).l);
  });

  it("at the right and left world edges (a card wider than the room each side) goes below it", () => {
    const doc = createCanvasDoc();
    const c = ops.placeItem(doc, { itemId: WIDE.id, itemKind: "image", x: 0, y: 0, width: WORLD_LIMIT - 1000, height: 1000 }, LOCAL);
    (doc.getMap("artboards").get(c) as Y.Map<unknown>).set("scaleX", 2);
    const { frameId } = cardToMotion(doc, nodeJson(doc, c), WIDE);
    const f = getFrame(doc, frameId)!;
    expect(Math.abs(f.left) + f.width / 2).toBeLessThanOrEqual(WORLD_LIMIT);
    expect(boxOf(f).t).toBeGreaterThanOrEqual(500);
  });

  it("starts clear of a rotated card's drawn box", () => {
    const doc = createCanvasDoc();
    const c = ops.placeItem(doc, { itemId: WIDE.id, itemKind: "image", x: 0, y: 0, width: 200, height: 1200 }, LOCAL);
    (doc.getMap("artboards").get(c) as Y.Map<unknown>).set("angle", 90);
    const { frameId } = cardToMotion(doc, nodeJson(doc, c), WIDE);
    expect(overlaps({ l: -600, t: -100, r: 600, b: 100 }, boxOf(getFrame(doc, frameId)!))).toBe(false);
  });
});

describe("Make motion fix 1: preset ratio (W4)", () => {
  it.each([
    [1920, null],
    [null, 1920],
  ])("with one media side unknown (%s × %s) uses the whole card size", (w, h) => {
    const doc = createCanvasDoc();
    const c = ops.placeItem(doc, { itemId: WIDE.id, itemKind: "image", x: 0, y: 0, width: 320, height: 320 }, LOCAL);
    const { frameId } = cardToMotion(doc, nodeJson(doc, c), image(WIDE.id, w, h));
    expect(getFrame(doc, frameId)?.presetId).toBe("motion-square");
  });
});

describe("Make motion fix 1: no empty frame (W5)", () => {
  it("an item id over the layer limit throws before any write", () => {
    const doc = createCanvasDoc();
    const item = { ...WIDE, id: "a".repeat(201) } as StashItem;
    const c = card(doc, item, 0);
    const before = Y.encodeStateVector(doc);
    expect(() => cardToMotion(doc, nodeJson(doc, c), item)).toThrow(/itemId/);
    expect(listFrames(doc)).toHaveLength(0);
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });
});
