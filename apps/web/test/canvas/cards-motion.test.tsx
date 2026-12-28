import {
  addCard, addCardRow, addLayer, agentOrigin, applyMembership, cardView, createCanvasDoc, createFrame, createSection,
  entityProblem, frameChildren, getCard, getFrame, listCards, listFrames, LOCAL, ops, orderMembership, planCardToLayer,
  setCardRow, setLocked, updateProblem, type LayerSourceItem,
} from "@stash/doc";
import { WORLD_LIMIT, type StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { cardToMotion, motionPresetFor } from "@/maker-canvas/card-to-motion";
import { dragNode, flush, nodeJson, pickNode, pressKey, redoKey, renderHost, stubFetch, undoKey } from "./helpers";
import { moreTool } from "./more-tool";

const SIZE = { width: 1440, height: 900 };
const view = (doc: Y.Doc, id: string) => cardView(getCard(doc, id)!);
const typeBlur = (el: HTMLElement, value: string) => { fireEvent.focus(el); fireEvent.change(el, { target: { value } }); fireEvent.blur(el); };
const mkImg = (id: string, width: number | null, height: number | null): StashItem =>
  ({ ...FIXTURES.image, id, title: `Image ${id}`, payload: { ...FIXTURES.image.payload, width, height } }) as StashItem;
const WIDE = mkImg("fx-wide", 1600, 900), TALL = mkImg("fx-tall", 900, 1600), SQUARE = mkImg("fx-square", 1000, 1000), VIDEO = FIXTURES.video as StashItem;
const ITEMS = [WIDE, TALL, SQUARE, VIDEO], ITEMS_MAP = Object.fromEntries(ITEMS.map((i) => [i.id, i]));
const ok = (item: StashItem) => new Response(JSON.stringify({ item }), { status: 200 });
const fork = (from: Y.Doc) => { const d = createCanvasDoc(); Y.applyUpdate(d, Y.encodeStateAsUpdate(from)); return d; };
const rectOfNode = (n: { left: number; top: number; width: number; height: number; scaleX?: number; scaleY?: number }) => {
  const w = n.width * (n.scaleX || 1), h = n.height * (n.scaleY || 1);
  return { l: n.left - w / 2, t: n.top - h / 2, r: n.left + w / 2, b: n.top + h / 2 };
};
const overlaps = (a: ReturnType<typeof rectOfNode>, b: ReturnType<typeof rectOfNode>) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const placeItemCard = (doc: Y.Doc, item: StashItem, x: number, y = 0) => {
  const p = item.payload as { width: number; height: number };
  return ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x, y, cache: { title: item.title, width: p.width, height: p.height } }, LOCAL);
};
const motionTool = () => moreTool("canvas-tool-motion");
const notice = () => screen.queryByTestId("canvas-error")?.textContent ?? "";

function holdWide() {
  let answer: ((r: Response) => void) | undefined;
  vi.stubGlobal("fetch", vi.fn((url: unknown) => (String(url).endsWith(`/api/items/${WIDE.id}`) ? new Promise<Response>((r) => (answer = r)) : Promise.resolve(new Response("{}", { status: 404 })))));
  return { answer: async (r: Response) => { expect(answer).toBeDefined(); await act(async () => answer!(r)); } };
}

beforeEach(() => { localStorage.clear(); stubFetch(ITEMS_MAP); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.stash; });

describe("note and checklist cards", () => {
  it("moves an unselected card by its header mark and keeps the selection when the sync status is pressed", () => {
    const doc = createCanvasDoc(), id = addCard(doc, { cardKind: "note", title: "Plan", x: 0, y: 0 }, LOCAL), { host } = renderHost(doc, { viewportSize: SIZE });
    const card = screen.getByTestId(`canvas-card-${id}`), mark = card.querySelector("header > svg")!;
    fireEvent.pointerDown(mark, { button: 0, pointerId: 1, clientX: 600, clientY: 360 });
    fireEvent.pointerMove(host, { pointerId: 1, clientX: 640, clientY: 390 }); fireEvent.pointerUp(host, { pointerId: 1, clientX: 640, clientY: 390 });
    expect([getCard(doc, id)!.left, getCard(doc, id)!.top, card.dataset.selected]).toEqual([40, 30, "true"]);
    fireEvent.pointerDown(screen.getByTestId("canvas-status"), { button: 0, pointerId: 2 }); fireEvent.pointerUp(host, { pointerId: 2 });
    expect(card.dataset.selected).toBe("true");
  });

  it("creates, edits, ticks, adds/deletes rows, syncs agent updates, locks, fits, moves, resizes, undoes and lists in Layers", async () => {
    const doc = createCanvasDoc(), { host } = renderHost(doc, { viewportSize: SIZE });
    fireEvent.click(screen.getByTestId("canvas-tool-new-frame")); fireEvent.click(screen.getByTestId("canvas-tool-add-note"));
    const [note] = listCards(doc), noteEl = screen.getByTestId(`canvas-card-${note!.id}`);
    typeBlur(within(noteEl).getByTestId("canvas-card-title"), "Plan");
    typeBlur(within(noteEl).getByTestId("canvas-card-body-text"), "Ship the cards");
    expect(getCard(doc, note!.id)).toMatchObject({ title: "Plan", body: "Ship the cards" });
    expect([noteEl.getAttribute("aria-label"), screen.getByTestId("canvas-status").textContent]).toEqual(["Note · Plan", "Local · 1 item"]);
    undoKey(host); expect(getCard(doc, note!.id)).toMatchObject({ title: "Plan", body: "" });
    cleanup();

    const d2 = createCanvasDoc(), listId = addCard(d2, { cardKind: "checklist", title: "Today", rows: [{ text: "One" }, { text: "Two" }], x: 0, y: 0 }, LOCAL);
    const r2 = renderHost(d2, { viewportSize: SIZE }), el = screen.getByTestId(`canvas-card-${listId}`), [one, two] = view(d2, listId).rows!;
    fireEvent.click(within(el).getByTestId(`canvas-card-tick-${one!.id}`));
    expect(within(el).getByTestId("canvas-card-progress").textContent).toBe("1/2");
    typeBlur(within(el).getByTestId(`canvas-card-row-text-${two!.id}`), "Two, edited");
    fireEvent.click(within(el).getByTestId("canvas-card-add-row"));
    const rows = view(d2, listId).rows!;
    expect([rows.length, document.activeElement]).toEqual([3, within(el).getByTestId(`canvas-card-row-text-${rows[2]!.id}`)]);
    fireEvent.click(within(el).getByTestId(`canvas-card-delete-${one!.id}`));
    expect(view(d2, listId).rows!.map((r) => r.id)).toEqual([two!.id, rows[2]!.id]);
    undoKey(r2.host); expect(view(d2, listId).rows!.map((r) => r.text)).toEqual(["One", "Two, edited", ""]);
    act(() => { setCardRow(d2, listId, one!.id, { done: true }, agentOrigin("dock")); addCardRow(d2, listId, { text: "From agent" }, agentOrigin("dock")); });
    expect(within(el).getByDisplayValue("From agent")).toBeTruthy();

    dragNode(`canvas-card-${listId}`, [720, 400], [760, 430]);
    expect(getCard(d2, listId)).toMatchObject({ left: 40, top: 30 });
    const w0 = getCard(d2, listId)!.width;
    dragNode(`canvas-card-resize-${listId}-e`, [900, 430], [960, 430], { pointerId: 3 });
    expect(getCard(d2, listId)!.width).toBeGreaterThan(w0);
    pressKey(r2.host, "Delete"); expect(getCard(d2, listId)).toBeNull();
    undoKey(r2.host); expect(getCard(d2, listId)).toBeTruthy();
    redoKey(r2.host); expect(getCard(d2, listId)).toBeNull();
    undoKey(r2.host); expect(getCard(d2, listId)).toBeTruthy();
    pickNode(`canvas-card-${listId}`, 4); fireEvent.click(moreTool("canvas-tool-lock"));
    const lockedEl = screen.getByTestId(`canvas-card-${listId}`);
    expect([(within(lockedEl).getByTestId("canvas-card-title") as HTMLInputElement).readOnly, within(lockedEl).queryByTestId("canvas-card-add-row")]).toEqual([true, null]);
    const at = { left: getCard(d2, listId)!.left, top: getCard(d2, listId)!.top };
    dragNode(`canvas-card-${listId}`, [760, 430], [820, 480], { pointerId: 5 }); pressKey(r2.host, "Delete");
    expect(getCard(d2, listId)).toMatchObject(at);
    act(() => (d2.getMap("artboards").get(listId) as Y.Map<unknown>).set("visible", false));
    expect(screen.queryByTestId(`canvas-card-${listId}`)).toBeNull();
    cleanup();

    const d3 = createCanvasDoc(), far = addCard(d3, { cardKind: "note", title: "Far", x: 5000, y: 3000 }, LOCAL);
    const frameId = createFrame(d3, { makeType: "board", presetId: "board-free", x: 600, y: 0, name: "Board" }, LOCAL);
    const loose = addCard(d3, { cardKind: "note", title: "Loose", x: 0, y: 0 }, LOCAL);
    renderHost(d3, { viewportSize: SIZE });
    expect(screen.queryByTestId(`canvas-card-${far}`)).toBeNull();
    dragNode(`canvas-card-${loose}`, [720, 450], [1320, 450]);
    expect([getCard(d3, loose)!.parentId !== frameId, entityProblem("artboards", loose, nodeJson(d3, loose)!)]).toEqual([true, null]);
    fireEvent.click(moreTool("canvas-tool-fit"));
    expect(screen.getByTestId(`canvas-card-${far}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-layers"));
    expect((await screen.findByTestId(`canvas-layer-row-${loose}`)).textContent).toContain("Note · Loose");

    const { buildLayerRows } = await import("@/canvas/sidebar/layer-tree");
    const { moveAmong, siblingsOf, commitRename, editStart } = await import("@/canvas/sidebar/layer-edit");
    const rowsFn = () => buildLayerRows({ frames: [], children: new Map(), items: [], sections: [], canvasCards: listCards(d3) });
    commitRename(d3, editStart(d3, loose)!, "Note · Loose", "Research");
    expect(getCard(d3, loose)!.name).toBe("Research");
    const row = rowsFn().find((r) => r.id === loose)!;
    moveAmong(d3, row, siblingsOf(rowsFn(), row).map((r) => r.id), 0);
    expect(rowsFn()[0]!.id).toBe(loose);
  });

  it("handles field drafts on Escape, IME, chrome/handle press, zoom/pan unmount, remote deletion, Backspace & >100 rows", () => {
    const doc = createCanvasDoc(), id = addCard(doc, { cardKind: "note", title: "Saved", body: "Stored", x: 0, y: 0 }, LOCAL);
    const { host } = renderHost(doc, { viewportSize: SIZE });
    const node = () => screen.getByTestId(`canvas-card-${id}`), title = () => within(node()).getByTestId<HTMLInputElement>("canvas-card-title");

    act(() => title().focus()); fireEvent.change(title(), { target: { value: "Draft" } }); pressKey(title(), "Escape");
    expect(getCard(doc, id)?.title).toBe("Saved");
    act(() => title().focus()); fireEvent.change(title(), { target: { value: "Draft" } });
    pressKey(title(), "Escape", { isComposing: true }); pressKey(title(), "Enter", { keyCode: 229 });
    expect(getCard(doc, id)?.title).toBe("Saved");
    pressKey(title(), "Enter"); expect(getCard(doc, id)?.title).toBe("Draft");

    act(() => title().focus()); fireEvent.change(title(), { target: { value: "Draft 2" } });
    fireEvent.pointerDown(node(), { button: 0, clientX: 720, clientY: 400, pointerId: 1 });
    expect(getCard(doc, id)?.title).toBe("Draft 2");
    act(() => title().blur());
    fireEvent.pointerMove(host, { clientX: 760, clientY: 430, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 760, clientY: 430, pointerId: 1 });
    expect(getCard(doc, id)).toMatchObject({ title: "Draft 2", left: 40, top: 30 });
    undoKey(host); expect(getCard(doc, id)).toMatchObject({ title: "Draft 2", left: 0, top: 0 });
    undoKey(host); expect(getCard(doc, id)?.title).toBe("Draft");

    act(() => title().focus()); fireEvent.change(title(), { target: { value: "Handle draft" } });
    fireEvent.pointerDown(screen.getByTestId(`canvas-card-resize-${id}-e`), { button: 0, clientX: 860, clientY: 400, pointerId: 2 });
    expect(getCard(doc, id)?.title).toBe("Handle draft");
    fireEvent.pointerUp(host, { clientX: 860, clientY: 400, pointerId: 2 });

    const body = within(node()).getByTestId<HTMLTextAreaElement>("canvas-card-body-text");
    act(() => body.focus()); fireEvent.change(body, { target: { value: "Chip draft" } });
    fireEvent.wheel(host, { clientX: 720, clientY: 450, deltaY: 100 * Math.log(4), ctrlKey: true });
    expect([node().getAttribute("data-lod"), getCard(doc, id)?.body]).toEqual(["chip", "Chip draft"]);
    cleanup();

    const server = createCanvasDoc(), list = addCard(server, { cardKind: "checklist", rows: Array.from({ length: 99 }, (_, i) => ({ text: `r${i}` })), x: 0, y: 0 }, LOCAL);
    const d = fork(server), peer = fork(server);
    addCardRow(d, list, { text: "mine" }, LOCAL); addCardRow(peer, list, { text: "theirs" }, LOCAL);
    Y.applyUpdate(d, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(d)));
    const note2 = addCard(d, { cardKind: "note", body: "Stored", x: -400, y: 0 }, LOCAL);
    renderHost(d, { viewportSize: SIZE });
    const lNode = screen.getByTestId(`canvas-card-${list}`), rows = view(d, list).rows;
    expect([rows.length, within(lNode).queryByTestId("canvas-card-add-row")]).toEqual([101, null]);
    typeBlur(within(lNode).getByTestId(`canvas-card-row-text-${rows[100]!.id}`), "edited 101");
    expect(view(d, list).rows[100]!.text).toBe("edited 101");
    const r0 = within(lNode).getByTestId<HTMLInputElement>(`canvas-card-row-text-${rows[0]!.id}`);
    act(() => r0.focus()); fireEvent.change(r0, { target: { value: "" } }); pressKey(r0, "Backspace");
    expect(within(lNode).queryByTestId("canvas-card-add-row")).toBeNull();
    fireEvent.click(within(lNode).getByTestId(`canvas-card-delete-${rows[1]!.id}`));
    expect(within(lNode).getByTestId("canvas-card-add-row")).toBeTruthy();

    const b2 = within(screen.getByTestId(`canvas-card-${note2}`)).getByTestId<HTMLTextAreaElement>("canvas-card-body-text");
    act(() => b2.focus()); fireEvent.change(b2, { target: { value: "Draft" } });
    act(() => void window.stash!.canvas!.remove([note2]));
    expect([Boolean(getCard(d, note2)), notice()]).toEqual([false, ""]);
  });
});

describe("Make motion (N3 & fixes)", () => {
  const mkHost = (doc: Y.Doc, size = { width: 1200, height: 800 }, zoom = 0.25) =>
    renderHost(doc, { viewportSize: size, initialViewport: { x: size.width / 2, y: size.height / 2, zoom } });

  async function makeMotion(doc: Y.Doc) {
    const before = listFrames(doc).length;
    fireEvent.click(motionTool());
    await waitFor(() => expect(listFrames(doc).length).toBe(before + 1));
    const frame = listFrames(doc).at(-1)!;
    return { frame, kids: frameChildren(doc, frame.id) };
  }

  it("gating rules (kind, multi, lock, genStatus, layer, narrow) and preset ratios", () => {
    const doc = createCanvasDoc(), a = placeItemCard(doc, WIDE, -1800), b = placeItemCard(doc, VIDEO, -900);
    const pal = ops.placeItem(doc, { itemId: "fx-palette", itemKind: "palette", x: 0, y: 0, cache: { title: "Palette" } }, LOCAL);
    const locked = placeItemCard(doc, TALL, 900); setLocked(doc, [locked], true, LOCAL);
    const gen = placeItemCard(doc, SQUARE, 1800);
    doc.transact(() => (doc.getMap("artboards").get(gen) as Y.Map<unknown>).set("genStatus", "in_progress"), LOCAL);
    const f = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 1400, name: "Board" }, LOCAL);
    const layer = addLayer(doc, { frameId: f, itemId: WIDE.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 0, y: 0, width: 200, height: 200 }, LOCAL);
    mkHost(doc);

    fireEvent.click(screen.getByTestId("canvas-tool-more")); expect(screen.queryByTestId("canvas-tool-motion")).toBeNull();
    pickNode(`canvas-node-${a}`); expect(motionTool().disabled).toBe(false);
    pickNode(`canvas-node-${b}`); expect(motionTool().disabled).toBe(false);
    pickNode(`canvas-node-${a}`, 2, { shiftKey: true }); expect(motionTool().disabled).toBe(true);
    pickNode(`canvas-node-${pal}`); expect(motionTool().getAttribute("aria-label")).toContain("only image and video");
    pickNode(`canvas-node-${locked}`); expect(motionTool().getAttribute("aria-label")).toContain("locked");
    pickNode(`canvas-node-${gen}`); expect(motionTool().getAttribute("aria-label")).toContain("wait for the generation");
    pickNode(`maker-node-${layer}`); expect(motionTool().disabled).toBe(true);
    expect([motionPresetFor(1920, 1080), motionPresetFor(4, 3), motionPresetFor(1080, 1920), motionPresetFor(3, 4), motionPresetFor(1, 1), motionPresetFor(5, 4), motionPresetFor(4, 5)]).toEqual([
      "motion-wide", "motion-wide", "motion-vertical", "motion-vertical", "motion-square", "motion-square", "motion-square",
    ]);
    cleanup();

    const narrowDoc = createCanvasDoc(), na = placeItemCard(narrowDoc, WIDE, 0);
    mkHost(narrowDoc, { width: 500, height: 800 });
    pickNode(`canvas-node-${na}`);
    expect([screen.queryByTestId("canvas-tool-motion"), Boolean(motionTool().closest("[role=menu]")), motionTool().disabled]).toEqual([null, true, false]);
  });

  it.each([
    ["wide", WIDE, "motion-wide", 1920, 1080, "image"], ["tall", TALL, "motion-vertical", 1080, 1920, "image"],
    ["square", SQUARE, "motion-square", 1080, 1080, "image"], ["video", VIDEO, "motion-wide", 1920, 1080, "video"],
  ] as const)("creates %s motion frame beside card, selects layer, applies preset, syncs & undoes cleanly", async (_, item, preset, w, h, mediaKind) => {
    const seed = createCanvasDoc(), c = placeItemCard(seed, item, 0), us = fork(seed), server = fork(seed), before = nodeJson(us, c)!;
    const { host } = mkHost(us);
    pickNode(`canvas-node-${c}`);
    const { frame, kids } = await makeMotion(us);
    expect(frame).toMatchObject({ makeType: "motion", presetId: preset, width: w, height: h });
    expect(kids[0]).toMatchObject({ type: "layer", itemId: item.id, mediaKind, fit: "cover", width: w, height: h });
    expect([overlaps(rectOfNode(frame), rectOfNode(before as never)), nodeJson(us, c)]).toEqual([false, before]);
    await waitFor(() => expect(screen.getByTestId("motion-audition-target").textContent).toContain(item.title));
    expect(updateProblem(server, Y.encodeStateAsUpdate(us, Y.encodeStateVector(server)), { resolveItem: (id) => (ITEMS.find((i) => i.id === id) as unknown as LayerSourceItem) ?? null, mediaPathPrefix: "" })).toBeNull();

    fireEvent.click(screen.getByTestId("motion-preset-fade-up"));
    expect(nodeJson(us, kids[0]!.id)?.anim).toBeTruthy();
    undoKey(host); undoKey(host);
    await waitFor(() => expect(listFrames(us)).toHaveLength(0));
    redoKey(host); await waitFor(() => expect(listFrames(us)).toHaveLength(1));
  });

  it("reads fresh (no cache join/poisoning), blocks during gestures/undo, re-authorizes, handles narrow & edge placement", async () => {
    const d0 = createCanvasDoc(), edgeCard = placeItemCard(d0, WIDE, WORLD_LIMIT - 100);
    const fEdge = getFrame(d0, cardToMotion(d0, nodeJson(d0, edgeCard) as never, WIDE).frameId)!;
    expect(fEdge.left + fEdge.width / 2).toBeLessThanOrEqual(WORLD_LIMIT);
    expect(rectOfNode(fEdge).r).toBeLessThanOrEqual(rectOfNode(nodeJson(d0, edgeCard) as never).l);

    const rot = ops.placeItem(d0, { itemId: WIDE.id, itemKind: "image", x: 0, y: 0, width: 200, height: 1200 }, LOCAL);
    (d0.getMap("artboards").get(rot) as Y.Map<unknown>).set("angle", 90);
    expect(overlaps({ l: -600, t: -100, r: 600, b: 100 }, rectOfNode(getFrame(d0, cardToMotion(d0, nodeJson(d0, rot) as never, WIDE).frameId)!))).toBe(false);

    const sq = ops.placeItem(d0, { itemId: WIDE.id, itemKind: "image", x: 0, y: 0, width: 320, height: 320 }, LOCAL);
    expect(getFrame(d0, cardToMotion(d0, nodeJson(d0, sq) as never, mkImg(WIDE.id, 1920, null)).frameId)?.presetId).toBe("motion-square");
    const bad = { ...WIDE, id: "a".repeat(201) } as StashItem, bc = placeItemCard(d0, bad, 0), sv = Y.encodeStateVector(d0);
    expect(() => cardToMotion(d0, nodeJson(d0, bc) as never, bad)).toThrow(/itemId/);
    expect(Y.encodeStateVector(d0)).toEqual(sv);

    const doc = createCanvasDoc(), c = placeItemCard(doc, WIDE, 0);
    const { client } = mkHost(doc, { width: 1200, height: 800 }, 1);
    await waitFor(() => expect(client.getQueryData<StashItem>(itemQueryKey(WIDE.id))?.id).toBe(WIDE.id));
    vi.stubGlobal("fetch", vi.fn(async () => ok({ ...TALL, id: "fx-wrong" })));
    pickNode(`canvas-node-${c}`); fireEvent.click(motionTool());
    await waitFor(() => expect(notice()).toContain("changed"));
    expect(client.getQueryData<StashItem>(itemQueryKey(WIDE.id))?.id).toBe(WIDE.id);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("err", { status: 500 })));
    fireEvent.click(motionTool());
    await waitFor(() => expect(notice()).toContain("500"));
    expect(motionTool().disabled).toBe(false);
    cleanup();

    const d2 = createCanvasDoc(), c2 = placeItemCard(d2, WIDE, 0), other = placeItemCard(d2, TALL, 900);
    const h = holdWide(), { swap } = mkHost(d2);
    pickNode(`canvas-node-${c2}`); fireEvent.click(motionTool());
    await waitFor(() => expect(motionTool().disabled).toBe(true));
    pickNode(`canvas-node-${other}`);
    await h.answer(ok(WIDE)); await flush(40);
    expect(listFrames(d2)).toHaveLength(0);

    const h2 = holdWide();
    pickNode(`canvas-node-${c2}`); fireEvent.click(motionTool());
    swap(d2, { viewportSize: { width: 500, height: 800 } });
    await h2.answer(ok(WIDE));
    await waitFor(() => expect(listFrames(d2)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId("maker-inspector")).not.toBeNull());
    cleanup();

    const d3 = createCanvasDoc(), sec = createSection(d3, { left: 0, top: 0, width: 4000, height: 3000, name: "S" }, LOCAL);
    const inSec = ops.placeItem(d3, { itemId: WIDE.id, itemKind: WIDE.kind, x: 0, y: 0, parentId: sec, cache: { title: WIDE.title, width: 1600, height: 900 } }, LOCAL);
    stubFetch(ITEMS_MAP); mkHost(d3); pickNode(`canvas-node-${inSec}`);
    await makeMotion(d3); expect(listFrames(d3)).toHaveLength(1);
    cleanup();

    const d4 = createCanvasDoc(), c4 = placeItemCard(d4, WIDE, 0), f4 = createFrame(d4, { makeType: "board", presetId: "board-free", x: 2000, y: 0, name: "Existing" }, LOCAL);
    const peer4 = fork(d4), h4 = holdWide();
    mkHost(d4); pickNode(`canvas-node-${c4}`); fireEvent.click(motionTool());
    const plan = planCardToLayer(peer4, c4, f4, WIDE as never);
    if (typeof plan === "string") throw new Error(plan);
    const ordered = orderMembership(peer4, [plan]);
    if (typeof ordered === "string") throw new Error(ordered);
    applyMembership(peer4, ordered, LOCAL);
    act(() => Y.applyUpdate(d4, Y.encodeStateAsUpdate(peer4, Y.encodeStateVector(d4))));
    await h4.answer(ok(WIDE)); await flush(40);
    expect(listFrames(d4).map((x) => x.id)).toEqual([f4]);
  });
});
