import { createCanvasDoc, createFrame, LOCAL, ops, placeGenerationPlaceholder, setFrameMake, setLocked } from "@stash/doc";
import type { SitePlan, SiteState } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CanvasHost } from "@/canvas/CanvasHost";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { ITEM_DROP_EVENT } from "@/maker/site/item-drop";
import { SitePlanner } from "@/maker/site/SitePlanner";
import { rectOf } from "./helpers";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], frames: [], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-6" },
}));
vi.mock("@/agent-ui/store", async (orig) => ({ ...(await orig<object>()), useChatSession: () => chat.session, getSession: () => chat.session, sendChat: vi.fn() }));

const SIZE = { width: 1200, height: 800 }, MAKE = `m_${"c".repeat(32)}`;
const siteState: SiteState = { makeId: MAKE, title: "Shop", canvasId: "c1", frameId: "f1", rev: 0, pages: [], versions: [], spec: null, lastExport: null };
const ITEMS = [FIXTURES.image, FIXTURES.video, FIXTURES.palette] as { id: string }[];
const ROW = { hero: { x: 1150, y: 50 }, gallery: { x: 1150, y: 150 } };
const realEfp = document.elementFromPoint;

let plan: SitePlan, served: { id: string }[];
const host = () => screen.getByTestId("canvas-host");
const card = (doc: Y.Doc, itemId: string, kind: "image" | "video" | "palette", x: number, y: number) =>
  ops.placeItem(doc, { itemId, itemKind: kind, x, y, width: 200, height: 200, cache: { title: itemId } }, LOCAL);
const nodeOf = (doc: Y.Doc, id: string) => (doc.getMap("artboards").get(id) as { toJSON(): Record<string, unknown> } | undefined)?.toJSON();
const world = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());
const refs = (key: string) => plan.sections.find((s) => s.key === key)!.refs.map((r) => r.itemId);
const isSelected = (tid: string) => screen.getByTestId(tid).dataset.selected === "true" || screen.getByTestId(tid).getAttribute("aria-selected") === "true";

function drag(tid: string, from: { x: number; y: number }, to: { x: number; y: number }) {
  fireEvent.pointerDown(screen.getByTestId(tid), { button: 0, clientX: from.x, clientY: from.y, pointerId: 1 });
  for (const f of [0.25, 0.5, 0.75, 1]) fireEvent.pointerMove(host(), { clientX: from.x + (to.x - from.x) * f, clientY: from.y + (to.y - from.y) * f, pointerId: 1 });
  fireEvent.pointerUp(host(), { clientX: to.x, clientY: to.y, pointerId: 1 });
}
const shiftClick = (tid: string, x: number, y: number) => {
  fireEvent.pointerDown(screen.getByTestId(tid), { button: 0, shiftKey: true, clientX: x, clientY: y, pointerId: 2 });
  fireEvent.pointerUp(host(), { clientX: x, clientY: y, pointerId: 2 });
};
function peerEdit(doc: Y.Doc, edit: (peer: Y.Doc) => void) {
  const peer = new Y.Doc(); Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const sv = Y.encodeStateVector(doc); edit(peer);
  act(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, sv)));
  peer.destroy();
}

function renderBoth(doc: Y.Doc, vp = { x: 600, y: 400, zoom: 1 }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["site", MAKE], siteState);
  render(<QueryClientProvider client={client}><CanvasHost canvasId="test" doc={doc} viewportSize={SIZE} initialViewport={vp} /><SitePlanner makeId={MAKE} state={siteState} busy={false} pendingEdits={0} /></QueryClientProvider>);
  host().getBoundingClientRect = () => rectOf(SIZE.width, SIZE.height);
  return { client };
}

beforeEach(() => {
  plan = { sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }, { key: "gallery", type: "gallery", name: "Gallery", brief: "", refs: [] }], palette: null, fontItemIds: [], mode: "static" };
  served = ITEMS;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (url.endsWith("/site/plan")) { if (init?.method === "PUT") plan = JSON.parse(String(init.body)); return json({ plan }); }
    if (url.endsWith("/site")) return json(siteState);
    const hit = served.find((i) => String(url).includes(`/api/items/${i.id}`));
    return hit ? json({ item: hit }) : new Response("{}", { status: 404 });
  }));
  document.elementFromPoint = (x, y) => (x >= 1100 && y < 100 ? screen.queryByTestId("site-plan-section-hero") : x >= 1100 && y < 200 ? screen.queryByTestId("site-plan-section-gallery") : null);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); document.elementFromPoint = realEfp; delete window.stash; });

describe("card-to-section hand-over (N11)", () => {
  it("hands single/multi/palette cards to section without moving or adding undo step; ignores frames/placeholders/locked/missing", async () => {
    const doc = createCanvasDoc(), a = card(doc, "fx-image", "image", -300, 0), pal = card(doc, "fx-palette", "palette", -300, 250);
    const { client } = renderBoth(doc);
    client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
    await screen.findByTestId("site-plan-section-gallery");
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${a}`), { button: 0, clientX: 300, clientY: 400, pointerId: 3 });
    fireEvent.pointerUp(host(), { clientX: 300, clientY: 400, pointerId: 3 });
    fireEvent.keyDown(host(), { key: "ArrowRight" });
    const before = world(doc);
    drag(`canvas-node-${a}`, { x: 310, y: 400 }, ROW.gallery);
    expect(world(doc)).toBe(before);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image"]));
    fireEvent.keyDown(host(), { key: "z", metaKey: true });
    expect(nodeOf(doc, a)!.left).toBe(-300);
    drag(`canvas-node-${pal}`, { x: 300, y: 650 }, ROW.hero);
    await waitFor(() => expect(refs("hero")).toEqual(["fx-palette"]));
    cleanup();

    // Multi-selection ignores frame & peer-locked card; deduplicates; missing reports error.
    const d2 = createCanvasDoc();
    const c1 = card(d2, "fx-image", "image", -400, 0), c2 = card(d2, "fx-video", "video", -100, 0);
    const f = createFrame(d2, { makeType: "board", presetId: "board-free", x: -1600, y: -800, name: "Near" }, LOCAL);
    renderBoth(d2, { x: 600, y: 400, zoom: 0.25 });
    await screen.findByTestId("site-plan-section-gallery");
    shiftClick(`canvas-node-${c1}`, 500, 400); shiftClick(`canvas-node-${c2}`, 575, 400); shiftClick(`maker-frame-${f}`, 200, 200);
    const events: number[] = [];
    screen.getByTestId("site-plan-section-gallery").addEventListener(ITEM_DROP_EVENT, (e) => events.push((e as CustomEvent<unknown[]>).detail.length));
    drag(`canvas-node-${c1}`, { x: 500, y: 400 }, ROW.gallery);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image", "fx-video"]));
    expect(events).toEqual([2]);
    cleanup();

    // Placeholder & frame move normally; locked gives nothing; missing item reports error; N4/N5 still hold.
    const d3 = createCanvasDoc();
    const ph = placeGenerationPlaceholder(d3, { itemId: "fx-image", jobId: "j1", name: "Making", width: 200, height: 200, x: -300, y: 0 }, "agent:test");
    const lk = card(d3, "fx-video", "video", -300, 250); setLocked(d3, [lk], true, LOCAL);
    renderBoth(d3);
    await screen.findByTestId("site-plan-section-gallery");
    plan.sections[1]!.refs = [];
    drag(`canvas-node-${ph}`, { x: 300, y: 400 }, ROW.gallery);
    expect(nodeOf(d3, ph)!.left).not.toBe(-300);
    drag(`canvas-node-${lk}`, { x: 300, y: 650 }, ROW.gallery);
    expect(refs("gallery")).toEqual([]);
    served = [];
    const d4 = createCanvasDoc(), goneCard = card(d4, "fx-image", "image", -300, 0);
    cleanup(); renderBoth(d4); await screen.findByTestId("site-plan-section-gallery");
    drag(`canvas-node-${goneCard}`, { x: 300, y: 400 }, ROW.gallery);
    await waitFor(() => expect(screen.getByTestId("canvas-error").textContent).toContain("Add to section: 1 item(s) are no longer in the library"));
  });

  it("holds open site frame plan during card drag, handles Escape/Delete/peer-delete/narrow/yielded", async () => {
    async function setup({ cache = true, width = SIZE.width, height = SIZE.height, cardY = 0 } = {}) {
      window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
      const doc = createCanvasDoc();
      const f = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: -1500, name: "Site" }, LOCAL);
      setFrameMake(doc, f, MAKE, LOCAL);
      const a = card(doc, "fx-image", "image", -300, cardY);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(["site", MAKE], siteState);
      if (cache) client.setQueryData(itemQueryKey("fx-image"), FIXTURES.image);
      const tree = (d: Y.Doc) => <QueryClientProvider client={client}><CanvasHost canvasId="test" doc={d} viewportSize={{ width, height }} initialViewport={{ x: width / 2, y: 400, zoom: 0.25 }} /></QueryClientProvider>;
      const utils = render(tree(doc));
      host().getBoundingClientRect = () => rectOf(width, height);
      fireEvent.pointerDown(screen.getByTestId(`maker-frame-${f}`), { button: 0, clientX: width / 2, clientY: 25, pointerId: 5 });
      fireEvent.pointerUp(host(), { clientX: width / 2, clientY: 25, pointerId: 5 });
      await screen.findByTestId("site-plan-section-gallery");
      return { doc, f, a, swap: (d: Y.Doc) => utils.rerender(tree(d)) };
    }
    const A = { x: 525, y: 400 };
    const planOpen = () => screen.queryByTestId("site-plan-section-gallery") !== null;
    const pressMove = (id: string) => {
      const el = screen.getByTestId(`canvas-node-${id}`); el.focus();
      fireEvent.pointerDown(el, { button: 0, clientX: A.x, clientY: A.y, pointerId: 1 });
      fireEvent.pointerMove(host(), { clientX: A.x + 200, clientY: A.y + 50, pointerId: 1, altKey: true });
      return el;
    };

    // Real path: hold keeps plan open, hands over, re-selects frame, puts card back.
    const s1 = await setup();
    const b1 = world(s1.doc);
    drag(`canvas-node-${s1.a}`, A, ROW.gallery);
    await waitFor(() => expect(refs("gallery")).toEqual(["fx-image"]));
    expect(world(s1.doc)).toBe(b1);
    expect(isSelected(`maker-frame-${s1.f}`)).toBe(true);
    // Delete during hold prevents hand-over; Escape cancels hold.
    const el = pressMove(s1.a);
    fireEvent.keyDown(el, { key: "Delete" });
    expect(screen.getByTestId("canvas-error").textContent).toBe("Delete did nothing while a drag was held. Try again.");
    fireEvent.keyDown(el, { key: "ArrowRight" });
    fireEvent.keyDown(el, { key: "d", metaKey: true });
    plan.sections[1]!.refs = [];
    fireEvent.pointerMove(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    fireEvent.pointerUp(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    await new Promise((r) => setTimeout(r, 40));
    expect(refs("gallery")).toEqual([]);
    expect(screen.getByTestId("canvas-error").textContent).toBe("Duplicate did nothing while a drag was held. Try again.");
    cleanup();

    // Escape, cancel, doc swap, peer-delete end hold; narrow/yielded never hold.
    const s2 = await setup();
    pressMove(s2.a);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(planOpen()).toBe(false);
    expect(isSelected(`canvas-node-${s2.a}`)).toBe(true);
    cleanup();

    const s3 = await setup();
    pressMove(s3.a);
    peerEdit(s3.doc, (peer) => ops.deleteNodes(peer, [s3.f], LOCAL));
    expect(planOpen()).toBe(false);
    fireEvent.pointerUp(host(), { clientX: ROW.gallery.x, clientY: ROW.gallery.y, pointerId: 1 });
    expect(isSelected(`canvas-node-${s3.a}`)).toBe(true);
    cleanup();

    const s4 = await setup({ width: 390 });
    expect(screen.getByTestId("site-plan-section-gallery").closest("[hidden]")).not.toBeNull();
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${s4.a}`), { button: 0, clientX: 120, clientY: 400, pointerId: 1 });
    expect(planOpen()).toBe(false);
    cleanup();

    const s5 = await setup({ height: 340, cardY: -1000 });
    expect(screen.getByTestId("maker-inspector-open")).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId(`canvas-node-${s5.a}`), { button: 0, clientX: 525, clientY: 150, pointerId: 1 });
    expect(planOpen()).toBe(false);
  });
});
