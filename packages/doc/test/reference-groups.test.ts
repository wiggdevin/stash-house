/**
 * Reference notes and groups (2026-12-12): setReference, groupNodes, setGroup, renameGroup, ungroup, fitGroup,
 * groupBounds, refitGroups, listGroups, replaceItemNode, the three section fixes (move, duplicate, copy) and the sync
 * gate for the new keys. Fixture ids and titles are synthetic.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  GROUP_PAD,
  LOCAL,
  addCard,
  addLayer,
  addText,
  applyMembership,
  copyNodes,
  createCanvasDoc,
  createFrame,
  createSection,
  createUndoManager,
  duplicate,
  fitGroup,
  groupBounds,
  groupNodes,
  listGroups,
  moveBy,
  ops,
  orderMembership,
  paste,
  pinLivePanel,
  planCardToLayer,
  planLayerToCard,
  refitGroups,
  remove,
  rename,
  renameGroup,
  replaceItemNode,
  setGroup,
  setGroupProblem,
  setLocked,
  setReference,
  ungroup,
  undoStepItemIds,
  updateProblem,
  type LayerSourceItem,
  type MembershipStep,
} from "../src/index.ts";
import { CanvasItemNodeSchema, REFERENCE_NOTE_MAX } from "@stash/schema";

const U = LOCAL;
const A = "agent:test" as const;
const media = (path: string) => ({ root: "store" as const, path });
const IMAGE: LayerSourceItem = { id: "syn-img", kind: "image", title: "Synthetic image", cover: null, payload: { media: media("syn/a.jpg"), width: 1600, height: 1200 } } as never;
const arts = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("artboards");
const secs = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("sections");
const node = (d: Y.Doc, id: string) => (arts(d).get(id) ?? secs(d).get(id))?.toJSON() as Record<string, any> | undefined;
const card = (d: Y.Doc, x = 0, y = 0, itemId = "syn-img") =>
  ops.placeItem(d, { itemId, itemKind: "image", x, y, width: 200, height: 100, cache: { title: "Synthetic", width: 200, height: 100 } }, U);
const kit = (d: Y.Doc, x = 0) =>
  ops.placeItem(d, { itemId: "syn-kit", itemKind: "design-kit", x, y: 0, width: 320, height: 240, parts: ["palette", "prompt", "assets[0]"] }, U);
const frame = (d: Y.Doc, x = 0) => createFrame(d, { makeType: "board" as never, presetId: "board-free", x, y: 0 }, U);
const layer = (d: Y.Doc, f: string) =>
  addLayer(d, { frameId: f, itemId: IMAGE.id, itemKind: "image", media: media("syn/a.jpg"), mediaKind: "image", x: 10, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: "Syn layer" }, U);
const panel = (d: Y.Doc, target: string) => pinLivePanel(d, { libraryId: "chat", version: 1, source: 'root = Palette("Syn", ["#112233"])', targetIds: [target], x: 0, y: -2000, name: "Syn panel" }, U);
const peer = (d: Y.Doc) => {
  const v = new Y.Doc();
  Y.applyUpdate(v, Y.encodeStateAsUpdate(d));
  return v;
};
const delta = (d: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(d, Y.encodeStateVector(base));
const sync = (a: Y.Doc, b: Y.Doc) => {
  Y.applyUpdate(b, delta(a, b));
  Y.applyUpdate(a, delta(b, a));
};
const step = (r: MembershipStep | string) => {
  if (typeof r === "string") throw new Error(r);
  return r;
};
const apply = (d: Y.Doc, steps: MembershipStep[]) => {
  const plan = orderMembership(d, steps);
  if (typeof plan === "string") throw new Error(plan);
  applyMembership(d, plan, U);
};
/** One undo step per op: stop capturing between ops. */
const undoable = (d: Y.Doc) => {
  const um = createUndoManager(d, U);
  return { um, cut: () => um.stopCapturing() };
};

describe("setReference", () => {
  it("sets a trimmed note and a role, changes one key alone, and clears with null or an empty note", () => {
    const d = createCanvasDoc();
    const c = card(d);
    setReference(d, c, { referenceNote: "  use this layout  ", referenceRole: "layout" }, U);
    expect(node(d, c)).toMatchObject({ referenceNote: "use this layout", referenceRole: "layout" });
    setReference(d, c, { referenceRole: "branding" }, U);
    expect(node(d, c)).toMatchObject({ referenceNote: "use this layout", referenceRole: "branding" });
    setReference(d, c, { referenceNote: null }, U);
    expect(node(d, c)).not.toHaveProperty("referenceNote");
    expect(node(d, c)!.referenceRole).toBe("branding");
    setReference(d, c, { referenceNote: "again" }, U);
    setReference(d, c, { referenceNote: "   ", referenceRole: null }, U);
    expect(node(d, c)).not.toHaveProperty("referenceNote");
    expect(node(d, c)).not.toHaveProperty("referenceRole");
  });

  it("works on a media layer and keeps both keys through the card <-> layer trip", () => {
    const d = createCanvasDoc();
    const f = frame(d);
    const l = layer(d, f);
    setReference(d, l, { referenceNote: "good for the ai chat", referenceRole: "component" }, U);
    expect(node(d, l)).toMatchObject({ referenceNote: "good for the ai chat", referenceRole: "component" });
    apply(d, [step(planLayerToCard(d, l, IMAGE, { title: "Syn", cover: null, width: 400, height: 300 }))]);
    expect(node(d, l)).toMatchObject({ type: "item", referenceNote: "good for the ai chat", referenceRole: "component" });
    apply(d, [step(planCardToLayer(d, l, f, IMAGE))]);
    expect(node(d, l)).toMatchObject({ type: "layer", referenceNote: "good for the ai chat", referenceRole: "component" });
  });

  it("refuses bad input and bad targets without writing", () => {
    const d = createCanvasDoc();
    const c = card(d);
    const f = frame(d);
    const t = addText(d, { frameId: f, text: "Syn", x: 0, y: 0, width: 100, height: 40 } as never, U);
    const s = createSection(d, { left: 0, top: 0 }, U);
    const before = JSON.stringify(d.toJSON());
    expect(() => setReference(d, c, {}, U)).toThrow(/empty/);
    expect(() => setReference(d, c, { referenceNote: undefined }, U)).toThrow(/empty/);
    expect(() => setReference(d, c, { nope: 1 } as never, U)).toThrow(/unknown key/);
    expect(() => setReference(d, c, { referenceNote: "x".repeat(REFERENCE_NOTE_MAX + 1) }, U)).toThrow(/at most 2000/);
    expect(() => setReference(d, c, { referenceRole: "hero" as never }, U)).toThrow(/unknown role/);
    expect(() => setReference(d, c, { referenceNote: 3 as never }, U)).toThrow(/string or null/);
    expect(() => setReference(d, "missing", { referenceRole: "type" }, U)).toThrow(/not found/);
    expect(() => setReference(d, f, { referenceRole: "type" }, U)).toThrow(/not an item or a media layer/);
    expect(() => setReference(d, t, { referenceRole: "type" }, U)).toThrow(/not an item or a media layer/);
    expect(() => setReference(d, s, { referenceRole: "type" }, U)).toThrow(/is a group/);
    setLocked(d, [c], true, U);
    const locked = JSON.stringify(d.toJSON());
    expect(() => setReference(d, c, { referenceRole: "type" }, U)).toThrow(/locked/);
    expect(JSON.stringify(d.toJSON())).toBe(locked);
    expect(before).not.toBe(locked);
    expect(setReference(d, card(d), { referenceNote: "x".repeat(REFERENCE_NOTE_MAX) }, U)).toBe(true);
  });

  it("is one undo step, and redo puts it back", () => {
    const d = createCanvasDoc();
    const c = card(d);
    const { um, cut } = undoable(d);
    setReference(d, c, { referenceNote: "make it stronger", referenceRole: "branding" }, U);
    cut();
    setReference(d, c, { referenceNote: null }, U);
    um.undo();
    expect(node(d, c)).toMatchObject({ referenceNote: "make it stronger", referenceRole: "branding" });
    um.undo();
    expect(node(d, c)).not.toHaveProperty("referenceNote");
    expect(node(d, c)).not.toHaveProperty("referenceRole");
    um.redo();
    expect(node(d, c)).toMatchObject({ referenceNote: "make it stronger", referenceRole: "branding" });
  });

  it("a note edit in one tab and a role edit in another both survive the merge", () => {
    const a = createCanvasDoc();
    const c = card(a);
    const b = peer(a);
    setReference(a, c, { referenceNote: "note from A" }, U);
    setReference(b, c, { referenceRole: "motion" }, U);
    sync(a, b);
    for (const d of [a, b]) expect(node(d, c)).toMatchObject({ referenceNote: "note from A", referenceRole: "motion" });
  });
});

describe("groups", () => {
  it("groupNodes wraps items, detached parts, frames, cards and panels in a fitted autoFit group", () => {
    const d = createCanvasDoc();
    const c = card(d, 0, 0);
    const f = frame(d, 2000);
    layer(d, f);
    const note = addCard(d, { cardKind: "note", title: "Syn", x: -1000, y: 0 }, U);
    const p = panel(d, f);
    const k = kit(d, 5000);
    const [palette] = ops.explode(d, k, U);
    const loose = ops.detach(d, palette!, U, { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] });
    const g = groupNodes(d, [c, f, note, p, loose], "  Moodboard ", U);
    const s = node(d, g)!;
    expect(s).toMatchObject({ type: "section", name: "Moodboard", autoFitEnabled: true, parentId: null });
    expect(s).not.toHaveProperty("createdBy");
    for (const id of [c, f, note, p, loose]) expect(node(d, id)!.parentId).toBe(g);
    // The box fits every member with GROUP_PAD.
    const b = groupBounds(d, g)!;
    expect(b).toEqual({ left: s.left, top: s.top, width: s.width, height: s.height });
    const c0 = node(d, c)!;
    expect(s.left - s.width / 2).toBeLessThanOrEqual(c0.left - c0.width / 2 - GROUP_PAD);
    expect(listGroups(d)).toEqual([{ id: g, name: "Moodboard", bounds: { left: s.left, top: s.top, width: s.width, height: s.height }, memberIds: expect.arrayContaining([c, f, note, p, loose]), locked: false, autoFitEnabled: true }]);
    expect(listGroups(d)[0]!.memberIds).toHaveLength(5);
    expect(groupNodes(d, [card(d, 9000)], undefined, A)).toBeTruthy();
    const agentGroup = listGroups(d).find((x) => x.id !== g)!;
    expect(node(d, agentGroup.id)).toMatchObject({ name: "Group", createdBy: A });
  });

  it("refuses attached parts, frame layers, groups, locked and missing nodes, and bad names, without writing", () => {
    const d = createCanvasDoc();
    const k = kit(d);
    const [part] = ops.explode(d, k, U);
    const f = frame(d, 3000);
    const l = layer(d, f);
    const c = card(d, -3000);
    const s = createSection(d, { left: 0, top: 0 }, U);
    setLocked(d, [c], true, U);
    const before = JSON.stringify(d.toJSON());
    expect(() => groupNodes(d, [part!], "G", U)).toThrow(/attached part/);
    expect(() => groupNodes(d, [l], "G", U)).toThrow(/frame layer/);
    expect(() => groupNodes(d, [s], "G", U)).toThrow(/do not nest/);
    expect(() => groupNodes(d, [c], "G", U)).toThrow(/locked/);
    expect(() => groupNodes(d, ["missing"], "G", U)).toThrow(/not found/);
    expect(() => groupNodes(d, [], "G", U)).toThrow(/no nodes/);
    expect(() => groupNodes(d, [k], "   ", U)).toThrow(/empty/);
    expect(() => groupNodes(d, [k], "x".repeat(201), U)).toThrow(/at most 200/);
    expect(JSON.stringify(d.toJSON())).toBe(before);
    expect(setGroupProblem(d, [k, l], null)).toMatch(/frame layer/);
  });

  it("setGroup moves nodes in, between and out, refits autoFit groups, and an emptied group keeps its bounds", () => {
    const d = createCanvasDoc();
    const a = card(d, 0, 0);
    const b = card(d, 1000, 0);
    const c = card(d, 5000, 0);
    const g1 = groupNodes(d, [a, b], "One", U);
    const g2 = groupNodes(d, [c], "Two", U);
    const w1 = node(d, g1)!.width;
    expect(setGroup(d, [b], g2, U)).toEqual([b]);
    expect(node(d, b)!.parentId).toBe(g2);
    expect(node(d, g1)!.width).toBeLessThan(w1);
    expect(node(d, g2)!.width).toBeGreaterThan(4000);
    const one = node(d, g1)!;
    expect(setGroup(d, [a], null, U)).toEqual([a]);
    expect(node(d, a)!.parentId).toBeNull();
    expect(node(d, g1)).toMatchObject({ left: one.left, top: one.top, width: one.width, height: one.height });
    expect(setGroup(d, [a], null, U)).toEqual([]);
    // An old section (autoFit off) does not refit.
    const old = createSection(d, { left: 0, top: 0, width: 10, height: 10 }, U);
    setGroup(d, [a], old, U);
    expect(node(d, old)).toMatchObject({ width: 10, height: 10 });
  });

  it("a locked source or target group refuses the move", () => {
    const d = createCanvasDoc();
    const a = card(d, 0, 0);
    const b = card(d, 900, 0);
    const g1 = groupNodes(d, [a], "One", U);
    const g2 = groupNodes(d, [b], "Two", U);
    setLocked(d, [g2], true, U);
    expect(() => setGroup(d, [a], g2, U)).toThrow(/group .* is locked/);
    expect(() => setGroup(d, [b], g1, U)).toThrow(/group .* is locked/);
    expect(() => setGroup(d, [a], "missing", U)).toThrow(/not found/);
    expect(() => renameGroup(d, g2, "New", U)).toThrow(/locked/);
    expect(() => ungroup(d, g2, U)).toThrow(/locked/);
    expect(() => fitGroup(d, g2, U)).toThrow(/locked/);
  });

  it("renameGroup, ungroup, fitGroup, refitGroups", () => {
    const d = createCanvasDoc();
    const a = card(d, 0, 0);
    const b = card(d, 700, 0);
    const g = groupNodes(d, [a, b], "One", U);
    renameGroup(d, g, "  Hero sections ", U);
    expect(node(d, g)!.name).toBe("Hero sections");
    expect(() => renameGroup(d, g, "", U)).toThrow(/empty/);
    expect(() => rename(d, g, "x".repeat(201), U)).toThrow(/at most 200/);
    // A member moved by any path refits its auto-fit group in the same step (review W1); refitGroups then has nothing to do.
    moveBy(d, [a], -500, 0, U);
    expect(groupBounds(d, g)).toEqual({ left: node(d, g)!.left, top: node(d, g)!.top, width: node(d, g)!.width, height: node(d, g)!.height });
    expect(refitGroups(d, [a], U)).toEqual([]);
    expect(fitGroup(d, g, U)).toBe(false);
    expect(ungroup(d, g, U).sort()).toEqual([a, b].sort());
    expect(secs(d).has(g)).toBe(false);
    expect(node(d, a)!.parentId).toBeNull();
    const empty = createSection(d, { left: 0, top: 0, width: 300, height: 300 }, U);
    expect(groupBounds(d, empty)).toBeNull();
    expect(fitGroup(d, empty, U)).toBe(false);
    expect(node(d, empty)).toMatchObject({ width: 300, height: 300 });
  });

  it("each group op is one undo step, and redo puts it back", () => {
    const d = createCanvasDoc();
    const a = card(d, 0, 0);
    const b = card(d, 700, 0);
    const { um, cut } = undoable(d);
    const g = groupNodes(d, [a, b], "One", U);
    cut();
    renameGroup(d, g, "Two", U);
    cut();
    setGroup(d, [b], null, U);
    cut();
    ungroup(d, g, U);
    cut();
    um.undo();
    expect(node(d, g)).toMatchObject({ name: "Two" });
    expect(node(d, a)!.parentId).toBe(g);
    um.undo();
    expect(node(d, b)!.parentId).toBe(g);
    um.undo();
    expect(node(d, g)!.name).toBe("One");
    um.undo();
    expect(secs(d).has(g)).toBe(false);
    expect(node(d, a)!.parentId).toBeNull();
    um.redo();
    expect(node(d, g)).toMatchObject({ name: "One", autoFitEnabled: true });
    expect(node(d, a)!.parentId).toBe(g);
  });

  it("a move, a regroup and a refit inside one gesture are one undo step", () => {
    const d = createCanvasDoc();
    const a = card(d, 0, 0);
    const b = card(d, 3000, 0);
    const g = groupNodes(d, [b], "Target", U);
    const um = createUndoManager(d, U);
    um.stopCapturing();
    um.captureTimeout = Number.POSITIVE_INFINITY; // what beginGesture does
    moveBy(d, [a], 2800, 0, U);
    setGroup(d, [a], g, U);
    refitGroups(d, [a], U);
    um.captureTimeout = 500;
    um.stopCapturing();
    expect(um.undoStack).toHaveLength(1);
    um.undo();
    expect(node(d, a)).toMatchObject({ left: 0, parentId: null });
  });

  it("replaceItemNode keeps id, centre, group, display, note and role; fits the new aspect; refuses parts and locks", () => {
    const d = createCanvasDoc();
    const c = card(d, 100, 50);
    ops.setView(d, c, { viewCrop: { x: 0, y: 0, w: 1, h: 1 } } as never, U);
    setReference(d, c, { referenceNote: "swap me", referenceRole: "content" }, U);
    const g = groupNodes(d, [c], "One", U);
    const { um, cut } = undoable(d);
    replaceItemNode(d, c, { itemId: "syn-vid", itemKind: "video", cache: { title: "Synthetic clip", cover: null, width: 100, height: 400 } }, U);
    cut();
    const n = node(d, c)!;
    expect(n).toMatchObject({ itemId: "syn-vid", itemKind: "video", name: "Synthetic clip", left: 100, top: 50, parentId: g, referenceNote: "swap me", referenceRole: "content", display: "card" });
    expect(n.height).toBe(200);
    expect(n.width).toBe(50);
    expect(n).not.toHaveProperty("viewCrop");
    um.undo();
    expect(node(d, c)).toMatchObject({ itemId: "syn-img", viewCrop: { x: 0, y: 0, w: 1, h: 1 } });
    const k = kit(d, 4000);
    const [part] = ops.explode(d, k, U);
    const input = { itemId: "x", itemKind: "image" as const, cache: { title: "x", cover: null, width: 1, height: 1 } };
    expect(() => replaceItemNode(d, part!, input, U)).toThrow(/is a part/);
    expect(() => replaceItemNode(d, k, input, U)).toThrow(/exploded/);
    setLocked(d, [c], true, U);
    expect(() => replaceItemNode(d, c, input, U)).toThrow(/locked/);
    expect(() => replaceItemNode(d, "missing", input, U)).toThrow(/not found/);
  });
});

describe("section fixes", () => {
  it("moving a group moves a detached part in it (it was left behind)", () => {
    const d = createCanvasDoc();
    const k = kit(d);
    const [palette] = ops.explode(d, k, U);
    const loose = ops.detach(d, palette!, U, { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] });
    const g = groupNodes(d, [loose], "G", U);
    const before = node(d, loose)!.left;
    moveBy(d, [g], 100, 0, U);
    expect(node(d, loose)!.left).toBe(before + 100);
    // Moving the source item still leaves its detached copy where it is.
    const left = node(d, loose)!.left;
    moveBy(d, [k], 100, 0, U);
    expect(node(d, loose)!.left).toBe(left);
  });

  it("duplicating a group copies its members, frames with their layers, into the new group", () => {
    const d = createCanvasDoc();
    const c = card(d, 0, 0);
    setReference(d, c, { referenceNote: "keep me", referenceRole: "layout" }, U);
    const f = frame(d, 2000);
    layer(d, f);
    const note = addCard(d, { cardKind: "note", title: "Syn", x: -1000, y: 0 }, U);
    const g = groupNodes(d, [c, f, note], "G", U);
    const [g2] = duplicate(d, [g, c], U);
    const members = listGroups(d).find((x) => x.id === g2)!.memberIds.map((id) => node(d, id)!);
    expect(members.map((m) => m.type).sort()).toEqual(["canvas-card", "frame", "item"].sort());
    const cc = members.find((m) => m.type === "item")!;
    expect(cc).toMatchObject({ left: 50, top: 50, referenceNote: "keep me", referenceRole: "layout" });
    const fc = members.find((m) => m.type === "frame")!;
    expect(fc.makeId).toBeNull();
    expect([...arts(d).values()].filter((m) => m.get("parentId") === fc.id)).toHaveLength(1);
    // The member asked for too is not doubled: the old group keeps its three, the new one has three.
    expect(listGroups(d).find((x) => x.id === g)!.memberIds).toHaveLength(3);
    // A member duplicated alone stays in its group.
    const [solo] = duplicate(d, [c], U);
    expect(node(d, solo!)).toMatchObject({ parentId: g, referenceNote: "keep me" });
  });

  it("copy and paste of a group brings its frames, cards and panels; a member copied alone pastes ungrouped", () => {
    const d = createCanvasDoc();
    const c = card(d, 0, 0);
    setReference(d, c, { referenceRole: "motion" }, U);
    const f = frame(d, 2000);
    layer(d, f);
    const note = addCard(d, { cardKind: "note", title: "Syn", x: -1000, y: 0 }, U);
    const p = panel(d, f);
    const g = groupNodes(d, [c, f, note, p], "G", U);
    const clip = copyNodes(d, [g]);
    expect(clip.artboards.map((a) => a.type).sort()).toEqual(["canvas-card", "frame", "item", "layer", "live-panel"].sort());
    const out = paste(d, clip, 0, 3000, U);
    const g2 = out.find((id) => secs(d).has(id))!;
    expect(listGroups(d).find((x) => x.id === g2)!.memberIds).toHaveLength(4);
    expect(out.map((id) => node(d, id)!).find((n) => n.type === "item")).toMatchObject({ parentId: g2, referenceRole: "motion" });
    const [alone] = paste(d, copyNodes(d, [c]), 0, 6000, U);
    expect(node(d, alone!)).toMatchObject({ parentId: null, referenceRole: "motion" });
  });

  it("explode does not copy the parent's note to its parts; detach keeps the part's own note", () => {
    const d = createCanvasDoc();
    const k = kit(d);
    setReference(d, k, { referenceNote: "kit note", referenceRole: "branding" }, U);
    const parts = ops.explode(d, k, U);
    for (const id of parts) expect(node(d, id)).not.toHaveProperty("referenceNote");
    setReference(d, parts[0]!, { referenceNote: "palette note" }, U);
    const loose = ops.detach(d, parts[0]!, U, { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] });
    expect(node(d, loose)).toMatchObject({ referenceNote: "palette note" });
  });
});

describe("sync gate", () => {
  const check = (server: Y.Doc, edit: (d: Y.Doc) => void) => {
    const client = peer(server);
    edit(client);
    return updateProblem(server, delta(client, server));
  };
  const raw = (d: Y.Doc, map: "artboards" | "sections", id: string, k: string, v: unknown) => d.transact(() => d.getMap<Y.Map<unknown>>(map).get(id)!.set(k, v), U);

  it("accepts notes, roles, groups and renames; refuses long notes, unknown roles and nested groups; long names stay saveable", () => {
    const server = createCanvasDoc();
    const c = card(server);
    const f = frame(server, 2000);
    const l = layer(server, f);
    const g = groupNodes(server, [c], "G", U);
    expect(check(server, (d) => setReference(d, c, { referenceNote: "ok", referenceRole: "chart" }, U))).toBeNull();
    expect(check(server, (d) => setReference(d, l, { referenceNote: "ok", referenceRole: "interaction" }, U))).toBeNull();
    expect(check(server, (d) => groupNodes(d, [f], "New", U))).toBeNull();
    expect(check(server, (d) => renameGroup(d, g, "x".repeat(200), U))).toBeNull();
    expect(check(server, (d) => raw(d, "artboards", c, "referenceNote", "x".repeat(REFERENCE_NOTE_MAX + 1)))).toMatch(/referenceNote/);
    expect(check(server, (d) => raw(d, "artboards", l, "referenceNote", "x".repeat(REFERENCE_NOTE_MAX + 1)))).toMatch(/referenceNote/);
    expect(check(server, (d) => raw(d, "artboards", c, "referenceRole", "hero"))).toMatch(/referenceRole/);
    expect(check(server, (d) => raw(d, "artboards", c, "referenceNote", "  "))).toMatch(/referenceNote/);
    expect(check(server, (d) => raw(d, "sections", g, "name", "x".repeat(201)))).toBeNull(); // the gate keeps old long names saveable; the ops cap new names at 200
    expect(check(server, (d) => raw(d, "sections", g, "parentId", g))).toMatch(/cannot have a parent/);
  });

  it("a group saved with a long name before the cap still moves", () => {
    const server = createCanvasDoc();
    const g = createSection(server, { left: 0, top: 0 }, U);
    raw(server, "sections", g, "name", "x".repeat(300));
    expect(check(server, (d) => moveBy(d, [g], 10, 0, U))).toBeNull();
  });

  it("an old client keeps the new keys through its own edits, and old payloads still validate", () => {
    // The item node schema as release 54c3d1a7 had it: no reference keys, catchall.
    const OldItem = CanvasItemNodeSchema.omit({ referenceNote: true, referenceRole: true });
    const server = createCanvasDoc();
    const c = card(server);
    const plain = card(server, 900);
    setReference(server, c, { referenceNote: "from a new client", referenceRole: "type" }, U);
    const old = peer(server);
    // An old client parses and writes back the whole node it knows: the unknown keys ride along.
    const parsed = OldItem.parse(node(old, c));
    expect(parsed).toMatchObject({ referenceNote: "from a new client", referenceRole: "type" });
    old.transact(() => {
      const m = arts(old).get(c)!;
      m.set("left", parsed.left + 10);
    }, U);
    expect(updateProblem(server, delta(old, server))).toBeNull();
    Y.applyUpdate(server, delta(old, server));
    expect(node(server, c)).toMatchObject({ left: 10, referenceNote: "from a new client", referenceRole: "type" });
    // An old client's node without the keys, moved, duplicated and pasted, still validates.
    const old2 = peer(server);
    moveBy(old2, [plain], 5, 5, U);
    duplicate(old2, [plain], U);
    paste(old2, copyNodes(old2, [plain]), 0, 500, U);
    expect(updateProblem(server, delta(old2, server))).toBeNull();
  });
});

describe("review warnings W1-W6", () => {
  const fits = (d: Y.Doc, g: string) => {
    const s = node(d, g)!;
    expect(groupBounds(d, g)).toEqual({ left: s.left, top: s.top, width: s.width, height: s.height });
  };

  it("W1: a resize, delete, explode or move to a frame of a member refits its auto-fit group", () => {
    const d = createCanvasDoc();
    const a = card(d, 0, 0);
    const b = card(d, 700, 0);
    const k = kit(d, 1400);
    const c = card(d, 2100, 0);
    const g = groupNodes(d, [a, b, k, c], "Fit", U);
    ops.resizeNode(d, a, 600, 600, U);
    fits(d, g);
    remove(d, [b], U);
    fits(d, g);
    ops.explode(d, k, U);
    fits(d, g);
    const f = frame(d, 5000);
    apply(d, [step(planCardToLayer(d, c, f, IMAGE))]);
    fits(d, g);
  });

  it("W2: a duplicated or pasted group's panel follows the copied frame", () => {
    const d = createCanvasDoc();
    const f = frame(d);
    const p = panel(d, f);
    const g = groupNodes(d, [f, p], "Board", U);
    const [g2] = duplicate(d, [g], U);
    const copies = [...arts(d).values()].map((m) => m.toJSON()).filter((n) => n.parentId === g2);
    const f2 = copies.find((n) => n.type === "frame")!.id;
    expect(copies.find((n) => Array.isArray(n.targetIds))!.targetIds).toEqual([f2]);
    const out = paste(d, copyNodes(d, [g]), 0, 3000, U);
    const pf = out.map((id) => node(d, id)!).find((n) => n.type === "frame")!.id;
    expect(out.map((id) => node(d, id)!).find((n) => Array.isArray(n.targetIds))!.targetIds).toEqual([pf]);
    expect(updateProblem(new Y.Doc(), Y.encodeStateAsUpdate(d))).toBeNull();
  });

  it("W3: a duplicated group keeps its kit's attached parts; [group, layer] adds no layer to the source frame", () => {
    const d = createCanvasDoc();
    const k = kit(d);
    ops.explode(d, k, U);
    const f = frame(d, 3000);
    const l = layer(d, f);
    const g = groupNodes(d, [k, f], "Kit", U);
    const before = [...arts(d).values()].filter((m) => m.get("parentId") === f).length;
    const [g2] = duplicate(d, [g, l], U);
    expect([...arts(d).values()].filter((m) => m.get("parentId") === f).length).toBe(before);
    const k2 = [...arts(d).values()].map((m) => m.toJSON()).find((n) => n.parentId === g2 && n.type === "item")!.id;
    expect([...arts(d).values()].filter((m) => m.get("parentId") === k2).length).toBe(3);
    expect(updateProblem(new Y.Doc(), Y.encodeStateAsUpdate(d))).toBeNull();
  });

  it("W4: pasting a group saved with a long name cuts it to 200, and the doc stays saveable", () => {
    const d = createCanvasDoc();
    const g = groupNodes(d, [card(d)], "G", U);
    secs(d).get(g)!.set("name", "x".repeat(300));
    const out = paste(d, copyNodes(d, [g]), 0, 500, U);
    expect(node(d, out.find((id) => secs(d).has(id))!)!.name).toHaveLength(200);
    expect(updateProblem(new Y.Doc(), Y.encodeStateAsUpdate(d))).toBeNull();
  });

  it("W5: undoing a replace names the item it binds again", () => {
    const d = createCanvasDoc();
    const c = card(d);
    const { um, cut } = undoable(d);
    cut();
    replaceItemNode(d, c, { itemId: "syn-img-2", itemKind: "image", cache: { title: "Two", cover: null, width: 200, height: 100 } }, U);
    expect(undoStepItemIds(d, um, "undo")).toEqual(["syn-img"]);
  });

  it("W6: duplicate never adds a member to a locked group or a layer to a locked frame", () => {
    const d = createCanvasDoc();
    const a = card(d);
    const g = groupNodes(d, [a], "Locked", U);
    setLocked(d, [g], true, U);
    const f = frame(d, 3000);
    const l = layer(d, f);
    setLocked(d, [f], true, U);
    const before = JSON.stringify(d.toJSON());
    expect(() => duplicate(d, [a], U)).toThrow(/group .* is locked/);
    expect(() => duplicate(d, [l], U)).toThrow(/frame .* is locked/);
    expect(JSON.stringify(d.toJSON())).toBe(before);
  });
});
