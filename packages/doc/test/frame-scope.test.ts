import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addShape, addText, agentEditRefusal, createCanvasDoc, createFrame, createSection, focusScope,
  frameScopeGrant, frameSummary, grantFrameIds, pinLivePanel, placeItem, remove, removeOwnNodes,
  resolveSelectionScope, setLocked, setShot, setVisible,
} from "../src/index.ts";
import { arts, cloneDoc, U } from "./helpers.ts";

const A = "agent:chat.c1" as const;
const set = (doc: Y.Doc, id: string, k: string, v: unknown) => arts(doc).get(id)!.set(k, v);
const pin = (doc: Y.Doc, targetId: string) => pinLivePanel(doc, { libraryId: "chat", version: 1, source: 'root = Palette("Tide", ["#112233"])', targetIds: [targetId], x: 0, y: -2000, name: "Tide" }, U);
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

describe("resolveSelectionScope & frameSummary", () => {
  it("resolves selected frames, children, panels, mixed selections, stale ids, shot fields and locks", () => {
    const c = canvas();
    expect(resolveSelectionScope(c.doc, [c.F])).toEqual({ selected: [c.F], dropped: [], frames: [c.F], frame: { id: c.F, via: "selected" }, editable: [c.F, c.f1, c.f2, c.f3] });
    expect(frameSummary(c.doc, c.F)).toMatchObject({ id: c.F, name: "Spring ad", makeType: "ad", makeId: null, locked: false, layers: 3, layerIds: [c.f1, c.f2, c.f3] });
    expect(resolveSelectionScope(c.doc, [c.E])).toMatchObject({ frame: { id: c.E, via: "selected" }, editable: [c.E] });
    expect(resolveSelectionScope(c.doc, [c.T])).toMatchObject({ frame: { id: c.T, via: "selected" }, editable: [c.T, c.t1] });
    setShot(c.doc, c.E, { shotCaption: "Hands", shotType: "close", shotDurationS: 3 }, U);
    expect(frameSummary(c.doc, c.E)?.shot).toEqual({ caption: "Hands", type: "close", durationS: 3 });
    expect(frameSummary(c.doc, c.F)?.shot).toBeUndefined();
    expect(resolveSelectionScope(c.doc, [c.f1])).toEqual({ selected: [c.f1], dropped: [], frames: [], frame: { id: c.F, via: "child" }, editable: [c.f1] });
    expect(resolveSelectionScope(c.doc, [c.f1, c.g1]).frame).toBeNull();
    const p = pin(c.doc, c.F);
    expect(resolveSelectionScope(c.doc, [p], { pinnedPanelId: p })).toEqual({ selected: [p], dropped: [], frames: [], frame: { id: c.F, via: "panel" }, editable: [p] });
    expect(resolveSelectionScope(c.doc, [p]).frame).toBeNull();
    expect(resolveSelectionScope(c.doc, [c.card, c.F])).toMatchObject({ frame: { id: c.F, via: "selected" }, selected: [c.card, c.F], editable: [c.card, c.F, c.f1, c.f2, c.f3] });
    expect(resolveSelectionScope(c.doc, [c.F, c.T])).toMatchObject({ frames: [c.F, c.T], frame: null, editable: [c.F, c.T, c.f1, c.f2, c.f3, c.t1] });
    remove(c.doc, [c.G], U);
    expect(resolveSelectionScope(c.doc, [c.G, c.F, "gone", c.F])).toMatchObject({ selected: [c.F], dropped: [c.G, "gone"], frame: { id: c.F, via: "selected" } });
    expect(resolveSelectionScope(c.doc, [c.G, "gone"])).toEqual({ selected: [], dropped: [c.G, "gone"], frames: [], frame: null, editable: [] });
    setLocked(c.doc, [c.f2], true, U);
    expect(resolveSelectionScope(c.doc, [c.F]).editable).toEqual([c.F, c.f1, c.f3]);
    setLocked(c.doc, [c.F], true, U);
    expect(resolveSelectionScope(c.doc, [c.F]).editable).toEqual([]);
  });
});

describe("grantFrameIds & agentEditRefusal narrow frame scope", () => {
  const scoped = (doc: Y.Doc, sel: string[]) => ({ grantFrameIds: grantFrameIds(doc, sel) });
  it("grants direct layers of explicitly selected frames only, refuses others, locks, grandchildren, sections & views", () => {
    const c = canvas();
    for (const id of [c.f1, c.f2, c.f3]) expect(agentEditRefusal(c.doc, id, A, [c.F], scoped(c.doc, [c.F]))).toBeNull();
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F])).toBe(`node ${c.f1} was not made by this agent and is not selected`);
    for (const id of [c.g1, c.card, c.G]) expect(agentEditRefusal(c.doc, id, A, [c.F], scoped(c.doc, [c.F]))).toMatch(/not made by this agent/);
    expect(agentEditRefusal(c.doc, c.f1, A, [c.f1], scoped(c.doc, [c.f1]))).toBeNull();
    expect(agentEditRefusal(c.doc, c.f2, A, [c.f1], scoped(c.doc, [c.f1]))).toMatch(/not made by this agent/);
    expect(removeOwnNodes(c.doc, [c.f1], A)).toEqual({ removed: [], refused: [c.f1], cascaded: [] });
    const p = pin(c.doc, c.F);
    expect(agentEditRefusal(c.doc, c.f1, A, [p], scoped(c.doc, [p]))).toMatch(/not made by this agent/);
    setLocked(c.doc, [c.f1], true, U);
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F], scoped(c.doc, [c.F]))).toBe(`node ${c.f1} is locked`);
    setLocked(c.doc, [c.f1], false, U);
    setLocked(c.doc, [c.F], true, U);
    expect(agentEditRefusal(c.doc, c.f1, A, [c.F], scoped(c.doc, [c.F]))).toBe(`node ${c.f1} is in locked frame ${c.F}`);
    expect(agentEditRefusal(c.doc, c.F, A, [c.F], scoped(c.doc, [c.F]))).toBe(`node ${c.F} is locked`);
    setLocked(c.doc, [c.F], false, U);
    const deep = addText(c.doc, { frameId: c.F, width: 100, height: 40, text: "deep" }, U);
    set(c.doc, deep, "parentId", c.f1);
    expect(agentEditRefusal(c.doc, deep, A, [c.F, c.f1], scoped(c.doc, [c.F, c.f1]))).toMatch(/not made by this agent/);
    set(c.doc, c.card, "parentId", c.F);
    expect(agentEditRefusal(c.doc, c.card, A, [c.F], scoped(c.doc, [c.F]))).toMatch(/not made by this agent/);
    const S = createSection(c.doc, { left: 0, top: 0, width: 20000, height: 20000, name: "Sec" }, U);
    set(c.doc, c.G, "parentId", S);
    expect(agentEditRefusal(c.doc, c.g1, A, [S], scoped(c.doc, [S]))).toMatch(/not made by this agent/);
    const P = createFrame(c.doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: -5000 }, U);
    const p1 = addText(c.doc, { frameId: P, width: 300, height: 60, text: "x" }, U);
    expect(agentEditRefusal(c.doc, p1, A, [P], scoped(c.doc, [P]))).toBeNull();
    set(c.doc, P, "sitePage", "/about");
    expect(agentEditRefusal(c.doc, p1, A, [P], { grantFrameIds: [P] })).toMatch(/not made by this agent/);
  });
  it("agrees with resolveSelectionScope, filters hidden/built/view frames, and respects send-time snapshot", () => {
    const c = canvas();
    setLocked(c.doc, [c.f2, c.G], true, U);
    const sel = [c.F, c.G, c.card, c.t1], editable = new Set(resolveSelectionScope(c.doc, sel).editable);
    for (const id of [c.F, c.f1, c.f2, c.f3, c.E, c.T, c.t1, c.G, c.g1, c.card]) {
      expect(agentEditRefusal(c.doc, id, A, sel, scoped(c.doc, sel)) === null, id).toBe(editable.has(id));
      expect(frameScopeGrant(c.doc, id, grantFrameIds(c.doc, sel)), id).toBe([c.f1, c.f3].includes(id));
    }
    const c2 = canvas();
    expect(grantFrameIds(c2.doc, [c2.F, c2.card, c2.F, "gone", c2.T])).toEqual([c2.F, c2.T]);
    expect(grantFrameIds(c2.doc, [c2.f1, c2.card, pin(c2.doc, c2.F)])).toEqual([]);
    setVisible(c2.doc, [c2.G], false, U);
    const built = createFrame(c2.doc, { makeType: "site", presetId: "site-desktop", name: "Built", x: 0, y: -5000, makeId: "m_" + "b".repeat(32) }, U);
    const view = createFrame(c2.doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: -9000 }, U);
    set(c2.doc, view, "sitePage", "about");
    const draft = createFrame(c2.doc, { makeType: "site", presetId: "site-desktop", name: "Draft", x: 0, y: -13000 }, U);
    expect(grantFrameIds(c2.doc, [c2.F, c2.G, built, view, draft])).toEqual([c2.F, draft]);
    const b1 = addText(c2.doc, { frameId: built, width: 300, height: 60, text: "x" }, U);
    const d1 = addText(c2.doc, { frameId: draft, width: 300, height: 60, text: "x" }, U);
    expect(agentEditRefusal(c2.doc, c2.g1, A, [c2.G], { grantFrameIds: [c2.G] })).toMatch(/not made by this agent/);
    expect(agentEditRefusal(c2.doc, b1, A, [built], { grantFrameIds: [built] })).toMatch(/not made by this agent/);
    expect(agentEditRefusal(c2.doc, d1, A, [draft], { grantFrameIds: [draft] })).toBeNull();
    const before = cloneDoc(c2.doc);
    remove(c2.doc, [c2.F], U);
    expect(agentEditRefusal(before, c2.f1, A, [c2.F], { grantFrameIds: grantFrameIds(c2.doc, [c2.F]) })).toMatch(/not made by this agent/);
    const grants = grantFrameIds(before, [c2.F, c2.T]);
    setVisible(before, [c2.F], false, U);
    expect(agentEditRefusal(before, c2.f1, A, [c2.F], { grantFrameIds: grants })).toMatch(/not made by this agent/);
    setLocked(before, [c2.T], true, U);
    expect(agentEditRefusal(before, c2.t1, A, [c2.T], { grantFrameIds: grants })).toBe(`node ${c2.t1} is in locked frame ${c2.T}`);
  });
});

describe("focusScope", () => {
  it("summarizes frames, caps at 8, counts inside/others, handles panels/stale ids and clips long names", () => {
    const c = canvas();
    expect(focusScope(c.doc, [c.F])).toEqual({ frames: [{ id: c.F, name: "Spring ad", makeType: "ad", layers: 3 }], frameCount: 1, via: "selected", others: 0 });
    expect(focusScope(c.doc, [c.F, c.f1, c.card])).toMatchObject({ frameCount: 1, via: "selected", others: 1 });
    expect(focusScope(c.doc, [c.f1, c.card])).toEqual({ frames: [{ id: c.F, name: "Spring ad", makeType: "ad", layers: 3 }], frameCount: 1, via: "child", others: 1, inside: 1 });
    expect(focusScope(c.doc, [c.f1, c.f2])).toMatchObject({ via: "child", others: 0, inside: 2 });
    expect(focusScope(c.doc, [c.card])).toEqual({ frames: [], frameCount: 0, via: null, others: 1 });
    expect(focusScope(c.doc, [c.f1, c.g1])).toEqual({ frames: [], frameCount: 0, via: null, others: 2 });
    expect(focusScope(c.doc, ["gone"])).toBeNull();
    expect(focusScope(c.doc, [])).toBeNull();
    const p = pin(c.doc, c.G);
    expect(focusScope(c.doc, [p])).toMatchObject({ frames: [{ id: c.G }], via: "panel", others: 1 });
    expect(focusScope(c.doc, [p, "gone"])).toMatchObject({ frames: [{ id: c.G }], via: "panel", others: 1 });
    expect(focusScope(c.doc, [p, p])).toMatchObject({ frames: [{ id: c.G }], via: "panel", others: 1 });
    set(c.doc, c.F, "name", "x".repeat(150));
    expect(focusScope(c.doc, [c.F])!.frames[0]!.name).toBe(`${"x".repeat(80)}…`);
    const many = Array.from({ length: 10 }, (_, i) => createFrame(c.doc, { makeType: "ad", presetId: "ad-square", name: `F${i}`, x: 0, y: 9000 + i * 2000 }, U));
    expect([focusScope(c.doc, many)!.frames.length, focusScope(c.doc, many)!.frameCount]).toEqual([8, 10]);
  });
});
