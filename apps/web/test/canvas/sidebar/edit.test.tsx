import { addLayer, addText, applySlotPlan, createCanvasDoc, createFrame, createSection, frameChildIds, get, LOCAL, ops, remove, rename, reorderInFrame, root, setLocked, setParent, setVisible, topLevel } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { LayersPanel } from "@/canvas/sidebar/LayersPanel";
import { buildLayerRows } from "@/canvas/sidebar/layer-tree";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { renderHost, storeSidebar } from "./harness";

const ROW_H = 32;
const mod = { ctrlKey: true };

beforeAll(() => {
  if (typeof window.PointerEvent === "function") return;
  class PE extends MouseEvent {
    pointerId: number; pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 1; this.pointerType = init.pointerType ?? "mouse"; }
  }
  (window as unknown as { PointerEvent: unknown }).PointerEvent = PE;
});

function seed(doc = createCanvasDoc()) {
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring ad" }, LOCAL);
  const text = addText(doc, { frameId: frame, text: "Big sale this weekend", x: 10, y: 10, width: 300, height: 60 }, LOCAL);
  const image = addLayer(doc, { frameId: frame, itemId: FIXTURES.image.id, itemKind: "image", media: FIXTURES.image.payload.media, mediaKind: "image", x: 20, y: 100, width: 200, height: 200, name: "Hero shot" }, LOCAL);
  const one = ops.placeItem(doc, { itemId: "item-a", itemKind: "image", x: -450, y: -200, cache: { title: "Card one", width: 200, height: 200 } }, LOCAL);
  const two = ops.placeItem(doc, { itemId: "item-b", itemKind: "image", x: -350, y: -150, cache: { title: "Card two", width: 200, height: 200 } }, LOCAL);
  return { doc, frame, text, image, one, two };
}

function mountEdit(doc: Y.Doc, width = 1200) {
  storeSidebar({ open: true, tab: "layers", pinned: true });
  const utils = renderHost(width, doc, { chat: false });
  screen.getByTestId("canvas-host").getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: 800, width, height: 800, x: 0, y: 0, toJSON: () => ({}) });
  return utils;
}

function pair(queued = false) {
  const s = seed();
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.doc));
  const q: Uint8Array[] = [];
  s.doc.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && Y.applyUpdate(peer, u, "peer"));
  peer.on("update", (u: Uint8Array, o: unknown) => o !== "peer" && (queued ? q.push(u) : act(() => Y.applyUpdate(s.doc, u, "peer"))));
  return { s, peer, deliver: () => act(() => void q.splice(0).forEach((u) => Y.applyUpdate(s.doc, u, "peer"))) };
}

const row = (id: string) => screen.getByTestId(`canvas-layer-row-${id}`);
const field = (id: string) => screen.getByTestId<HTMLInputElement>(`canvas-layer-rename-${id}`);
const nameOf = (doc: Y.Doc, id: string) => get<{ name?: string }>(doc, "artboards", id)?.name;
const panelIds = () => [...screen.getByTestId("canvas-layers").querySelectorAll<HTMLElement>("[data-layer-id]")].map((b) => b.dataset.layerId!);
const frameOrder = (doc: Y.Doc, frame: string) => [...frameChildIds(doc, frame)].reverse();
const cardOrder = (doc: Y.Doc, ids: string[]) => topLevel(doc).map((n) => n.id).filter((id) => ids.includes(id)).reverse();
const domOrder = (prefix: string, ids: string[]) => [...document.querySelectorAll<HTMLElement>(`[data-testid^="${prefix}"]`)].map((e) => e.dataset.testid!.slice(prefix.length)).filter((id) => ids.includes(id)).reverse();
const undoKey = (id: string, redo = false) => fireEvent.keyDown(row(id), { key: "z", ...mod, shiftKey: redo });
const error = () => screen.queryByTestId("canvas-error")?.textContent ?? null;
const world = () => screen.getByTestId("canvas-world").style.transform;
const selectedRows = () => [...document.querySelectorAll("[data-layer-id][aria-current]")].map((e) => (e as HTMLElement).dataset.layerId);
const type = (el: HTMLInputElement, value: string) => fireEvent.change(el, { target: { value } });
const flush = () => act(async () => void (await Promise.resolve()));

function startRename(id: string, how: "dblclick" | "F2" | "Enter" = "F2") {
  const r = row(id); r.focus();
  if (how === "dblclick") { fireEvent.click(r, { detail: 1 }); fireEvent.click(r, { detail: 2 }); fireEvent.doubleClick(r, { detail: 2 }); }
  else fireEvent.keyDown(r, { key: how });
  return field(id);
}
const commitText = (id: string, value: string, how: "dblclick" | "F2" | "Enter" = "F2") => { const i = startRename(id, how); type(i, value); fireEvent.keyDown(i, { key: "Enter" }); };

function mockRects() {
  const hit = document.elementFromPoint;
  onTestFinished(() => { document.elementFromPoint = hit; });
  document.elementFromPoint = (_x, y) => document.querySelectorAll('[data-testid^="canvas-layer-row-"]')[Math.floor(y / ROW_H)] ?? null;
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const ul = this.closest<HTMLElement>('[data-testid="canvas-layers"]');
    if (this.dataset.testid === "canvas-layers") return { left: 0, top: 0, right: 300, bottom: 1000, width: 300, height: 1000, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    if (ul && this.dataset.testid?.startsWith("canvas-layer-row-")) {
      const top = [...ul.querySelectorAll<HTMLElement>('[data-testid^="canvas-layer-row-"]')].indexOf(this) * ROW_H;
      return { left: 0, top, right: 300, bottom: top + ROW_H, width: 300, height: ROW_H, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    }
    return real.call(this);
  });
}

beforeEach(() => { localStorage.clear(); vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [], boards: [] }), { status: 200 }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("inline rename", () => {
  it.each([["frame", "frame", "Summer ad"], ["text", "text", "Headline"], ["image", "image", "Main picture"], ["card", "two", "Chair close-up"]] as const)("commits %s, trims, returns focus, keeps view & selection", (_l, key, next) => {
    const s = seed(); mountEdit(s.doc);
    const [id, before, sel] = [s[key], world(), selectedRows()];
    commitText(id, `  ${next}  `, key === "text" ? "Enter" : "F2");
    expect([nameOf(s.doc, id), document.activeElement, selectedRows(), world(), screen.queryByTestId(`canvas-layer-rename-${id}`)]).toEqual([next, row(id), sel, before, null]);
    expect(within(row(id)).getByText(next)).toBeTruthy();
  });

  it("updates card caption/aria-label, supports dblclick, undo/redo, and 390 sheet rename/reorder", () => {
    const s = seed(); mountEdit(s.doc);
    const before = world();
    commitText(s.two, "Custom card", "dblclick");
    expect([world() !== before, screen.getByTestId(`canvas-node-caption-${s.two}`).textContent?.includes("Custom card"), screen.getByTestId(`canvas-node-${s.two}`).getAttribute("aria-label")]).toEqual([true, true, "Image: Custom card"]);
    commitText(s.two, "Second");
    undoKey(s.two); expect(nameOf(s.doc, s.two)).toBe("Custom card");
    undoKey(s.two); expect(screen.getByTestId(`canvas-node-${s.two}`).getAttribute("aria-label")).toBe("Image: Card two");
    undoKey(s.two, true); expect([nameOf(s.doc, s.two), document.activeElement]).toEqual(["Custom card", row(s.two)]);
    cleanup();

    const s2 = seed(); mountEdit(s2.doc, 390);
    const bar = screen.getByTestId("canvas-sidebar");
    expect([row(s2.text).className.includes("h-11"), screen.getByTestId(`canvas-layer-handle-${s2.text}`).className.includes("touch-none")]).toEqual([true, true]);
    fireEvent.click(screen.getByTestId(`canvas-layer-rename-button-${s2.text}`));
    type(field(s2.text), "Headline"); fireEvent.keyDown(field(s2.text), { key: "Enter" });
    row(s2.text).focus(); fireEvent.keyDown(row(s2.text), { key: "]" });
    expect([nameOf(s2.doc, s2.text), frameOrder(s2.doc, s2.frame), screen.getByTestId("canvas-sidebar")]).toEqual(["Headline", [s2.text, s2.image], bar]);
    undoKey(s2.text); expect([frameOrder(s2.doc, s2.frame), screen.getByTestId("canvas-sidebar")]).toEqual([[s2.image, s2.text], bar]);
    fireEvent.click(row(s2.two), { detail: 1 }); expect(screen.queryByTestId(`canvas-layer-row-${s2.two}`)).toBeNull();
  });

  it("handles Escape, blur, Tab blur, whitespace, IME, 120-char clamp, reset, hidden, font drop & key blocking", async () => {
    const s = seed();
    setVisible(s.doc, [s.one], false, LOCAL);
    const long = ops.placeItem(s.doc, { itemId: "item-long", itemKind: "image", x: 600, y: 0, name: "Mine", cache: { title: "T".repeat(201), width: 200, height: 200 } }, LOCAL);
    const [fontText] = dropIntoFrame(s.doc, s.frame, [{ ...FIXTURES["font-family"], payload: { ...FIXTURES["font-family"].payload, sampleText: "Sample words" } }], { x: 0, y: 0 }).ids;
    mountEdit(s.doc);
    expect(within(row(fontText!)).getByText("Sample words")).toBeTruthy();

    let input = startRename(s.frame); type(input, "Nope"); fireEvent.keyDown(input, { key: "Escape" });
    expect([nameOf(s.doc, s.frame), document.activeElement]).toEqual(["Spring ad", row(s.frame)]);
    input = startRename(s.image); type(input, "Blurred name"); fireEvent.blur(input); await flush();
    expect(nameOf(s.doc, s.image)).toBe("Blurred name");
    commitText(s.frame, "   "); expect(nameOf(s.doc, s.frame)).toBe("Spring ad");
    commitText(s.one, "Hidden named"); expect(nameOf(s.doc, s.one)).toBe("Hidden named");

    input = startRename(s.two); fireEvent.compositionStart(input); type(input, "かな");
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 }); fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(nameOf(s.doc, s.two)).not.toBe("かな");
    fireEvent.blur(input); await flush(); expect(nameOf(s.doc, s.two)).toBe("Card two");
    input = startRename(s.two); fireEvent.compositionStart(input); type(input, "かな"); fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.two)).toBe("かな");

    const other = startRename(s.one); type(other, "Tabbed away"); row(s.two).focus(); fireEvent.blur(other); await flush();
    expect([nameOf(s.doc, s.one), document.activeElement]).toEqual(["Tabbed away", row(s.two)]);

    input = startRename(s.text); expect(input.maxLength).toBe(120); type(input, "x".repeat(130)); fireEvent.keyDown(input, { key: "Enter" });
    expect(nameOf(s.doc, s.text)).toBe("x".repeat(120));
    commitText(s.text, ""); expect(nameOf(s.doc, s.text)).toBe("Big sale this weekend");
    commitText(s.two, ""); expect(nameOf(s.doc, s.two)).toBe("Card two");
    commitText(long, ""); expect([error(), nameOf(s.doc, long)]).toEqual([null, "T".repeat(120)]);

    const editing = startRename(s.two);
    for (const k of ["Delete", "Backspace", "v", "]", "ArrowDown"]) fireEvent.keyDown(editing, { key: k });
    fireEvent.keyDown(editing, { key: "\\", code: "Backslash", ...mod }); fireEvent.keyDown(editing, { key: "\\", code: "Backslash", metaKey: true });
    expect([!!screen.getByTestId("canvas-sidebar"), document.activeElement]).toEqual([true, editing]);
  });

  it("refuses locked, slot, app-screen, owned-prefix renames; view-only hides controls", async () => {
    const s = seed();
    setLocked(s.doc, [s.two], true, LOCAL);
    const app = createFrame(s.doc, { makeType: "app-screen", presetId: "app-iphone", name: "Screen", x: 3000, y: 0, makeId: "m_" + "d".repeat(32) }, LOCAL);
    const slotText = addText(s.doc, { frameId: s.frame, text: "ad.promo", x: 0, y: 0, width: 100, height: 40, name: "Headline" }, LOCAL);
    mountEdit(s.doc);
    const refuseF2 = (id: string, msg: string) => { row(id).focus(); fireEvent.keyDown(row(id), { key: "F2" }); expect([screen.queryByTestId(`canvas-layer-rename-${id}`), error()]).toEqual([null, `Rename: ${msg}`]); };
    refuseF2(s.two, "Card two is locked; unlock it first");
    const appWhy = "Screen is an app screen; its flow finds its states by this name";
    expect([row(app).title, row(app).getAttribute("aria-description"), row(s.text).hasAttribute("aria-description")]).toEqual(["", appWhy, false]);
    fireEvent.pointerMove(row(app), { pointerType: "mouse" });
    expect((await screen.findByRole("tooltip")).textContent).toBe(appWhy);
    refuseF2(app, appWhy);
    for (const owned of ["ad.headline", "brand.swatch.0", "sb.still"]) {
      commitText(s.text, owned);
      expect([error(), nameOf(s.doc, s.text)]).toEqual([`Rename: "${owned}" is a maker slot name; a maker would take that layer over`, "Big sale this weekend"]);
    }
    commitText(slotText, "");
    expect(error()).toBe('Rename: "ad.promo" is a maker slot name; a maker would take that layer over');
    act(() => void applySlotPlan(s.doc, s.frame, "ad.", "#ffffff", [{ slot: "ad.box", type: "shape", x: 0, y: 0, width: 10, height: 10, shape: "rect", style: { fill: "#000000", stroke: null, strokeWidth: 0, radius: 0 } }], LOCAL));
    expect([!!get(s.doc, "artboards", s.text), !!get(s.doc, "artboards", slotText)]).toEqual([true, true]);
    act(() => void rename(s.doc, s.text, "ad.headline", LOCAL));
    refuseF2(s.text, "Big sale this weekend is a maker slot; the maker finds it by this name");
    cleanup();

    const rows = buildLayerRows({ frames: [get(s.doc, "artboards", s.frame)!], children: new Map([[s.frame, frameChildIds(s.doc, s.frame).map((id) => get(s.doc, "artboards", id)!)]]), items: [], sections: [] } as unknown as Parameters<typeof buildLayerRows>[0]);
    render(<LayersPanel rows={rows} selected={[]} onPick={() => {}} sheet />);
    expect([document.querySelector("[aria-keyshortcuts]"), row(s.text).getAttribute("aria-description"), screen.queryByTestId(`canvas-layer-rename-button-${s.text}`), screen.queryByTestId(`canvas-layer-handle-${s.text}`)]).toEqual([null, null, null, null]);
  });

  it("handles peer rename/reorder/delete/lock/replace/slot/untouched during active edit", async () => {
    const live = pair(false); mountEdit(live.s.doc);
    rename(live.peer, live.s.two, "Peer named", LOCAL); expect(within(row(live.s.two)).getByText("Peer named")).toBeTruthy();
    reorderInFrame(live.peer, live.s.text, "front", LOCAL);
    const input = startRename(live.s.text); type(input, "Mine, half typed");
    rename(live.peer, live.s.text, "Peer text", LOCAL); reorderInFrame(live.peer, live.s.text, "back", LOCAL);
    expect([field(live.s.text), input.value, document.activeElement]).toEqual([input, "Mine, half typed", input]);
    fireEvent.keyDown(input, { key: "Enter" });
    expect([nameOf(live.s.doc, live.s.text), nameOf(live.peer, live.s.text)]).toEqual(["Mine, half typed", "Mine, half typed"]);
    type(startRename(live.s.two), "Doomed"); remove(live.peer, [live.s.two], LOCAL);
    await waitFor(() => expect(screen.queryByTestId(`canvas-layer-rename-${live.s.two}`)).toBeNull()); await flush();
    expect([error(), !!(document.activeElement as HTMLElement | null)?.dataset.layerId]).toEqual([null, true]);
    cleanup();

    const soloDoc = createCanvasDoc();
    const only = ops.placeItem(soloDoc, { itemId: "solo", itemKind: "image", x: 0, y: 0, cache: { title: "Solo", width: 100, height: 100 } }, LOCAL);
    const soloPeer = new Y.Doc(); Y.applyUpdate(soloPeer, Y.encodeStateAsUpdate(soloDoc));
    soloPeer.on("update", (u: Uint8Array) => act(() => Y.applyUpdate(soloDoc, u, "peer")));
    mountEdit(soloDoc); type(startRename(only), "Doomed"); remove(soloPeer, [only], LOCAL);
    await waitFor(() => expect(screen.getByTestId("canvas-layers-empty")).toBeTruthy()); await flush();
    expect([(document.activeElement as HTMLElement).getAttribute("role"), (document.activeElement as HTMLElement).getAttribute("aria-selected")]).toEqual(["tab", "true"]);
    cleanup();

    const q = pair(true); mountEdit(q.s.doc);
    startRename(q.s.two); rename(q.peer, q.s.two, "Peer named", LOCAL); q.deliver();
    fireEvent.keyDown(field(q.s.two), { key: "Enter" });
    expect([nameOf(q.s.doc, q.s.two), document.activeElement]).toEqual(["Peer named", row(q.s.two)]);
    const blurIn = startRename(q.s.one); rename(q.peer, q.s.one, "Peer one", LOCAL); q.deliver();
    fireEvent.blur(blurIn); await flush(); expect(nameOf(q.s.doc, q.s.one)).toBe("Peer one");

    type(startRename(q.s.text), "Mine"); setLocked(q.peer, [q.s.text], true, LOCAL); q.deliver();
    fireEvent.keyDown(field(q.s.text), { key: "Enter" });
    expect([nameOf(q.s.doc, q.s.text), error()]).toEqual(["Big sale this weekend", "Rename: Big sale this weekend is locked; unlock it first"]);
    act(() => void setLocked(q.s.doc, [q.s.text], false, LOCAL));

    type(startRename(q.s.text), "Mine"); rename(q.peer, q.s.text, "ad.headline", LOCAL); q.deliver();
    fireEvent.keyDown(field(q.s.text), { key: "Enter" });
    expect([nameOf(q.s.doc, q.s.text), /^Rename: .* is a maker slot; the maker finds it by this name$/.test(error() ?? "")]).toEqual(["ad.headline", true]);

    const um = new Y.UndoManager(root(q.peer, "artboards"), { trackedOrigins: new Set([LOCAL]) });
    type(startRename(q.s.two), "Mine"); remove(q.peer, [q.s.two], LOCAL); um.undo(); q.deliver();
    fireEvent.keyDown(field(q.s.two), { key: "Enter" });
    expect([nameOf(q.s.doc, q.s.two), error()]).toEqual(["Peer named", "Rename: Peer named changed while you typed; nothing was renamed"]);
  });
});

describe("reorder (keyboard & pointer)", () => {
  it("reorders frame layers, top-level cards, across section bands, tied keys, and refuses locked", () => {
    const s = seed();
    const sec = createSection(s.doc, { left: -600, top: 100, width: 300, height: 300, name: "Group" }, LOCAL);
    const inner = ops.placeItem(s.doc, { itemId: "item-c", itemKind: "image", x: -550, y: 150, cache: { title: "Inner", width: 100, height: 100 } }, LOCAL);
    setParent(s.doc, [inner], sec, LOCAL);
    const three = ops.placeItem(s.doc, { itemId: "item-d", itemKind: "image", x: -250, y: -100, cache: { title: "Card three", width: 200, height: 200 } }, LOCAL);
    mountEdit(s.doc);
    const [layers, cards] = [[s.text, s.image], [s.one, s.two, three]];
    row(s.text).focus(); fireEvent.keyDown(row(s.text), { key: "]" });
    expect([frameOrder(s.doc, s.frame), panelIds().filter((id) => layers.includes(id)), domOrder("maker-node-", layers), document.activeElement]).toEqual([[s.text, s.image], [s.text, s.image], [s.text, s.image], row(s.text)]);
    fireEvent.keyDown(row(s.text), { key: "[", ...mod }); expect(domOrder("maker-node-", layers)).toEqual([s.image, s.text]);
    undoKey(s.text); expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
    undoKey(s.text); expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);
    undoKey(s.text, true); expect(frameOrder(s.doc, s.frame)).toEqual([s.text, s.image]);
    row(s.one).focus(); fireEvent.keyDown(row(s.one), { key: "]", ...mod });
    expect([cardOrder(s.doc, cards), domOrder("canvas-node-", cards), get<{ parentId?: string | null }>(s.doc, "artboards", inner)?.parentId]).toEqual([[s.one, three, s.two], [s.one, three, s.two], sec]);
    undoKey(s.one); expect(cardOrder(s.doc, [...cards, inner])).toEqual([three, inner, s.two, s.one]);
    act(() => void setLocked(s.doc, [s.text], true, LOCAL));
    row(s.text).focus(); fireEvent.keyDown(row(s.text), { key: "]" });
    expect(error()).toBe("Arrange: Big sale this weekend is locked; unlock it first");
    cleanup();

    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Tied" }, LOCAL);
    const base = Y.encodeStateAsUpdate(doc);
    const ids = [0, 1, 2].map((i) => { const d = new Y.Doc(); Y.applyUpdate(d, base); const id = addText(d, { frameId: f, text: `Tie ${i}`, x: 10, y: 10 + i * 50, width: 200, height: 40 }, LOCAL); Y.applyUpdate(doc, Y.encodeStateAsUpdate(d)); return id; });
    expect(new Set(ids.map((id) => get<{ orderIndex: string }>(doc, "artboards", id)!.orderIndex)).size).toBe(1);
    mountEdit(doc);
    const back = frameOrder(doc, f).at(-1)!;
    row(back).focus(); fireEvent.keyDown(row(back), { key: "]", ...mod });
    expect([frameOrder(doc, f)[0], panelIds().filter((id) => ids.includes(id))[0]]).toEqual([back, back]);
    undoKey(back); expect(frameOrder(doc, f).at(-1)).toBe(back);
  });

  describe("pointer drag", () => {
    beforeEach(mockRects);
    const yOf = (id: string, part = 0.25) => row(id).getBoundingClientRect().top + ROW_H * part;
    const press = (id: string, toY: number, x = 10) => {
      fireEvent.pointerDown(row(id), { button: 0, pointerId: 1, pointerType: "mouse", clientX: x, clientY: yOf(id, 0.5) });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: x, clientY: yOf(id, 0.5) + 10 });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: x, clientY: toY });
    };
    const up = (y: number, x = 10) => fireEvent.pointerUp(window, { pointerId: 1, clientX: x, clientY: y });
    const line = () => screen.queryByTestId("canvas-layers-drop-line");
    const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

    it("drags layers & cards, swallows release click, cancels cleanly on invalid/abort/locked", async () => {
      const s = seed();
      const three = ops.placeItem(s.doc, { itemId: "item-d", itemKind: "image", x: -250, y: -100, cache: { title: "Card three", width: 200, height: 200 } }, LOCAL);
      mountEdit(s.doc);
      press(s.text, yOf(s.image));
      expect([parseFloat(line()!.style.top), row(s.text).closest("li")!.className.includes("opacity-50")]).toEqual([row(s.image).getBoundingClientRect().top - 1, true]);
      up(yOf(s.image)); fireEvent.click(row(s.text));
      expect([line(), frameOrder(s.doc, s.frame), domOrder("maker-node-", [s.text, s.image]), selectedRows()]).toEqual([null, [s.text, s.image], [s.text, s.image], []]);
      undoKey(s.text); expect(frameOrder(s.doc, s.frame)).toEqual([s.image, s.text]);

      const cards = [s.one, s.two, three];
      press(s.one, yOf(three)); up(yOf(three)); expect(cardOrder(s.doc, cards)).toEqual([s.one, three, s.two]);
      undoKey(s.one); expect(cardOrder(s.doc, cards)).toEqual([three, s.two, s.one]);

      press(s.text, yOf(s.two)); expect(line()).toBeNull(); up(yOf(s.two));
      press(s.text, yOf(s.image)); fireEvent.pointerMove(window, { pointerId: 1, clientX: 400, clientY: yOf(s.image) }); expect(line()).toBeNull(); up(yOf(s.image), 400);
      press(s.text, yOf(s.image)); fireEvent.pointerCancel(window, { pointerId: 1 }); expect(line()).toBeNull(); up(yOf(s.image));
      press(s.text, yOf(s.image)); fireEvent.blur(window); expect(line()).toBeNull(); up(yOf(s.image));
      press(s.text, yOf(s.image)); fireEvent.keyDown(window, { key: "Escape" }); expect(line()).toBeNull(); up(yOf(s.text, 0.5));
      fireEvent.click(row(s.text)); expect(selectedRows()).toEqual([]); await tick();
      fireEvent.click(row(s.two)); expect([selectedRows(), frameOrder(s.doc, s.frame)]).toEqual([[s.two], [s.image, s.text]]);

      act(() => void setLocked(s.doc, [s.text], true, LOCAL));
      press(s.text, yOf(s.image)); expect(error()).toBe("Arrange: Big sale this weekend is locked; unlock it first");
      up(yOf(s.image), 400); await tick(); fireEvent.click(row(s.one)); expect(selectedRows()).toEqual([s.one]);
    });

    it("tracks live siblings across peer add, reorder, target delete, and source reparent", () => {
      const p1 = pair(true); mountEdit(p1.s.doc);
      press(p1.s.text, yOf(p1.s.image));
      const added = addText(p1.peer, { frameId: p1.s.frame, text: "Peer words", x: 0, y: 0, width: 100, height: 40 }, LOCAL);
      p1.deliver(); expect(parseFloat(line()!.style.top)).toBe(row(p1.s.image).getBoundingClientRect().top - 1);
      up(yOf(p1.s.image)); expect(frameOrder(p1.s.doc, p1.s.frame)).toEqual([added, p1.s.text, p1.s.image]);
      cleanup();

      const p2 = pair(true);
      const third = addText(p2.s.doc, { frameId: p2.s.frame, text: "Third", x: 0, y: 0, width: 100, height: 40 }, LOCAL);
      mountEdit(p2.s.doc); press(p2.s.text, yOf(p2.s.image));
      reorderInFrame(p2.peer, third, "back", LOCAL); p2.deliver();
      expect(parseFloat(line()!.style.top)).toBe(row(p2.s.image).getBoundingClientRect().top - 1);
      up(yOf(p2.s.image)); expect(frameOrder(p2.s.doc, p2.s.frame)).toEqual([p2.s.text, p2.s.image, third]);
      cleanup();

      const p3 = pair(true);
      const sec = createSection(p3.s.doc, { left: 2000, top: 2000, width: 400, height: 400, name: "Moodboard" }, LOCAL);
      ops.placeItem(p3.s.doc, { itemId: "item-x", itemKind: "image", x: 2100, y: 2100, parentId: sec, cache: { title: "In section", width: 100, height: 100 } }, LOCAL);
      mountEdit(p3.s.doc); press(p3.s.text, yOf(p3.s.image));
      const yImg = yOf(p3.s.image); remove(p3.peer, [p3.s.image], LOCAL); p3.deliver();
      expect(line()).toBeNull(); up(yImg); expect([frameOrder(p3.s.doc, p3.s.frame), error()]).toEqual([[p3.s.text], null]);

      press(p3.s.one, yOf(p3.s.two)); expect(line()).toBeTruthy();
      setParent(p3.peer, [p3.s.one], sec, LOCAL); p3.deliver();
      const keys = () => Object.fromEntries(topLevel(p3.s.doc).concat(Object.values(root(p3.s.doc, "artboards").toJSON()) as never[]).map((n: { id: string; orderIndex: string; parentId: string | null }) => [n.id, `${n.parentId}:${n.orderIndex}`]));
      const before = keys(); up(yOf(p3.s.two));
      expect([keys(), get<{ parentId: string }>(p3.s.doc, "artboards", p3.s.one)!.parentId, error()]).toEqual([before, sec, null]);
    });
  });
});
