/** N3: "Make motion" turns one image or video card into a motion frame beside it, its media filling the frame. */
import { addLayer, createCanvasDoc, createFrame, frameChildren, getFrame, listFrames, LOCAL, ops, setLocked, updateProblem, type LayerSourceItem } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import type { StashItem } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { motionPresetFor } from "@/maker-canvas/card-to-motion";
import { moreTool } from "./more-tool";

const SIZE = { width: 1200, height: 800 };
type Doc = ReturnType<typeof createCanvasDoc>;

const image = (id: string, width: number, height: number): StashItem =>
  ({ ...FIXTURES.image, id, title: `Image ${id}`, payload: { ...FIXTURES.image.payload, width, height } }) as StashItem;
const WIDE = image("fx-wide", 1600, 900);
const TALL = image("fx-tall", 900, 1600);
const SQUARE = image("fx-square", 1000, 1000);
const VIDEO = FIXTURES.video as StashItem;
const ITEMS = [WIDE, TALL, SQUARE, VIDEO];

/** The item GET answers the fixtures (the action and a redo read them); anything else is a 404. */
function serve(items: readonly StashItem[] = ITEMS) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown) => {
      const hit = items.find((i) => String(url).includes(`/api/items/${i.id}`));
      return hit ? new Response(JSON.stringify({ item: hit }), { status: 200 }) : new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }),
  );
}

function renderHost(doc: Doc, size = SIZE) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={size} initialViewport={{ x: size.width / 2, y: size.height / 2, zoom: 0.25 }} />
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
const nodeJson = (doc: Doc, id: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).toJSON() as Record<string, unknown>;
const nodeBox = (doc: Doc, id: string) => {
  const n = nodeJson(doc, id) as { left: number; top: number; width: number; height: number; scaleX?: number; scaleY?: number };
  const w = n.width * (n.scaleX || 1),
    h = n.height * (n.scaleY || 1);
  return { l: n.left - w / 2, t: n.top - h / 2, r: n.left + w / 2, b: n.top + h / 2 };
};
const overlaps = (a: ReturnType<typeof nodeBox>, b: ReturnType<typeof nodeBox>) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

function pick(testId: string, pointerId = 1, shiftKey = false) {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: 10, clientY: 10, pointerId, shiftKey });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId });
}
const tool = () => moreTool("canvas-tool-motion") as HTMLButtonElement;
const key = (host: HTMLElement, k: string, extra: Partial<KeyboardEventInit> = {}) => {
  host.focus();
  fireEvent.keyDown(host, { key: k, ...extra });
};
/** Click Make motion on the one selected card and wait for its frame. */
async function makeMotion(doc: Doc) {
  const before = listFrames(doc).length;
  fireEvent.click(tool());
  await waitFor(() => expect(listFrames(doc).length).toBe(before + 1));
  const frame = listFrames(doc).at(-1)!;
  return { frame, kids: frameChildren(doc, frame.id) };
}

beforeEach(() => serve());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Make motion: when it is offered (N3)", () => {
  it("is enabled for exactly one image or video card, and disabled with a reason otherwise", () => {
    const doc = createCanvasDoc();
    const a = card(doc, WIDE, -1800);
    const b = card(doc, VIDEO, -900);
    const pal = ops.placeItem(doc, { itemId: "fx-palette", itemKind: "palette", x: 0, y: 0, cache: { title: "Palette" } }, LOCAL);
    const locked = card(doc, TALL, 900);
    setLocked(doc, [locked], true, LOCAL);
    const gen = card(doc, SQUARE, 1800);
    doc.transact(() => (doc.getMap("artboards").get(gen) as Y.Map<unknown>).set("genStatus", "in_progress"), LOCAL);
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 1400, name: "Board" }, LOCAL);
    const layer = addLayer(doc, { frameId: f, itemId: WIDE.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    renderHost(doc);

    expect(tool().disabled).toBe(true);
    expect(tool().title).toBe("Make motion (select one image or video card)");
    pick(`canvas-node-${a}`);
    expect(tool().disabled).toBe(false);
    expect(tool().title).toBe("Make motion");
    pick(`canvas-node-${b}`);
    expect(tool().disabled).toBe(false);
    // Two cards.
    pick(`canvas-node-${a}`, 2, true);
    expect(tool().disabled).toBe(true);
    expect(tool().title).toBe("Make motion (select one image or video card)");
    pick(`canvas-node-${pal}`);
    expect(tool().title).toBe("Make motion (only image and video cards)");
    expect(tool().disabled).toBe(true);
    pick(`canvas-node-${locked}`);
    expect(tool().title).toBe("Make motion (locked: unlock it first)");
    expect(tool().disabled).toBe(true);
    pick(`canvas-node-${gen}`);
    expect(tool().title).toBe("Make motion (wait for the generation to finish)");
    expect(tool().disabled).toBe(true);
    // A frame layer is not a card.
    pick(`maker-node-${layer}`);
    expect(tool().disabled).toBe(true);
    // A click on the disabled button writes nothing.
    fireEvent.click(tool());
    expect(listFrames(doc).map((x) => x.id)).toEqual([f]);
  });

  // Round 2 (2026-12-11): the tool moved from the rail into More, which has room, so a phone no longer hides it: it
  // shows off with its reason while blocked, as on a wide screen, and is never on the rail.
  it("on a narrow screen sits in More: off with its reason while blocked, on when offered", () => {
    const doc = createCanvasDoc();
    const a = card(doc, WIDE, 0);
    const pal = ops.placeItem(doc, { itemId: "fx-palette", itemKind: "palette", x: 0, y: 900, cache: { title: "Palette" } }, LOCAL);
    renderHost(doc, { width: 500, height: 800 });

    expect(screen.queryByTestId("canvas-tool-motion")).toBeNull();
    expect(tool().disabled).toBe(true);
    expect(tool().closest("[role=menu]")).toBeTruthy();
    pick(`canvas-node-${a}`);
    expect(tool().disabled).toBe(false);
    pick(`canvas-node-${pal}`);
    expect(tool().disabled).toBe(true);
    expect(tool().getAttribute("aria-label")).toMatch(/^Make motion \(.+\)$/);
  });

  it("picks the motion preset nearest the ratio", () => {
    expect([motionPresetFor(1920, 1080), motionPresetFor(4, 3), motionPresetFor(1080, 1920), motionPresetFor(3, 4), motionPresetFor(1, 1), motionPresetFor(5, 4), motionPresetFor(4, 5)]).toEqual([
      "motion-wide",
      "motion-wide",
      "motion-vertical",
      "motion-vertical",
      "motion-square",
      "motion-square",
      "motion-square",
    ]);
  });
});

describe("Make motion: what it makes (N3)", () => {
  it.each([
    ["a wide image", WIDE, "motion-wide", 1920, 1080, "image"],
    ["a tall image", TALL, "motion-vertical", 1080, 1920, "image"],
    ["a square image", SQUARE, "motion-square", 1080, 1080, "image"],
    ["a video", VIDEO, "motion-wide", 1920, 1080, "video"],
  ] as const)("%s: a frame of the preset beside the card, the card's media filling it, the card unchanged, the layer selected with the motion panel open", async (_, item, preset, w, h, mediaKind) => {
    const doc = createCanvasDoc();
    const c = card(doc, item, 0);
    const cardBefore = nodeJson(doc, c);
    renderHost(doc);
    pick(`canvas-node-${c}`);
    const { frame, kids } = await makeMotion(doc);

    expect(frame).toMatchObject({ makeType: "motion", presetId: preset, width: w, height: h });
    expect(kids).toHaveLength(1);
    expect(kids[0]).toMatchObject({ type: "layer", itemId: item.id, itemKind: item.kind, mediaKind, fit: "cover", left: frame.left, top: frame.top, width: w, height: h });
    expect(overlaps(nodeBox(doc, frame.id), nodeBox(doc, c))).toBe(false);
    // Beside it: tops level, to the right.
    expect(nodeBox(doc, frame.id).l).toBeGreaterThan(nodeBox(doc, c).r);
    expect(nodeBox(doc, frame.id).t).toBeCloseTo(nodeBox(doc, c).t, 0);
    expect(nodeJson(doc, c)).toEqual(cardBefore);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([c]);

    // The layer is selected, so the motion panel opens on it and its presets target it.
    await waitFor(() => expect(screen.getByTestId("motion-audition-target").textContent).toBe(`Choose a preset to apply it to ${item.title}.`));
    expect(screen.getByTestId("motion-play")).toBeTruthy();
    // One click on a preset animates the layer.
    fireEvent.click(screen.getByTestId("motion-preset-fade-up"));
    expect(nodeJson(doc, kids[0]!.id).anim).toBeTruthy();
  });

  it("goes clear of a neighbour standing where the frame would go", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    // A frame right of the card, where the new one would land.
    const n = createFrame(doc, { makeType: "board", presetId: "board-free", x: 2000, y: 0, name: "Neighbour" }, LOCAL);
    renderHost(doc);
    pick(`canvas-node-${c}`);
    const { frame } = await makeMotion(doc);
    expect(overlaps(nodeBox(doc, frame.id), nodeBox(doc, c))).toBe(false);
    expect(overlaps(nodeBox(doc, frame.id), nodeBox(doc, n))).toBe(false);
  });

  it("is one undo step: Cmd+Z removes frame and layer, Cmd+Shift+Z brings both back", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    const host = renderHost(doc);
    pick(`canvas-node-${c}`);
    const { frame, kids } = await makeMotion(doc);
    key(host, "z", { metaKey: true });
    await waitFor(() => expect(listFrames(doc)).toHaveLength(0));
    expect(doc.getMap("artboards").has(kids[0]!.id)).toBe(false);
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([c]);
    key(host, "z", { metaKey: true, shiftKey: true });
    await waitFor(() => expect(listFrames(doc).map((f) => f.id)).toEqual([frame.id]));
    expect(frameChildren(doc, frame.id).map((k) => k.id)).toEqual([kids[0]!.id]);
    // One more undo takes both away again; nothing older is undone with them.
    key(host, "z", { metaKey: true });
    await waitFor(() => expect(listFrames(doc)).toHaveLength(0));
    expect(ops.listItemNodes(doc).map((n) => n.id)).toEqual([c]);
  });

  it("does nothing while a move is held, and works after its release", async () => {
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    const other = card(doc, TALL, 3000);
    const host = renderHost(doc);
    pick(`canvas-node-${c}`);
    // Press the selected card and drag it, still held.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${c}`), { button: 0, clientX: 100, clientY: 100, pointerId: 5 });
    fireEvent.pointerMove(host, { clientX: 160, clientY: 140, pointerId: 5 });
    fireEvent.click(tool());
    await new Promise((r) => setTimeout(r, 30));
    expect(listFrames(doc)).toHaveLength(0);
    fireEvent.pointerUp(host, { clientX: 160, clientY: 140, pointerId: 5 });
    expect(listFrames(doc)).toHaveLength(0);
    expect(other).toBeTruthy();
    await makeMotion(doc);
    // The move and the make are separate steps: one undo removes only the frame.
    key(host, "z", { metaKey: true });
    await waitFor(() => expect(listFrames(doc)).toHaveLength(0));
    expect(nodeJson(doc, c).left).not.toBe(0);
  });

  it("a click whose item read ends during a held move writes nothing", async () => {
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (answer = r))));
    const doc = createCanvasDoc();
    const c = card(doc, WIDE, 0);
    const host = renderHost(doc);
    pick(`canvas-node-${c}`);
    fireEvent.click(tool());
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${c}`), { button: 0, clientX: 100, clientY: 100, pointerId: 6 });
    fireEvent.pointerMove(host, { clientX: 160, clientY: 140, pointerId: 6 });
    answer(new Response(JSON.stringify({ item: WIDE }), { status: 200 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(listFrames(doc)).toHaveLength(0);
    fireEvent.pointerUp(host, { clientX: 160, clientY: 140, pointerId: 6 });
  });

  it("sends an update the sync server's validator accepts, and a peer gets frame and layer", async () => {
    const seed = createCanvasDoc();
    const c = card(seed, WIDE, 0);
    const fork = (from: Y.Doc) => {
      const d = createCanvasDoc();
      Y.applyUpdate(d, Y.encodeStateAsUpdate(from));
      return d;
    };
    const us = fork(seed),
      server = fork(seed),
      peer = fork(seed);
    renderHost(us);
    pick(`canvas-node-${c}`);
    const { frame, kids } = await makeMotion(us);
    const update = Y.encodeStateAsUpdate(us, Y.encodeStateVector(server));
    const resolveItem = (id: string) => (ITEMS.find((i) => i.id === id) as unknown as LayerSourceItem) ?? null;
    expect(updateProblem(server, update, { resolveItem, mediaPathPrefix: "" })).toBeNull();
    Y.applyUpdate(server, update);
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer)));
    expect(getFrame(peer, frame.id)).toMatchObject({ makeType: "motion", presetId: "motion-wide" });
    expect(frameChildren(peer, frame.id).map((k) => k.id)).toEqual([kids[0]!.id]);
  });
});
