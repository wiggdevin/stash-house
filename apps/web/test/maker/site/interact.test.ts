import { createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import { SELECTION_SCRIPT } from "@stash/maker/site";
import type { AgentContext, ItemSummary, SiteState } from "@stash/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, getSession } from "@/agent-ui/store";
import { getDevicesFrame, setFrameDevices } from "@/maker/site/frame-view";
import {
  __resetInteract, enterInteract, exitInteract, gatePreviewMessage, getActivePreview,
  isInteracting, registerActiveFrame, type PreviewTarget,
} from "@/maker/site/interact";
import { droppedItems, dropOnTarget, ITEM_DROP_EVENT } from "@/maker/site/item-drop";
import { cardVariant, FULL_CARD_H, handleBoxes, overlaps, placeCompact, placeMenu, type Box } from "@/maker/site/place";
import { CHANGED_DURING_SEND, recheckSiteSelection, STALE_SELECTION } from "@/maker/site/recheck";
import { clearSiteSelection, getSiteSelection, getSiteSelectionEntry, setSiteSelection, type SelectionSurface } from "@/maker/site/selection-store";
import { frameStart, registerCanvasChat, startContext, startInFrame, startOutcome } from "@/maker/site/start";

const MAKE = `m_${"a".repeat(32)}`;
const target = (frameId: string, extra: Partial<PreviewTarget> = {}): PreviewTarget => ({ canvasId: "c1", frameId, makeId: MAKE, page: "index", rev: 2, device: "desktop", ...extra });
const selectMsg = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 10, height: 10 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null };
const iframe = () => document.body.appendChild(document.createElement("iframe"));
function makeHostFrames() {
  const host = Object.assign(document.createElement("div"), { tabIndex: -1 });
  host.dataset.testid = "canvas-host";
  const f1 = Object.assign(document.createElement("div"), { tabIndex: -1 });
  f1.dataset.testid = "maker-frame-f1";
  document.body.append(host, f1);
  return { host, f1 };
}

afterEach(() => {
  __resetInteract();
  __resetAgentStores();
  setSiteSelection(null);
  setFrameDevices(getDevicesFrame() ?? "", false);
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("interact gate, exits, focus, and devices", () => {
  it("gates messages to current registered generation, validates schema/where, and switches one active frame", () => {
    const live = (frameId: string, device: PreviewTarget["device"] = "desktop") => target(frameId, { device });
    const passive = iframe(), old = iframe(), cur = iframe();
    const a1 = enterInteract(target("f1"));
    registerActiveFrame(a1.gen, old);
    const a2 = enterInteract(target("f1"));
    registerActiveFrame(a1.gen, passive);
    expect(gatePreviewMessage({ source: old.contentWindow, data: selectMsg }, live)).toBeNull();
    expect(gatePreviewMessage({ source: passive.contentWindow, data: selectMsg }, live)).toBeNull();
    registerActiveFrame(a2.gen, cur);
    expect(gatePreviewMessage({ source: passive.contentWindow, data: selectMsg }, live)).toBeNull();
    expect(gatePreviewMessage({ source: cur.contentWindow, data: selectMsg }, live)?.kind).toBe("select");
    expect(gatePreviewMessage({ source: cur.contentWindow, data: { ...selectMsg, section: "work", shared: null } }, live)).toMatchObject({ kind: "select", msg: { section: "work", shared: null } });
    expect(gatePreviewMessage({ source: cur.contentWindow, data: { ...selectMsg, section: null, shared: "footer" } }, live)).toMatchObject({ kind: "select", msg: { shared: "footer" } });
    expect(gatePreviewMessage({ source: cur.contentWindow, data: { type: "stash-site-key", key: "zoom-exit" } }, live)).toMatchObject({ kind: "key", key: "zoom-exit" });
    for (const bad of [{ type: "stash-site-key", key: "Tab" }, { ...selectMsg, extra: 1 }, { ...selectMsg, section: "Bad Key!" }, { ...selectMsg, section: "x".repeat(500) }, { ...selectMsg, shared: "aside" }])
      expect(gatePreviewMessage({ source: cur.contentWindow, data: bad }, live)).toBeNull();

    // Switching active frame drops the old one; rev/null mismatch exits
    const two = iframe();
    const b = enterInteract(target("f2", { device: "phone" }));
    registerActiveFrame(b.gen, two);
    expect(getActivePreview()).toMatchObject({ frameId: "f2", device: "phone" });
    expect(gatePreviewMessage({ source: cur.contentWindow, data: selectMsg }, live)).toBeNull();
    expect(gatePreviewMessage({ source: two.contentWindow, data: selectMsg }, live)?.active.frameId).toBe("f2");
    expect(gatePreviewMessage({ source: two.contentWindow, data: selectMsg }, () => target("f2", { rev: 3 }))).toBeNull();
    expect(isInteracting()).toBe(false);
    const c = enterInteract(target("f1"));
    registerActiveFrame(c.gen, cur);
    expect(gatePreviewMessage({ source: cur.contentWindow, data: selectMsg }, () => null)).toBeNull();
    expect(isInteracting()).toBe(false);
  });

  it("handles unmount microtask, focus return (frame/host/keep/bar), and single-frame devices", async () => {
    const a = enterInteract(target("f1"));
    const el = iframe();
    registerActiveFrame(a.gen, el);
    registerActiveFrame(a.gen, null);
    registerActiveFrame(a.gen, el);
    await Promise.resolve();
    expect(isInteracting()).toBe(true);
    registerActiveFrame(a.gen, null);
    await Promise.resolve();
    expect(isInteracting()).toBe(false);

    const { host, f1 } = makeHostFrames();
    enterInteract(target("f1"));
    exitInteract("frame");
    expect(document.activeElement).toBe(f1);

    enterInteract(target("f1"));
    exitInteract("host");
    expect(document.activeElement).toBe(host);

    const field = document.body.appendChild(document.createElement("textarea"));
    field.focus();
    enterInteract(target("f1"));
    exitInteract("keep");
    expect(document.activeElement).toBe(field);

    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (cb(0), 0));
    const btn = document.body.appendChild(document.createElement("button"));
    btn.dataset.testid = "site-bar-interact-f1";
    enterInteract(target("f1"));
    exitInteract("bar");
    expect(document.activeElement).toBe(btn);
    raf.mockRestore();

    f1.remove();
    const g = enterInteract(target("gone"));
    el.tabIndex = 0;
    registerActiveFrame(g.gen, el);
    el.focus();
    exitInteract("keep");
    expect(document.activeElement).toBe(host);

    setFrameDevices("f1", true);
    expect(getDevicesFrame()).toBe("f1");
    setFrameDevices("f2", true);
    expect(getDevicesFrame()).toBe("f2");
    setFrameDevices("f1", false);
    expect(getDevicesFrame()).toBe("f2");
    setFrameDevices("f2", false);
    expect(getDevicesFrame()).toBeNull();
  });

  it("preview script reports section key or shared header/footer on click", () => {
    const doc = document.implementation.createHTMLDocument("p");
    doc.body.outerHTML = `<body><header><nav><a data-stash-id="s1" href="index.html">Home</a></nav></header><main><section data-stash-section="hero"><h1 data-stash-id="s2">Hi</h1></section><section><p data-stash-id="s3">Legacy</p></section></main><footer><p data-stash-id="s4">Bye</p></footer></body>`;
    const posted: Record<string, unknown>[] = [];
    new Function("window", "document", SELECTION_SCRIPT)({ parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) }, addEventListener: () => {} }, doc);
    const click = (id: string) => (doc.querySelector(`[data-stash-id="${id}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })), posted.at(-1)!);
    expect(click("s1")).toMatchObject({ stashId: "s1", section: null, shared: "header" });
    expect(click("s2")).toMatchObject({ stashId: "s2", section: "hero", shared: null });
    expect(click("s3")).toMatchObject({ stashId: "s3", section: null, shared: null });
    expect(click("s4")).toMatchObject({ stashId: "s4", section: null, shared: "footer" });
  });
});

describe("selection store & send recheck", () => {
  const sel = { makeId: MAKE, rev: 2, page: "index", stashId: "s3", tag: "h1", text: "Hello" };
  const canvasSurf: SelectionSurface = { surface: "canvas", canvasId: "c1", frameId: "f1" };
  const panelSurf: SelectionSurface = { surface: "panel", canvasId: "c1", frameId: "f1" };
  const state = (rev: number, frameId: string, pages = ["index", "about"], extra: Partial<SiteState> = {}): SiteState =>
    ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId, rev, pages: pages.map((p) => ({ path: p, file: `${p}.html`, title: p })), versions: [], spec: null, lastExport: null, ...extra }) as unknown as SiteState;
  function setup(page = "index") {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
    setFrameMake(doc, frameId, MAKE, "local-user");
    setSiteSelection({ ...sel, page }, { surface: "canvas", canvasId: "c1", frameId });
    return { doc, frameId };
  }
  const input = (doc: ReturnType<typeof createCanvasDoc>, ids: string[], readState: (m: string) => Promise<SiteState>, canvasId = "c1") => ({ canvasId, doc, selectedNodeIds: () => ids, readState });
  const lineOf = (r: Awaited<ReturnType<typeof recheckSiteSelection>>) => (r && !r.ok ? r.line : r?.confirm() ?? null);

  it("validates/truncates selection, stores owner+where locally, and clears only matching seq", () => {
    setSiteSelection({ ...sel, text: "x".repeat(900) }, canvasSurf, { section: "work", shared: null });
    expect(getSiteSelection()?.text).toHaveLength(500);
    expect(Object.keys(getSiteSelection()!).sort()).toEqual(["makeId", "page", "rev", "stashId", "tag", "text"]);
    expect(getSiteSelectionEntry()?.where).toEqual({ section: "work", shared: null });
    expect(getSiteSelectionEntry()?.owner).toEqual({ surface: "canvas", canvasId: "c1", frameId: "f1", makeId: MAKE, page: "index", rev: 2 });

    setSiteSelection({ ...sel, rev: 0 }, canvasSurf);
    expect(getSiteSelection()).toBeNull();

    setSiteSelection(sel, panelSurf);
    const pSeq = getSiteSelectionEntry()!.seq;
    setSiteSelection(sel, canvasSurf);
    const cSeq = getSiteSelectionEntry()!.seq;
    expect(cSeq).toBeGreaterThan(pSeq);
    clearSiteSelection(pSeq);
    expect(getSiteSelection()).not.toBeNull();
    setSiteSelection({ ...sel, stashId: "s9" }, canvasSurf);
    clearSiteSelection(cSeq);
    expect(getSiteSelection()?.stashId).toBe("s9");
    clearSiteSelection(getSiteSelectionEntry()!.seq);
    expect(getSiteSelection()).toBeNull();
  });

  it("rechecks ownership/rev/page/selection, preserves in-flight newer picks, and detects mid-send changes", async () => {
    expect(recheckSiteSelection(input(createCanvasDoc(), [], async () => state(2, "f")))).toBeNull();
    let s = setup();
    const ok = await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(2, s.frameId)));
    expect(ok?.ok && ok.selection).toBe(getSiteSelection());
    expect(lineOf(ok)).toBeNull();

    // Stale rev / missing page / owner mismatch / wrong selection / failed read
    s = setup();
    expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(3, s.frameId))))).toBe(STALE_SELECTION);
    expect(getSiteSelection()).toBeNull();
    s = setup("about");
    expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(2, s.frameId, ["index"]))))).toBe(STALE_SELECTION);
    for (const extra of [{ frameId: "other" }, { canvasId: "c9" }, { makeId: `m_${"f".repeat(32)}` }]) {
      s = setup();
      expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(2, s.frameId, ["index"], extra))))).toBe(STALE_SELECTION);
    }
    const read = vi.fn(async () => state(2, "x"));
    s = setup(); expect(lineOf(await recheckSiteSelection(input(createCanvasDoc(), [s.frameId], read)))).toBe(STALE_SELECTION);
    s = setup(); expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId], read, "c2")))).toBe(STALE_SELECTION);
    s = setup(); expect(lineOf(await recheckSiteSelection(input(s.doc, ["other"], read)))).toBe(STALE_SELECTION);
    s = setup(); expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId, "child"], read)))).toBe(STALE_SELECTION);
    expect(read).not.toHaveBeenCalled();
    s = setup(); expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId], () => Promise.reject(new Error("down")))))).toBe(STALE_SELECTION);

    // Newer pick during read stays
    s = setup();
    let resolve!: (st: SiteState) => void;
    const p = recheckSiteSelection(input(s.doc, [s.frameId], () => new Promise((r) => (resolve = r))));
    setSiteSelection({ ...sel, rev: 3, stashId: "s4" }, { surface: "canvas", canvasId: "c1", frameId: s.frameId });
    resolve(state(3, s.frameId));
    expect(lineOf(await p)).toBe(STALE_SELECTION);
    expect(getSiteSelection()?.stashId).toBe("s4");

    // Confirm detects replaced pick, deselected frame, or changed make
    s = setup();
    let r = await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(2, s.frameId)));
    setSiteSelection({ ...sel, stashId: "s4" }, { surface: "canvas", canvasId: "c1", frameId: s.frameId });
    expect(r?.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
    expect(getSiteSelection()?.stashId).toBe("s4");

    s = setup();
    const ids = [s.frameId];
    r = await recheckSiteSelection({ canvasId: "c1", doc: s.doc, selectedNodeIds: () => ids, readState: async () => state(2, s.frameId) });
    ids.pop();
    expect(r?.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
    expect(getSiteSelection()).toBeNull();

    s = setup();
    r = await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(2, s.frameId)));
    setFrameMake(s.doc, s.frameId, `m_${"e".repeat(32)}`, "local-user");
    expect(r?.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
    expect(getSiteSelection()).toBeNull();
  });
});

describe("placement, cardVariant, startInFrame, and itemDrop", () => {
  const frameBox: Box = { l: 0, t: 0, r: 1440, b: 900 };
  const pill = { w: 74, h: 36 };
  const menu = { w: 168, h: 156 };

  it("places compact bar and menu clear of neighbors, resize handles, and narrow viewports; chooses cardVariant", () => {
    const px = 1 / 0.08;
    const spot = placeCompact(frameBox, pill, px, []);
    expect([spot.side, spot.box.r]).toEqual(["above", 1440]);
    expect(spot.box.b).toBeCloseTo(-12 * px);
    expect(placeCompact(frameBox, pill, 1 / 0.02, [{ l: -1e6, t: -1e6, r: 1e6, b: 1e6 }]).side).toBe("above");

    for (const zoom of [0.08, 0.02]) {
      const zpx = 1 / zoom;
      const above: Box = { l: 0, t: -40 * zpx - 600, r: 1440, b: -4 * zpx };
      const right: Box = { l: 1440 + 4 * zpx, t: 0, r: 2880 + 4 * zpx, b: 900 };
      const moved = placeCompact(frameBox, pill, zpx, [above, right]);
      expect(["above", "above-start", "right"]).not.toContain(moved.side);
      expect([above, right].some((o) => overlaps(moved.box, o))).toBe(false);
      for (const others of [[], [{ l: 1500 * zpx, t: -1e5, r: 1e6, b: 1e6 }]]) {
        const ctrl = placeCompact(frameBox, pill, zpx, others).box;
        const at = placeMenu(ctrl, menu, zpx, frameBox, others);
        const mbox = { l: ctrl.l + at.x * zpx, t: ctrl.t + at.y * zpx, r: ctrl.l + (at.x + menu.w) * zpx, b: ctrl.t + (at.y + menu.h) * zpx };
        expect(handleBoxes(frameBox, zpx).some((h) => overlaps(mbox, h))).toBe(false);
      }
    }
    expect(placeMenu({ l: 2000, t: 100, r: 2074, b: 136 }, menu, 1, frameBox, [])).toEqual({ x: 74 - 168, y: 40 });
    const near: Box = { l: 41, t: 274, r: 350, b: 467 };
    const ctrl: Box = { l: 282, t: 229, r: 345, b: 257 };
    const view: Box = { l: 0, t: 0, r: 390, b: 844 };
    const at = placeMenu(ctrl, { w: 146, h: 134 }, 1, near, [], view);
    const box = { l: ctrl.l + at.x, t: ctrl.t + at.y, r: ctrl.l + at.x + 146, b: ctrl.t + at.y + 134 };
    expect(box.l >= view.l && box.r <= view.r && box.t >= view.t && box.b <= view.b).toBe(true);
    expect(handleBoxes(near, 1).some((h) => overlaps(box, h))).toBe(false);

    expect(FULL_CARD_H).toBe(357);
    expect([cardVariant(576, 360, 0), cardVariant(720, 450, 0), cardVariant(720, 450, 440), cardVariant(344, 215, 0), cardVariant(216, 135, 0)]).toEqual(["compact", "full", "compact", "compact", "hint"]);
  });

  it("snapshots startInFrame target/context, blocks busy/empty/no-chat, formats refusal, and dispatches itemDrop", () => {
    const live = {
      surface: "canvas", selectedNodeIds: ["frame-b", "text-1"], itemIds: ["item-1"],
      viewport: { x: 10, y: 20, zoom: 0.5 }, visible: { x: -100, y: -50, width: 800, height: 600 },
      siteSelection: { makeId: `m_${"c".repeat(32)}`, rev: 2, page: "index", stashId: "s1", tag: "h1", text: "Hi" },
    } as AgentContext;
    const sc = startContext(live, "frame-a");
    expect(sc).toMatchObject({ selectedNodeIds: ["frame-a"], itemIds: [], siteStart: { frameId: "frame-a", makeId: null } });
    expect(sc.siteSelection).toBeUndefined();

    const bodies: { message: string; context: AgentContext }[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/agent/chat")) bodies.push(JSON.parse(String(init!.body)));
      return new Promise<Response>(() => {});
    }));
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", text: "x" })).toBe("no-chat");
    let cur = live;
    const off = registerCanvasChat("c1", () => cur);
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", text: "  " })).toBe("empty");
    const draft = `m_${"d".repeat(32)}`;
    expect(startInFrame({ canvasId: "c1", frameId: "frame-a", makeId: draft, text: "  A spring drop  " })).toBe("sent");
    cur = { ...live, selectedNodeIds: ["frame-b"] };
    expect(startInFrame({ canvasId: "c1", frameId: "frame-b", text: "second" })).toBe("busy");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ message: "A spring drop", context: { selectedNodeIds: ["frame-a"], siteStart: { frameId: "frame-a", makeId: draft } } });
    const turns = getSession({ type: "canvas", canvasId: "c1" }).turns;
    expect(frameStart("c1", "frame-a")).toMatchObject({ turnId: turns[1]!.id, makeId: draft });
    expect(frameStart("c1", "frame-b")).toBeNull();
    off();

    const turn = { id: "t1", role: "assistant", status: "done", parts: [{ kind: "tool", name: "build_site", status: "error", error: "The frame changed. Nothing was built." }] } as never;
    expect(startOutcome(turn, { turnId: "t1", text: "a site", makeId: null }, { makeId: null }, null)).toMatchObject({ kind: "problem", text: "The site was not built: The frame changed. Nothing was built." });

    const item: ItemSummary = { id: "a", kind: "image", title: "A", summary: null, tags: [], colors: [], boards: [], cover: null, playable: null, source: "savee", sourceUrl: null, packetType: null, assetCount: 1, typefaces: [], hasPrompt: false, commercialUse: false, origin: "library" };
    const zone = document.createElement("li");
    zone.setAttribute("data-item-drop", "hero");
    const inner = zone.appendChild(document.createElement("span"));
    let got: unknown[] = [];
    zone.addEventListener(ITEM_DROP_EVENT, (e) => (got = droppedItems(e)));
    expect(dropOnTarget(inner, [item])).toBe(true);
    expect(got).toEqual([item]);
    expect([dropOnTarget(document.createElement("div"), [item]), dropOnTarget(null, [item])]).toEqual([false, false]);
    expect(droppedItems(new CustomEvent(ITEM_DROP_EVENT, { detail: [{ id: 1 }, item] }))).toEqual([item]);
    expect(droppedItems(new CustomEvent(ITEM_DROP_EVENT, { detail: "x" }))).toEqual([]);
  });
});
