/**
 * N11: a card already on the canvas, dragged and released over a site plan section row, gives its library item to that
 * section as a tray drop does (same ITEM_DROP_EVENT, same planner storage), and goes back to where the drag started
 * with no undo step. Release elsewhere still moves it; N4 (into a frame) and N5 (snap) are unchanged.
 * jsdom has no layout: document.elementFromPoint is stubbed so the planner rows sit in a band at the host's right edge.
 * All items are fixtures (no library data).
 */
import { createCanvasDoc, createFrame, LOCAL, ops, placeGenerationPlaceholder, setFrameMake, setLocked } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import type { SitePlan, SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { ITEM_DROP_EVENT } from "@/maker/site/item-drop";
import { SitePlanner } from "@/maker/site/SitePlanner";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], frames: [], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-5" },
}));
vi.mock("@/agent-ui/store", async (orig) => ({ ...(await orig<object>()), useChatSession: () => chat.session, getSession: () => chat.session, sendChat: vi.fn() }));

const SIZE = { width: 1200, height: 800 };
const MAKE = `m_${"c".repeat(32)}`;
const siteState: SiteState = { makeId: MAKE, title: "Shop", canvasId: "c1", frameId: "f1", rev: 0, pages: [], versions: [], spec: null, lastExport: null };
const ITEMS = [FIXTURES.image, FIXTURES.video, FIXTURES.palette] as { id: string }[];

let plan: SitePlan;
let served: { id: string }[];
function mockFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/site/plan")) {
        if (init?.method === "PUT") plan = JSON.parse(String(init.body));
        return json({ plan });
      }
      if (url.endsWith("/site")) return json(siteState);
      const hit = served.find((i) => String(url).includes(`/api/items/${i.id}`));
      return hit ? json({ item: hit }) : new Response("{}", { status: 404 });
    }),
  );
}

/** The canvas host and, beside it, the real site planner; the rows answer elementFromPoint at x ≥ 1100. */
function renderBoth(doc: Y.Doc, vp = { x: 600, y: 400, zoom: 1 }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["site", MAKE], siteState);
  const utils = render(
    <QueryClientProvider client={client}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={vp} />
      <SitePlanner makeId={MAKE} state={siteState} busy={false} pendingEdits={0} />
    </QueryClientProvider>,
  );
  host().getBoundingClientRect = () => ({ left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, width: SIZE.width, height: SIZE.height, x: 0, y: 0, toJSON: () => ({}) });
  return { ...utils, client };
}
const host = () => screen.getByTestId("canvas-host");
const ROW = { hero: { x: 1150, y: 50 }, gallery: { x: 1150, y: 150 } };
const realElementFromPoint = document.elementFromPoint;
beforeEach(() => {
  plan = {
    sections: [
      { key: "hero", type: "hero", name: "Hero", brief: "", refs: [] },
      { key: "gallery", type: "gallery", name: "Gallery", brief: "", refs: [] },
    ],
    palette: null,
    fontItemIds: [],
    mode: "static",
  };
  served = ITEMS;
  mockFetch();
  document.elementFromPoint = (x: number, y: number) =>
    x >= 1100 && y < 100 ? screen.queryByTestId("site-plan-section-hero") : x >= 1100 && y < 200 ? screen.queryByTestId("site-plan-section-gallery") : null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.elementFromPoint = realElementFromPoint;
  delete window.stash;
});

const card = (doc: Y.Doc, itemId: string, kind: "image" | "video" | "palette", x: number, y: number) =>
  ops.placeItem(doc, { itemId, itemKind: kind, x, y, width: 200, height: 200, cache: { title: itemId } }, LOCAL);
const nodeOf = (doc: Y.Doc, id: string) => (doc.getMap("artboards").get(id) as { toJSON(): Record<string, unknown> } | undefined)?.toJSON();
const world = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());
/** A real-looking drag: press, several moves, release at the end point. */
function drag(testId: string, from: { x: number; y: number }, to: { x: number; y: number }, extra: Record<string, unknown> = {}) {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, clientX: from.x, clientY: from.y, pointerId: 1, ...extra });
  for (const f of [0.25, 0.5, 0.75, 1]) fireEvent.pointerMove(host(), { clientX: from.x + (to.x - from.x) * f, clientY: from.y + (to.y - from.y) * f, pointerId: 1 });
  fireEvent.pointerUp(host(), { clientX: to.x, clientY: to.y, pointerId: 1 });
}
const shiftClick = (testId: string, x: number, y: number) => {
  fireEvent.pointerDown(screen.getByTestId(testId), { button: 0, shiftKey: true, clientX: x, clientY: y, pointerId: 2 });
  fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 2 });
};
const isSelected = (testId: string) => screen.getByTestId(testId).dataset.selected === "true" || screen.getByTestId(testId).getAttribute("aria-selected") === "true";
/** An edit made on a second replica (a peer) and applied to `doc`, as sync would. */
function peerEdit(doc: Y.Doc, edit: (peer: Y.Doc) => void) {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const sv = Y.encodeStateVector(doc);
  edit(peer);
  act(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, sv)));
  peer.destroy();
}
const refs = (key: string) => plan.sections.find((s) => s.key === key)!.refs.map((r) => r.itemId);
const rowReady = () => screen.findByTestId("site-plan-section-gallery");

describe("drag a canvas card into a site plan section (N11)", () => {
  it("adds the card's item to the section, puts the card back and leaves no undo step", async () => {
    const doc = createCanvasDoc();
    const a = card(doc, "fx-image", "image", -300, 0); // screen 300,400
    const { client } = renderBoth(doc);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    await rowReady();
    // A nudge first: the step after the hand-over must still be the nudge.
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 300, clientY: 400, pointerId: 3 });
    fireEvent.pointerUp(host(), { clientX: 300, clientY: 400, pointerId: 3 });
    fireEvent.keyDown(host(), { key: "ArrowRight" });
    expect(nodeOf(doc, a)!.left).toBe(-290);
    const before = world(doc);
    drag(`canvas-node-${a}`, { x: 310, y: 400 }, ROW.gallery);
    expect(world(doc)).toBe(before);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image"]));
    expect(refs("hero")).toEqual([]);
    fireEvent.keyDown(host(), { key: "z", metaKey: true });
    expect(nodeOf(doc, a)!.left).toBe(-300);
  });

  it("released elsewhere on the canvas, the card moves as before and the plan is unchanged", async () => {
    const doc = createCanvasDoc();
    const a = card(doc, "fx-image", "image", -300, 0);
    renderBoth(doc);
    await rowReady();
    drag(`canvas-node-${a}`, { x: 300, y: 400 }, { x: 700, y: 500 });
    expect([nodeOf(doc, a)!.left, nodeOf(doc, a)!.top]).toEqual([100, 100]);
    fireEvent.keyDown(host(), { key: "z", metaKey: true });
    expect(nodeOf(doc, a)!.left).toBe(-300);
    expect(refs("hero")).toEqual([]);
    expect(refs("gallery")).toEqual([]);
  });

  it("gives every selected card in one event and ignores a frame in the selection", async () => {
    const doc = createCanvasDoc();
    const a = card(doc, "fx-image", "image", -400, 0); // screen 500,400 at zoom 0.25
    const b = card(doc, "fx-video", "video", -100, 0); // screen 575,400
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: -1600, y: -800, name: "Near" }, LOCAL);
    renderBoth(doc, { x: 600, y: 400, zoom: 0.25 });
    await rowReady();
    shiftClick(`canvas-node-${a}`, 500, 400);
    shiftClick(`canvas-node-${b}`, 575, 400);
    shiftClick(`maker-frame-${f}`, 200, 200);
    expect([isSelected(`canvas-node-${a}`), isSelected(`canvas-node-${b}`), isSelected(`maker-frame-${f}`)]).toEqual([true, true, true]);
    const events: number[] = [];
    screen.getByTestId("site-plan-section-gallery").addEventListener(ITEM_DROP_EVENT, (e) => events.push((e as CustomEvent<unknown[]>).detail.length));
    const before = world(doc);
    drag(`canvas-node-${a}`, { x: 500, y: 400 }, ROW.gallery);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image", "fx-video"]));
    expect(events).toEqual([2]);
    expect(world(doc)).toBe(before);
  });

  it("a card a peer locks during the drag is left out of the hand-over (W4)", async () => {
    const doc = createCanvasDoc();
    const a = card(doc, "fx-image", "image", -400, 0);
    const b = card(doc, "fx-video", "video", -100, 0);
    renderBoth(doc, { x: 600, y: 400, zoom: 0.25 });
    await rowReady();
    shiftClick(`canvas-node-${a}`, 500, 400);
    shiftClick(`canvas-node-${b}`, 575, 400);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 500, clientY: 400, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: 700, clientY: 300, pointerId: 1 });
    peerEdit(doc, (peer) => setLocked(peer, [b], true, LOCAL));
    fireEvent.pointerMove(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    fireEvent.pointerUp(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image"]));
    expect(nodeOf(doc, b)!.locked).toBe(true);
  });

  it("a selection with no card (a frame) behaves as today: it moves and nothing is given", async () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "One" }, LOCAL);
    renderBoth(doc, { x: 600, y: 400, zoom: 0.25 });
    await rowReady();
    const leftBefore = nodeOf(doc, f)!.left as number;
    drag(`maker-frame-${f}`, { x: 600, y: 400 }, ROW.gallery);
    expect(nodeOf(doc, f)!.left).toBe(leftBefore + (1150 - 600) * 4);
    await new Promise((r) => setTimeout(r, 30));
    expect(refs("gallery")).toEqual([]);
  });

  it("gives an item of another kind (a palette) as the tray does: the planner accepts every kind", async () => {
    const doc = createCanvasDoc();
    const a = card(doc, "fx-palette", "palette", -300, 0);
    renderBoth(doc);
    await rowReady();
    drag(`canvas-node-${a}`, { x: 300, y: 400 }, ROW.hero);
    await waitFor(() => expect(refs("hero")).toEqual(["fx-palette"]));
  });

  it("a duplicate reference stays one reference", async () => {
    plan.sections[1]!.refs = [{ itemId: "fx-image", part: null, role: "component" }];
    const doc = createCanvasDoc();
    const a = card(doc, "fx-image", "image", -300, 0);
    const b = card(doc, "fx-video", "video", -300, 250);
    renderBoth(doc);
    await rowReady();
    drag(`canvas-node-${a}`, { x: 300, y: 400 }, ROW.gallery);
    drag(`canvas-node-${b}`, { x: 300, y: 650 }, ROW.gallery);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image", "fx-video"]));
    drag(`canvas-node-${a}`, { x: 300, y: 400 }, ROW.gallery);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-video", "fx-image"]));
  });

  it("a generation placeholder is not given: it moves as today", async () => {
    const doc = createCanvasDoc();
    const p = placeGenerationPlaceholder(doc, { itemId: "fx-image", jobId: "job-1", name: "Making", width: 200, height: 200, x: -300, y: 0 }, "agent:test");
    renderBoth(doc);
    await rowReady();
    const leftBefore = nodeOf(doc, p)!.left as number;
    drag(`canvas-node-${p}`, { x: 600 + leftBefore, y: 400 }, ROW.gallery);
    expect(nodeOf(doc, p)!.left).toBe(leftBefore + 1150 - (600 + leftBefore));
    await new Promise((r) => setTimeout(r, 30));
    expect(refs("gallery")).toEqual([]);
  });

  it("a locked card is not dragged and gives nothing", async () => {
    const doc = createCanvasDoc();
    const a = card(doc, "fx-image", "image", -300, 0);
    setLocked(doc, [a], true, LOCAL);
    renderBoth(doc);
    await rowReady();
    const before = world(doc);
    drag(`canvas-node-${a}`, { x: 300, y: 400 }, ROW.gallery);
    await new Promise((r) => setTimeout(r, 30));
    expect(world(doc)).toBe(before);
    expect(refs("gallery")).toEqual([]);
  });

  it("a card whose item is gone changes nothing and says why", async () => {
    served = [];
    const doc = createCanvasDoc();
    const a = card(doc, "fx-image", "image", -300, 0);
    renderBoth(doc);
    await rowReady();
    const before = world(doc);
    drag(`canvas-node-${a}`, { x: 300, y: 400 }, ROW.gallery);
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("Add to section: 1 item(s) are no longer in the library"));
    expect(world(doc)).toBe(before);
    expect(refs("gallery")).toEqual([]);
  });

  it("N4 still holds: a card released over a frame (not over a row) becomes its layer", async () => {
    const doc = createCanvasDoc();
    createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    const c = card(doc, "fx-image", "image", 1400, 0); // screen 950 at zoom 0.25
    renderBoth(doc, { x: 600, y: 400, zoom: 0.25 });
    await rowReady();
    drag(`canvas-node-${c}`, { x: 950, y: 400 }, { x: 800, y: 400 });
    await waitFor(() => expect(nodeOf(doc, c)?.type).toBe("layer"));
    expect(refs("gallery")).toEqual([]);
  });

  it("N5 still holds: a card dropped near another card snaps to its edge", async () => {
    const doc = createCanvasDoc();
    card(doc, "fx-image", "image", 0, 0); // box -100..100
    const b = card(doc, "fx-video", "video", 400, 300);
    renderBoth(doc);
    await rowReady();
    act(() => void drag(`canvas-node-${b}`, { x: 1000, y: 700 }, { x: 804, y: 700 }));
    expect((nodeOf(doc, b)!.left as number) - 100).toBe(100);
  });
});

describe("the real path: the plan open in the inspector for a selected site frame (N11)", () => {
  /**
   * A site frame with a make, and a card; only the CanvasHost is mounted, so the rows exist only in its site panel.
   * The frame's top edge is at screen y 25 and the card's centre 75px left of the middle (525 at the default width).
   */
  async function setup({ cache = true, width = SIZE.width, height = SIZE.height, cardY = 0 } = {}) {
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: -1500, name: "Site" }, LOCAL);
    setFrameMake(doc, f, MAKE, LOCAL);
    const a = card(doc, "fx-image", "image", -300, cardY);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["site", MAKE], siteState);
    if (cache) client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    const tree = (d: Y.Doc) => (
      <QueryClientProvider client={client}>
        <CanvasHost canvasId="test" doc={d} viewportSize={{ width, height }} initialViewport={{ x: width / 2, y: 400, zoom: 0.25 }} />
      </QueryClientProvider>
    );
    const utils = render(tree(doc));
    host().getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}) });
    // Select the site frame (a click on it): its panel mounts the planner in the inspector.
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${f}`), { button: 0, clientX: width / 2, clientY: 25, pointerId: 5 });
    fireEvent.pointerUp(host(), { clientX: width / 2, clientY: 25, pointerId: 5 });
    await screen.findByTestId("site-plan-section-gallery");
    return { doc, f, a, client, swap: (d: Y.Doc) => utils.rerender(tree(d)) };
  }
  const A = { x: 525, y: 400 };
  /** Press card `id` (focused, as a real press focuses it) and move it a little: the gesture is held. */
  const pressAndMove = (id: string, at = A) => {
    const el = screen.getByTestId(`canvas-node-${id}`);
    el.focus();
    fireEvent.pointerDown(el, { button: 0, clientX: at.x, clientY: at.y, pointerId: 1 });
    fireEvent.pointerMove(host(), { clientX: at.x + 200, clientY: at.y + 50, pointerId: 1, altKey: true });
    return el;
  };
  const release = (at: { x: number; y: number }) => fireEvent.pointerUp(host(), { clientX: at.x, clientY: at.y, pointerId: 1, altKey: true });
  const planOpen = () => screen.queryByTestId("site-plan-section-gallery") !== null;

  it("keeps the plan open through the drag, adds the reference, selects the frame again and puts the card back", async () => {
    const { doc, f, a } = await setup();
    const before = world(doc);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 525, clientY: 400, pointerId: 1 });
    // The press selects the card at once (base behaviour); the plan stays open for the held frame.
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    for (const p of [{ x: 700, y: 300 }, { x: 1000, y: 200 }, ROW.gallery]) fireEvent.pointerMove(host(), { clientX: p.x, clientY: p.y, pointerId: 1 });
    expect(planOpen()).toBe(true);
    fireEvent.pointerUp(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image"]));
    expect(world(doc)).toBe(before);
    expect(planOpen()).toBe(true);
    expect(isSelected(`maker-frame-${f}`)).toBe(true);
    expect(isSelected(`canvas-node-${a}`)).toBe(false);
  });

  it("a second card goes to another section without selecting the frame again", async () => {
    const { doc, a } = await setup();
    const b = card(doc, "fx-palette", "palette", -300, 600); // screen 525,550
    drag(`canvas-node-${a}`, A, ROW.gallery);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image"]));
    drag(`canvas-node-${b}`, { x: 525, y: 550 }, ROW.hero);
    await waitFor(() => expect(refs("hero")).toEqual(["fx-palette"]));
    expect(planOpen()).toBe(true);
  });

  it("reads an item that is not cached before it gives it: no event until the read answers", async () => {
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    const base = vi.mocked(fetch);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/api/items/fx-image")) await gate;
      return base(url, init);
    }));
    const { doc, a, client } = await setup({ cache: false });
    expect(client.getQueryData(itemQueryKey("fx-image"))).toBeUndefined();
    const events: unknown[] = [];
    screen.getByTestId("site-plan-section-gallery").addEventListener(ITEM_DROP_EVENT, (e) => events.push(e));
    const before = world(doc);
    drag(`canvas-node-${a}`, A, ROW.gallery);
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toHaveLength(0);
    expect(refs("gallery")).toEqual([]);
    await act(async () => answer());
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image"]));
    expect(events).toHaveLength(1);
    expect(world(doc)).toBe(before);
  });

  it("released on the canvas, the card moves and stays selected as today; the hold ends", async () => {
    const { doc, a } = await setup();
    drag(`canvas-node-${a}`, A, { x: 625, y: 500 });
    expect([nodeOf(doc, a)!.left, nodeOf(doc, a)!.top]).toEqual([100, 400]);
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    expect(planOpen()).toBe(false);
    expect(refs("gallery")).toEqual([]);
  });

  it("a plain click on a card still selects it", async () => {
    const { a } = await setup();
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 525, clientY: 400, pointerId: 1 });
    fireEvent.pointerUp(host(), { clientX: 525, clientY: 400, pointerId: 1 });
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    expect(planOpen()).toBe(false);
  });

  it("Escape during the drag puts the card back and keeps it selected; the hold ends", async () => {
    const { doc, a } = await setup();
    const before = world(doc);
    pressAndMove(a);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(world(doc)).toBe(before);
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    expect(planOpen()).toBe(false);
    expect(refs("gallery")).toEqual([]);
  });

  it("pointer cancel and lost capture end the hold with the card selected", async () => {
    const { a } = await setup();
    pressAndMove(a);
    fireEvent.pointerCancel(host(), { pointerId: 1 });
    expect(planOpen()).toBe(false);
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 525, clientY: 400, pointerId: 1 });
    fireEvent.lostPointerCapture(host(), { pointerId: 1 });
    expect(planOpen()).toBe(false);
  });

  it("a doc switch during the held drag ends the hold", async () => {
    const { doc, a, swap } = await setup();
    pressAndMove(a);
    expect(planOpen()).toBe(true);
    const next = new Y.Doc();
    Y.applyUpdate(next, Y.encodeStateAsUpdate(doc));
    swap(next);
    expect(planOpen()).toBe(false);
  });

  // Canvas audit B01: the held drag owns the undo step, so Delete, the nudge keys and Cmd+D write nothing until it ends.
  it("Delete during the held drag deletes nothing, never the frame", async () => {
    const { doc, f, a } = await setup();
    const el = pressAndMove(a);
    fireEvent.keyDown(el, { key: "Delete" });
    release({ x: 725, y: 450 });
    expect(nodeOf(doc, f)).toBeTruthy();
    expect(nodeOf(doc, a)).toBeTruthy();
  });

  it("ArrowRight during the held drag nudges nothing, never the frame", async () => {
    const { doc, f, a } = await setup();
    const frameLeft = nodeOf(doc, f)!.left;
    const el = pressAndMove(a);
    const cardLeft = nodeOf(doc, a)!.left as number;
    fireEvent.keyDown(el, { key: "ArrowRight" });
    expect(nodeOf(doc, a)!.left).toBe(cardLeft);
    release({ x: 725, y: 450 });
    expect(nodeOf(doc, f)!.left).toBe(frameLeft);
  });

  it("Cmd+D during the held drag duplicates nothing, never the frame", async () => {
    const { doc, a } = await setup();
    const el = pressAndMove(a);
    fireEvent.keyDown(el, { key: "d", metaKey: true });
    release({ x: 725, y: 450 });
    const types = Object.values(doc.getMap("artboards").toJSON() as Record<string, { type: string }>).map((n) => n.type).sort();
    expect(types).toEqual(["frame", "item"]);
  });

  // Review WARN B01/N11 (memory/decisions.md, N11a): Delete during the hold prevents the drop, as Escape does. The
  // section write is outside canvas Undo, so a refused Delete must not end in a reference the user cannot take back.
  it.each([
    ["the Delete key", (el: HTMLElement) => fireEvent.keyDown(el, { key: "Delete" })],
    ["the Backspace key", (el: HTMLElement) => fireEvent.keyDown(el, { key: "Backspace" })],
    ["the toolbar Delete", () => fireEvent.click(screen.getByTestId("canvas-tool-delete"))],
  ])("%s during the hold, then a release over a section, adds nothing and puts the card back", async (_, press) => {
    const { doc, a } = await setup();
    const before = world(doc);
    const el = pressAndMove(a);
    press(el);
    for (const p of [{ x: 1000, y: 200 }, ROW.gallery]) fireEvent.pointerMove(host(), { clientX: p.x, clientY: p.y, pointerId: 1 });
    expect(planOpen()).toBe(true);
    fireEvent.pointerUp(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    await new Promise((done) => setTimeout(done, 50));
    expect(refs("gallery")).toEqual([]);
    expect(world(doc)).toBe(before);
    expect(screen.getByTestId("canvas-error").textContent).toBe("Delete did nothing while a drag was held. Try again.");
  });

  it("Delete, then Escape, then Cmd+Z leaves the frame intact", async () => {
    const { doc, f, a } = await setup();
    const frame = JSON.stringify(nodeOf(doc, f));
    const el = pressAndMove(a);
    fireEvent.keyDown(el, { key: "Delete" });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(host(), { key: "z", metaKey: true });
    expect(JSON.stringify(nodeOf(doc, f))).toBe(frame);
  });

  it("a lost release, then a Shift-press on another card, selects both cards (not the frame)", async () => {
    const { doc, f, a } = await setup();
    let b!: string;
    act(() => void (b = card(doc, "fx-video", "video", -300, 600)));
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 525, clientY: 400, pointerId: 1 });
    fireEvent.blur(window);
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${b}`), { button: 0, clientX: 525, clientY: 550, pointerId: 1, shiftKey: true });
    fireEvent.pointerUp(host(), { clientX: 525, clientY: 550, pointerId: 1 });
    expect([isSelected(`canvas-node-${a}`), isSelected(`canvas-node-${b}`), isSelected(`maker-frame-${f}`)]).toEqual([true, true, false]);
  });

  it("narrow with the inspector collapsed: the rows are hidden, so no hold and the card selects at once", async () => {
    const { a } = await setup({ width: 390 });
    expect(screen.getByTestId("site-plan-section-gallery").closest("[hidden]")).not.toBeNull();
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 120, clientY: 400, pointerId: 1 });
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    expect(planOpen()).toBe(false);
    fireEvent.pointerUp(host(), { clientX: 120, clientY: 400, pointerId: 1 });
  });

  it("wide with the inspector yielded (too short): no hold and the card selects at once", async () => {
    const { a } = await setup({ height: 340, cardY: -1000 }); // card centre at screen 525,150
    expect(screen.getByTestId("maker-inspector-open")).toBeTruthy();
    expect(screen.getByTestId("site-plan-section-gallery").closest("[hidden]")).not.toBeNull();
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 525, clientY: 150, pointerId: 1 });
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    expect(planOpen()).toBe(false);
    fireEvent.pointerUp(host(), { clientX: 525, clientY: 150, pointerId: 1 });
  });

  it("a frame a peer deletes during the drag: the plan closes, the release is a move and the card stays selected", async () => {
    const { doc, f, a } = await setup();
    pressAndMove(a);
    expect(planOpen()).toBe(true);
    peerEdit(doc, (peer) => ops.deleteNodes(peer, [f], LOCAL));
    expect(nodeOf(doc, f)).toBeUndefined();
    expect(planOpen()).toBe(false);
    fireEvent.pointerMove(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    release(ROW.gallery);
    expect(isSelected(`canvas-node-${a}`)).toBe(true);
    expect(nodeOf(doc, a)!.left).not.toBe(-300);
    expect(screen.queryByTestId("canvas-error")).toBeNull();
  });

  it("a card a peer locks during the hold is not handed over (W4)", async () => {
    const { doc, a } = await setup();
    pressAndMove(a);
    peerEdit(doc, (peer) => setLocked(peer, [a], true, LOCAL));
    fireEvent.pointerMove(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    release(ROW.gallery);
    await new Promise((r) => setTimeout(r, 30));
    expect(refs("gallery")).toEqual([]);
    expect(nodeOf(doc, a)!.locked).toBe(true);
  });

  it("known limit: with several cards selected no site plan is open, so there is no row to drop on", async () => {
    const { doc, a } = await setup();
    const b = card(doc, "fx-video", "video", -300, 600); // screen 525,550
    shiftClick(`canvas-node-${a}`, 525, 400);
    shiftClick(`canvas-node-${b}`, 525, 550);
    await waitFor(() => expect(screen.queryByTestId("site-plan-section-gallery")).toBeNull());
  });
});
