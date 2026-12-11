/**
 * W1-D: a frame is a scope. The resolver (what is selected, the frame the talk is about, what may be edited) and the
 * one narrow write right it adds to agentEditRefusal: with `grantFrameIds` (the frames the server granted at send), an
 * explicitly selected frame lets the agent edit its direct layers in place. Every refusal around that right has a case here.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addShape,
  addText,
  agentEditRefusal,
  createCanvasDoc,
  createFrame,
  createSection,
  focusScope,
  frameScopeGrant,
  frameSummary,
  grantFrameIds,
  pinLivePanel,
  placeItem,
  remove,
  removeOwnNodes,
  resolveSelectionScope,
  setLocked,
  setShot,
  setVisible,
} from "../src/index.ts";

const U = "local-user" as const;
const A = "agent:chat.c1" as const;
const set = (doc: Y.Doc, id: string, k: string, v: unknown) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).set(k, v);

/** A canvas with: frame F (two texts and a shape), empty frame E, text-only frame T, frame G (one text), a root card. */
function canvas() {
  const doc = createCanvasDoc();
  const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Spring ad", x: 0, y: 0 }, U);
  const f1 = addText(doc, { frameId: F, width: 300, height: 60, text: "Headline" }, U);
  const f2 = addText(doc, { frameId: F, width: 300, height: 60, text: "Sub" }, U);
  const f3 = addShape(doc, { frameId: F, shape: "rect", x: 0, y: 0, width: 100, height: 100 }, U);
  const E = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", name: "Shot 1", x: 3000, y: 0 }, U);
  const T = createFrame(doc, { makeType: "board", presetId: "board-free", name: "Words", x: 6000, y: 0 }, U);
  const t1 = addText(doc, { frameId: T, width: 300, height: 60, text: "Only words" }, U);
  const G = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Other ad", x: 9000, y: 0 }, U);
  const g1 = addText(doc, { frameId: G, width: 300, height: 60, text: "Other" }, U);
  const card = placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 3000 }, U);
  return { doc, F, f1, f2, f3, E, T, t1, G, g1, card };
}

describe("resolveSelectionScope", () => {
  it("a selected frame with layers: it is the frame, and its direct layers may be edited", () => {
    const c = canvas();
    const s = resolveSelectionScope(c.doc, [c.F]);
    expect(s).toEqual({ selected: [c.F], dropped: [], frames: [c.F], frame: { id: c.F, via: "selected" }, editable: [c.F, c.f1, c.f2, c.f3] });
    expect(frameSummary(c.doc, c.F)).toMatchObject({ id: c.F, name: "Spring ad", makeType: "ad", makeId: null, locked: false, layers: 3, layerIds: [c.f1, c.f2, c.f3] });
  });

  it("an empty frame and a text-only frame are frames too", () => {
    const c = canvas();
    expect(resolveSelectionScope(c.doc, [c.E])).toMatchObject({ frame: { id: c.E, via: "selected" }, editable: [c.E] });
    expect(frameSummary(c.doc, c.E)).toMatchObject({ name: "Shot 1", makeType: "storyboard", layers: 0, layerIds: [] });
    expect(resolveSelectionScope(c.doc, [c.T])).toMatchObject({ frame: { id: c.T, via: "selected" }, editable: [c.T, c.t1] });
    expect(frameSummary(c.doc, c.T)).toMatchObject({ layers: 1 });
  });

  it("a storyboard shot carries its shot fields", () => {
    const c = canvas();
    setShot(c.doc, c.E, { shotCaption: "Hands open the box", shotType: "close", shotDurationS: 3 }, U);
    expect(frameSummary(c.doc, c.E)?.shot).toEqual({ caption: "Hands open the box", type: "close", durationS: 3 });
    expect(frameSummary(c.doc, c.F)?.shot).toBeUndefined();
  });

  it("a frame reached through a selected child is context only: it gives no edit right", () => {
    const c = canvas();
    const s = resolveSelectionScope(c.doc, [c.f1]);
    expect(s).toEqual({ selected: [c.f1], dropped: [], frames: [], frame: { id: c.F, via: "child" }, editable: [c.f1] });
    // Children of two frames: no single frame is the talk.
    expect(resolveSelectionScope(c.doc, [c.f1, c.g1]).frame).toBeNull();
  });

  it("a pinned panel's frame is context only, and only when the caller names the panel", () => {
    const c = canvas();
    const p = pinLivePanel(c.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [c.F], x: 0, y: -2000, name: "Tide" }, U);
    expect(resolveSelectionScope(c.doc, [p], { pinnedPanelId: p })).toEqual({ selected: [p], dropped: [], frames: [], frame: { id: c.F, via: "panel" }, editable: [p] });
    expect(resolveSelectionScope(c.doc, [p]).frame).toBeNull();
  });

  it("a frame plus cards: the frame is the talk, the cards stay selected", () => {
    const c = canvas();
    const s = resolveSelectionScope(c.doc, [c.card, c.F]);
    expect(s.frame).toEqual({ id: c.F, via: "selected" });
    expect(s.selected).toEqual([c.card, c.F]);
    expect(s.editable).toEqual([c.card, c.F, c.f1, c.f2, c.f3]);
  });

  it("several frames: no single frame, every selected frame's layers may be edited", () => {
    const c = canvas();
    const s = resolveSelectionScope(c.doc, [c.F, c.T]);
    expect(s.frames).toEqual([c.F, c.T]);
    expect(s.frame).toBeNull();
    expect(s.editable).toEqual([c.F, c.T, c.f1, c.f2, c.f3, c.t1]);
  });

  it("stale ids are dropped; none left is an empty selection", () => {
    const c = canvas();
    remove(c.doc, [c.G], U);
    expect(resolveSelectionScope(c.doc, [c.G, c.F, "gone", c.F])).toMatchObject({ selected: [c.F], dropped: [c.G, "gone"], frame: { id: c.F, via: "selected" } });
    expect(resolveSelectionScope(c.doc, [c.G, "gone"])).toEqual({ selected: [], dropped: [c.G, "gone"], frames: [], frame: null, editable: [] });
  });

  it("locks: a locked layer and every layer of a locked frame are not editable", () => {
    const c = canvas();
    setLocked(c.doc, [c.f2], true, U);
    expect(resolveSelectionScope(c.doc, [c.F]).editable).toEqual([c.F, c.f1, c.f3]);
    setLocked(c.doc, [c.F], true, U);
    expect(resolveSelectionScope(c.doc, [c.F]).editable).toEqual([]);
  });
});

describe("agentEditRefusal with grantFrameIds (the narrow write right)", () => {
  /** The grant list the server resolves at send time for this selection. */
  const scoped = (doc: Y.Doc, sel: string[]) => ({ grantFrameIds: grantFrameIds(doc, sel) });

  it("allows an in-place edit of a direct layer of an explicitly selected frame", () => {
    const c = canvas();
    for (const id of [c.f1, c.f2, c.f3]) expect(agentEditRefusal(c.doc, id, A, [c.F], scoped(c.doc, [c.F]))).toBeNull();
    expect(agentEditRefusal(c.doc, c.t1, A, [c.T], scoped(c.doc, [c.T]))).toBeNull();
  });

  it("without the flag (deletes, re-parents and every other caller) nothing changes", () => {
    const c = canvas();
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F])).toBe(`node ${c.f1} was not made by this agent and is not selected`);
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F], {})).toMatch(/not made by this agent and is not selected/);
  });

  it("refuses an unselected node, a node in another frame and the root card", () => {
    const c = canvas();
    expect(agentEditRefusal(c.doc, c.g1, A, [c.F], scoped(c.doc, [c.F]))).toMatch(/not made by this agent and is not selected/);
    expect(agentEditRefusal(c.doc, c.card, A, [c.F], scoped(c.doc, [c.F]))).toMatch(/not made by this agent and is not selected/);
    expect(agentEditRefusal(c.doc, c.G, A, [c.F], scoped(c.doc, [c.F]))).toMatch(/not made by this agent and is not selected/);
    expect(agentEditRefusal(c.doc, c.f1, A, [], scoped(c.doc, []))).toMatch(/not made by this agent and is not selected/);
  });

  it("refuses a sibling when only a child is selected (the frame is context only)", () => {
    const c = canvas();
    expect(agentEditRefusal(c.doc, c.f1, A, [c.f1], scoped(c.doc, [c.f1]))).toBeNull();
    expect(agentEditRefusal(c.doc, c.f2, A, [c.f1], scoped(c.doc, [c.f1]))).toMatch(/not made by this agent and is not selected/);
  });

  it("refuses a sibling when only a pinned panel of the frame is selected", () => {
    const c = canvas();
    const p = pinLivePanel(c.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [c.F], x: 0, y: -2000, name: "Tide" }, U);
    expect(agentEditRefusal(c.doc, c.f1, A, [p], scoped(c.doc, [p]))).toMatch(/not made by this agent and is not selected/);
  });

  it("refuses a locked layer, with today's words", () => {
    const c = canvas();
    setLocked(c.doc, [c.f1], true, U);
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F], scoped(c.doc, [c.F]))).toBe(`node ${c.f1} is locked`);
  });

  it("refuses a layer of a locked frame", () => {
    const c = canvas();
    setLocked(c.doc, [c.F], true, U);
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F], scoped(c.doc, [c.F]))).toBe(`node ${c.f1} is in locked frame ${c.F}`);
    expect(agentEditRefusal(c.doc, c.F, A, [c.F], scoped(c.doc, [c.F]))).toBe(`node ${c.F} is locked`);
  });

  it("refuses a grandchild, a non-layer node parented to the frame, and a frame's layer reached through a section", () => {
    const c = canvas();
    // A native node whose parent is a layer (never made by the app, so built raw): not a direct layer.
    const deep = addText(c.doc, { frameId: c.F, width: 100, height: 40, text: "deep" }, U);
    set(c.doc, deep, "parentId", c.f1);
    expect(agentEditRefusal(c.doc, deep, A, [c.F], scoped(c.doc, [c.F]))).toMatch(/not made by this agent and is not selected/);
    // Selecting the parent layer gives nothing either: only a frame grants its children.
    expect(agentEditRefusal(c.doc, deep, A, [c.f1], scoped(c.doc, [c.f1]))).toMatch(/not made by this agent and is not selected/);
    expect(agentEditRefusal(c.doc, deep, A, [c.F, c.f1], scoped(c.doc, [c.F, c.f1]))).toMatch(/not made by this agent and is not selected/);
    // An item card with the frame as parent (also raw): not a layer.
    set(c.doc, c.card, "parentId", c.F);
    expect(agentEditRefusal(c.doc, c.card, A, [c.F], scoped(c.doc, [c.F]))).toMatch(/not made by this agent and is not selected/);
    // A frame inside a selected section: the section is not a frame, so its frame's layers get nothing.
    const S = createSection(c.doc, { left: 0, top: 0, width: 20000, height: 20000, name: "Sec" }, U);
    set(c.doc, c.G, "parentId", S);
    expect(agentEditRefusal(c.doc, c.g1, A, [S], scoped(c.doc, [S]))).toMatch(/not made by this agent and is not selected/);
    expect(resolveSelectionScope(c.doc, [c.F]).editable).not.toContain(deep);
  });

  it("refuses the layers of a site page view", () => {
    const c = canvas();
    const P = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: -5000 }, U);
    const p1 = addText(c.doc, { frameId: P, width: 300, height: 60, text: "x" }, U);
    expect(agentEditRefusal(c.doc, p1, A, [P], scoped(c.doc, [P]))).toBeNull();
    // A page view takes no layers; one that has a layer anyway (raw) gives no right over it.
    set(c.doc, P, "sitePage", "/about");
    expect(agentEditRefusal(c.doc, p1, A, [P], scoped(c.doc, [P]))).toMatch(/not made by this agent and is not selected/);
    expect(agentEditRefusal(c.doc, p1, A, [P], { grantFrameIds: [P] })).toMatch(/not made by this agent and is not selected/);
  });

  it("a delete of a selected frame's layer is still refused (removeOwnNodes has no frame scope)", () => {
    const c = canvas();
    expect(removeOwnNodes(c.doc, [c.f1], A)).toEqual({ removed: [], refused: [c.f1], cascaded: [] });
  });

  it("the resolver's editable list and agentEditRefusal agree on a mixed canvas", () => {
    const c = canvas();
    setLocked(c.doc, [c.f2], true, U);
    setLocked(c.doc, [c.G], true, U);
    const sel = [c.F, c.G, c.card, c.t1];
    const editable = new Set(resolveSelectionScope(c.doc, sel).editable);
    for (const id of [c.F, c.f1, c.f2, c.f3, c.E, c.T, c.t1, c.G, c.g1, c.card]) {
      expect(agentEditRefusal(c.doc, id, A, sel, scoped(c.doc, sel)) === null, id).toBe(editable.has(id));
      expect(frameScopeGrant(c.doc, id, grantFrameIds(c.doc, sel)), id).toBe([c.f1, c.f3].includes(id));
    }
  });
});

describe("the send-time grant list (fix batch 1, BLOCK 1 and WARN 1)", () => {
  it("holds the live, explicitly selected frames, once each; a child, a card or a stale id grants nothing", () => {
    const c = canvas();
    expect(grantFrameIds(c.doc, [c.F, c.card, c.F, "gone", c.T])).toEqual([c.F, c.T]);
    expect(grantFrameIds(c.doc, [c.f1, c.card])).toEqual([]);
    const p = pinLivePanel(c.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [c.F], x: 0, y: -2000, name: "Tide" }, U);
    expect(grantFrameIds(c.doc, [p])).toEqual([]);
  });

  it("leaves out a hidden frame, a site page view and a built site; keeps a site frame with no build", () => {
    const c = canvas();
    setVisible(c.doc, [c.G], false, U);
    const built = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "Built", x: 0, y: -5000, makeId: "m_" + "b".repeat(32) }, U);
    const view = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: -9000 }, U);
    set(c.doc, view, "sitePage", "about");
    const source = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "Draft", x: 0, y: -13000 }, U);
    expect(grantFrameIds(c.doc, [c.F, c.G, built, view, source])).toEqual([c.F, source]);
    const b1 = addText(c.doc, { frameId: built, width: 300, height: 60, text: "x" }, U);
    const s1 = addText(c.doc, { frameId: source, width: 300, height: 60, text: "x" }, U);
    expect(resolveSelectionScope(c.doc, [c.G, built, source]).editable).toEqual([c.G, built, source, s1]);
    // Even a forged grant list gives no right over a hidden frame's or a built site's layers.
    expect(agentEditRefusal(c.doc, c.g1, A, [c.G], { grantFrameIds: [c.G] })).toMatch(/not made by this agent and is not selected/);
    expect(agentEditRefusal(c.doc, b1, A, [built], { grantFrameIds: [built] })).toMatch(/not made by this agent and is not selected/);
    expect(agentEditRefusal(c.doc, s1, A, [source], { grantFrameIds: [source] })).toBeNull();
  });

  it("the raw selection grants nothing by itself: a frame left out at send stays out", () => {
    const c = canvas();
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F], { grantFrameIds: [] })).toMatch(/not made by this agent and is not selected/);
    // Missing when the message was sent, back on the canvas during the run (another peer's undo): still no grant.
    const before = Y.encodeStateAsUpdate(c.doc);
    remove(c.doc, [c.F], U);
    const grants = grantFrameIds(c.doc, [c.F]);
    expect(grants).toEqual([]);
    const back = new Y.Doc();
    Y.applyUpdate(back, before);
    expect(agentEditRefusal(back, c.f1, A, [c.F], { grantFrameIds: grants })).toMatch(/not made by this agent and is not selected/);
  });

  it("a frame granted at send and hidden or locked before the edit grants nothing then", () => {
    const c = canvas();
    const grants = grantFrameIds(c.doc, [c.F, c.T]);
    setVisible(c.doc, [c.F], false, U);
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F], { grantFrameIds: grants })).toMatch(/not made by this agent and is not selected/);
    setLocked(c.doc, [c.T], true, U);
    expect(agentEditRefusal(c.doc, c.t1, A, [c.T], { grantFrameIds: grants })).toBe(`node ${c.t1} is in locked frame ${c.T}`);
  });
});

describe("focusScope (what the chip and the server focus carry)", () => {
  it("one selected frame: its name, make type and layer count; empty and text-only frames too", () => {
    const c = canvas();
    expect(focusScope(c.doc, [c.F])).toEqual({ frames: [{ id: c.F, name: "Spring ad", makeType: "ad", layers: 3 }], frameCount: 1, via: "selected", others: 0 });
    expect(focusScope(c.doc, [c.E])).toEqual({ frames: [{ id: c.E, name: "Shot 1", makeType: "storyboard", layers: 0 }], frameCount: 1, via: "selected", others: 0 });
    expect(focusScope(c.doc, [c.T])?.frames[0]).toMatchObject({ name: "Words", layers: 1 });
  });

  it("a frame plus cards counts the cards as others, not the frame's own layers", () => {
    const c = canvas();
    expect(focusScope(c.doc, [c.F, c.f1, c.card])).toMatchObject({ frameCount: 1, via: "selected", others: 1 });
  });

  it("several frames are listed (capped) and counted", () => {
    const c = canvas();
    expect(focusScope(c.doc, [c.F, c.E, c.T])).toMatchObject({ frameCount: 3, via: "selected", others: 0 });
    const many = Array.from({ length: 10 }, (_, i) => createFrame(c.doc, { makeType: "ad", presetId: "ad-square", name: `F${i}`, x: 0, y: 9000 + i * 2000 }, U));
    const s = focusScope(c.doc, many)!;
    expect([s.frames.length, s.frameCount]).toEqual([8, 10]);
  });

  it("a child or a single pinned panel names its frame as context", () => {
    const c = canvas();
    expect(focusScope(c.doc, [c.f1, c.f2])).toMatchObject({ frames: [{ id: c.F }], frameCount: 1, via: "child", others: 0, inside: 2 });
    const p = pinLivePanel(c.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [c.G], x: 0, y: -3000, name: "Tide" }, U);
    expect(focusScope(c.doc, [p])).toMatchObject({ frames: [{ id: c.G }], via: "panel", others: 1 });
  });

  it("cards only or layers of two frames: no frame; stale ids only: null (the canvas case)", () => {
    const c = canvas();
    expect(focusScope(c.doc, [c.card])).toEqual({ frames: [], frameCount: 0, via: null, others: 1 });
    expect(focusScope(c.doc, [c.f1, c.g1])).toEqual({ frames: [], frameCount: 0, via: null, others: 2 });
    expect(focusScope(c.doc, ["gone-1", "gone-2"])).toBeNull();
    expect(focusScope(c.doc, [])).toBeNull();
    expect(focusScope(c.doc, ["gone", c.F])).toMatchObject({ frameCount: 1, others: 0 });
  });

  it("a pinned panel beside a stale or repeated id still names its frame (fix batch 1, WARN 4)", () => {
    const c = canvas();
    const p = pinLivePanel(c.doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [c.G], x: 0, y: -3000, name: "Tide" }, U);
    expect(focusScope(c.doc, [p, "gone"])).toMatchObject({ frames: [{ id: c.G }], via: "panel", others: 1 });
    expect(focusScope(c.doc, [p, p])).toMatchObject({ frames: [{ id: c.G }], via: "panel", others: 1 });
  });

  it("a layer plus a root card: one node inside the frame, one outside (fix batch 1, WARN 4)", () => {
    const c = canvas();
    expect(focusScope(c.doc, [c.f1, c.card])).toEqual({ frames: [{ id: c.F, name: "Spring ad", makeType: "ad", layers: 3 }], frameCount: 1, via: "child", others: 1, inside: 1 });
    expect(focusScope(c.doc, [c.f1, c.f2])).toMatchObject({ via: "child", others: 0, inside: 2 });
  });

  it("clips a long frame name", () => {
    const c = canvas();
    set(c.doc, c.F, "name", "x".repeat(150));
    expect(focusScope(c.doc, [c.F])!.frames[0]!.name).toBe(`${"x".repeat(80)}…`);
  });
});
