import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { CanvasItemNodeSchema, REFERENCE_NOTE_MAX } from "@stash/schema";
import {
  GROUP_PAD, addCard, addLayer, addText, createCanvasDoc, createSection, createUndoManager,
  duplicate, explode, groupMemberProblem, groupNodes, listGroups, membershipUndoProblem, moveBy,
  ops, pinLivePanel, planCardToLayer, planLayerToCard, remove, rename, renameGroup,
  replaceItemNode, setGroup, setGroupProblem, setLocked, setReference, undoStepItemIds, ungroup,
  updateProblem, type LayerSourceItem,
} from "../src/index.ts";
import { fitBox, groupExtent, parentIndex } from "../src/group-bounds.ts";
import { applySteps, arts, boardFrame, cloneDoc, delta, gateOf, race, secs, sync, U, valid } from "./helpers.ts";

const A = "agent:test" as const;
const media = (path: string) => ({ root: "store" as const, path });
const IMAGE: LayerSourceItem = { id: "syn-img", kind: "image", title: "Synthetic image", cover: null, payload: { media: media("syn/a.jpg"), width: 1600, height: 1200 } } as never;
const node = (d: Y.Doc, id: string) => (arts(d).get(id) ?? secs(d).get(id))?.toJSON() as Record<string, any> | undefined;
const card = (d: Y.Doc, x = 0, y = 0, itemId = "syn-img") =>
  ops.placeItem(d, { itemId, itemKind: "image", x, y, width: 200, height: 100, cache: { title: "Synthetic", width: 200, height: 100 } }, U);
const kit = (d: Y.Doc, x = 0) =>
  ops.placeItem(d, { itemId: "syn-kit", itemKind: "design-kit", x, y: 0, width: 320, height: 240, parts: ["palette", "prompt", "assets[0]"] }, U);
const layer = (d: Y.Doc, f: string) =>
  addLayer(d, { frameId: f, itemId: IMAGE.id, itemKind: "image", media: media("syn/a.jpg"), mediaKind: "image", x: 10, y: 20, width: 300, height: 200, fit: "contain", role: "background", name: "Syn layer" }, U);
const panel = (d: Y.Doc, target: string) => pinLivePanel(d, { libraryId: "chat", version: 1, source: 'root = Palette("Syn", ["#112233"])', targetIds: [target], x: 0, y: -2000, name: "Syn panel" }, U);
const expectFitted = (d: Y.Doc, g: string) => {
  const s = node(d, g)!, b = fitBox(groupExtent(d, g, parentIndex(d))!);
  expect({ left: s.left, top: s.top, width: s.width, height: s.height }).toEqual(b);
};

describe("setReference & reference gate", () => {
  it("sets, trims, clears, round-trips card <-> layer, undoes/redoes, merges concurrent edits, and rejects bad inputs", () => {
    const d = createCanvasDoc(), c = card(d), f = boardFrame(d), l = layer(d, f);
    const t = addText(d, { frameId: f, text: "Syn", x: 0, y: 0, width: 100, height: 40 }, U);
    const s = createSection(d, { left: 0, top: 0 }, U);
    const um = createUndoManager(d, U);
    setReference(d, c, { referenceNote: "  use this layout  ", referenceRole: "layout" }, U);
    expect(node(d, c)).toMatchObject({ referenceNote: "use this layout", referenceRole: "layout" });
    um.stopCapturing();
    setReference(d, c, { referenceNote: null }, U);
    expect(node(d, c)).not.toHaveProperty("referenceNote");
    expect(node(d, c)!.referenceRole).toBe("layout");
    um.undo(); expect(node(d, c)).toMatchObject({ referenceNote: "use this layout", referenceRole: "layout" });
    um.undo(); expect(node(d, c)).not.toHaveProperty("referenceNote");
    um.redo(); expect(node(d, c)).toMatchObject({ referenceNote: "use this layout", referenceRole: "layout" });
    setReference(d, c, { referenceNote: "   ", referenceRole: null }, U);
    expect(node(d, c)).not.toHaveProperty("referenceRole");
    setReference(d, l, { referenceNote: "good for chat", referenceRole: "component" }, U);
    applySteps(d, [planLayerToCard(d, l, IMAGE, { title: "Syn", cover: null, width: 400, height: 300 })]);
    expect(node(d, l)).toMatchObject({ type: "item", referenceNote: "good for chat", referenceRole: "component" });
    applySteps(d, [planCardToLayer(d, l, f, IMAGE)]);
    expect(node(d, l)).toMatchObject({ type: "layer", referenceNote: "good for chat", referenceRole: "component" });
    for (const [id, patch, re] of [
      [c, {}, /empty/], [c, { referenceNote: undefined }, /empty/], [c, { nope: 1 } as never, /unknown key/],
      [c, { referenceNote: "x".repeat(REFERENCE_NOTE_MAX + 1) }, /at most 2000/], [c, { referenceRole: "hero" as never }, /unknown role/],
      [c, { referenceNote: 3 as never }, /string or null/], ["missing", { referenceRole: "type" }, /not found/],
      [f, { referenceRole: "type" }, /not an item or a media layer/], [t, { referenceRole: "type" }, /not an item or a media layer/],
      [s, { referenceRole: "type" }, /is a group/],
    ] as const) expect(() => setReference(d, id, patch as never, U)).toThrow(re);
    setLocked(d, [c], true, U); expect(() => setReference(d, c, { referenceRole: "type" }, U)).toThrow(/locked/);
    expect(setReference(d, card(d), { referenceNote: "x".repeat(REFERENCE_NOTE_MAX) }, U)).toBe(true);
    // Concurrent note + role edit merge; reference gate checks new item ids without breaking historical ones.
    const a = createCanvasDoc(), ac = card(a, 0, 0, "historical"), b = cloneDoc(a);
    setReference(a, ac, { referenceNote: "from A" }, U);
    setReference(b, ac, { referenceRole: "motion" }, U);
    sync(a, b);
    for (const x of [a, b]) expect(node(x, ac)).toMatchObject({ referenceNote: "from A", referenceRole: "motion" });
    const opts = { resolveItem: (id: string) => (id === "known" ? { id, kind: "image" as const } : null) };
    expect(gateOf(a, (p) => ops.moveNodes(p, [ac], 5, 6, U), opts)).toBeNull();
    expect(gateOf(a, (p) => ops.placeItem(p, { itemId: "known", itemKind: "image", x: 50, y: 50 }, U), opts)).toBeNull();
    expect(gateOf(a, (p) => ops.placeItem(p, { itemId: "foreign", itemKind: "image", x: 60, y: 60 }, U), opts)).toMatch(/item.*not found/);
  });
});

describe("groups, replaceItemNode, section fixes & warnings W1-W6", () => {
  it("groups mixed members with autoFit, refits on edits, handles locks, rename, ungroup & undo gestures", () => {
    const d = createCanvasDoc();
    const c = card(d, 0, 0), f = boardFrame(d, 2000), l = layer(d, f);
    const note = addCard(d, { cardKind: "note", title: "Syn", x: -1000, y: 0 }, U);
    const p = panel(d, f), k = kit(d, 5000);
    const [pal] = ops.explode(d, k, U);
    const loose = ops.detach(d, pal!, U, { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] });
    const g = groupNodes(d, [c, f, note, p, loose], "  Moodboard ", U);
    expect(node(d, g)).toMatchObject({ type: "section", name: "Moodboard", autoFitEnabled: true, parentId: null });
    expect(node(d, g)).not.toHaveProperty("createdBy");
    expectFitted(d, g);
    expect(node(d, g)!.left - node(d, g)!.width / 2).toBeLessThanOrEqual(node(d, c)!.left - node(d, c)!.width / 2 - GROUP_PAD);
    expect(listGroups(d)[0]!.memberIds).toHaveLength(5);
    const ag = groupNodes(d, [card(d, 9000)], undefined, A);
    expect(node(d, ag)).toMatchObject({ name: "Group", createdBy: A });
    // Refuses invalid members, locks, nesting, bad names.
    const locked = card(d, -3000); setLocked(d, [locked], true, U);
    const [attached] = ops.explode(d, kit(d, 12000), U);
    for (const [ids, name, re] of [
      [[attached!], "G", /attached part/], [[l], "G", /frame layer/], [[g], "G", /do not nest/],
      [[locked], "G", /locked/], [["missing"], "G", /not found/], [[], "G", /no nodes/],
      [[k], "   ", /empty/], [[k], "x".repeat(201), /at most 200/],
    ] as const) expect(() => groupNodes(d, [...ids], name, U)).toThrow(re);
    expect(setGroupProblem(d, [k, l], null)).toMatch(/frame layer/);
    // Move between groups, empty keeps bounds, non-autoFit stays, locked group refuses.
    const a1 = card(d, 0, 5000), b1 = card(d, 1000, 5000), c1 = card(d, 5000, 5000);
    const g1 = groupNodes(d, [a1, b1], "One", U), g2 = groupNodes(d, [c1], "Two", U);
    const w1 = node(d, g1)!.width;
    expect(setGroup(d, [b1], g2, U)).toEqual([b1]);
    expect(node(d, g1)!.width).toBeLessThan(w1);
    const prevG1 = node(d, g1)!;
    expect(setGroup(d, [a1], null, U)).toEqual([a1]);
    expect(node(d, g1)).toMatchObject({ width: prevG1.width, height: prevG1.height });
    expect(setGroup(d, [a1], null, U)).toEqual([]);
    const manual = createSection(d, { left: 0, top: 0, width: 10, height: 10 }, U);
    setGroup(d, [a1], manual, U); expect(node(d, manual)).toMatchObject({ width: 10, height: 10 });
    setLocked(d, [g2], true, U);
    expect(() => setGroup(d, [a1], g2, U)).toThrow(/group .* is locked/);
    expect(() => setGroup(d, [b1], g1, U)).toThrow(/group .* is locked/);
    expect(() => setGroup(d, [a1], "missing", U)).toThrow(/not found/);
    expect(() => renameGroup(d, g2, "New", U)).toThrow(/locked/);
    expect(() => ungroup(d, g2, U)).toThrow(/locked/);
    setLocked(d, [g2], false, U);
    renameGroup(d, g2, "  Hero ", U); expect(node(d, g2)!.name).toBe("Hero");
    expect(() => renameGroup(d, g2, "", U)).toThrow(/empty/);
    expect(() => rename(d, g2, "x".repeat(201), U)).toThrow(/at most 200/);
    // Move, resize, delete, explode, card->layer all refit autoFit group; undo/redo & gesture undo work.
    const d2 = createCanvasDoc();
    const x = card(d2, 0, 0), y = card(d2, 700, 0), k2 = kit(d2, 1400), z = card(d2, 2100, 0);
    const um = createUndoManager(d2, U); um.stopCapturing();
    const gx = groupNodes(d2, [x, y, k2, z], "Fit", U); um.stopCapturing();
    moveBy(d2, [x], -500, 0, U); expectFitted(d2, gx);
    ops.resizeNode(d2, x, 600, 600, U); expectFitted(d2, gx);
    remove(d2, [y], U); expectFitted(d2, gx);
    ops.explode(d2, k2, U); expectFitted(d2, gx);
    applySteps(d2, [planCardToLayer(d2, z, boardFrame(d2, 5000), IMAGE)]); expectFitted(d2, gx);
    um.stopCapturing();
    expect(ungroup(d2, gx, U)).toContain(x);
    expect(secs(d2).has(gx)).toBe(false);
    um.undo(); expect(secs(d2).has(gx)).toBe(true); expect(node(d2, x)!.parentId).toBe(gx);
  });
  it("replaceItemNode swaps item in place with undoItemIds; duplicate copies group members/parts/panels & checks locks", () => {
    const d = createCanvasDoc(), c = card(d, 100, 50);
    ops.setView(d, c, { viewCrop: { x: 0, y: 0, w: 1, h: 1 } } as never, U);
    setReference(d, c, { referenceNote: "swap me", referenceRole: "content" }, U);
    const g = groupNodes(d, [c], "One", U), um = createUndoManager(d, U); um.stopCapturing();
    replaceItemNode(d, c, { itemId: "syn-vid", itemKind: "video", cache: { title: "Clip", cover: null, width: 100, height: 400 } }, U);
    expect(node(d, c)).toMatchObject({ itemId: "syn-vid", itemKind: "video", width: 50, height: 200, parentId: g, referenceNote: "swap me", referenceRole: "content" });
    expect(node(d, c)).not.toHaveProperty("viewCrop");
    expect(undoStepItemIds(d, um, "undo")).toEqual(["syn-img"]);
    um.undo(); expect(node(d, c)).toMatchObject({ itemId: "syn-img", viewCrop: { x: 0, y: 0, w: 1, h: 1 } });
    const k = kit(d, 4000), [part] = ops.explode(d, k, U);
    const rep = { itemId: "x", itemKind: "image" as const, cache: { title: "x", cover: null, width: 1, height: 1 } };
    expect(() => replaceItemNode(d, part!, rep, U)).toThrow(/is a part/);
    expect(() => replaceItemNode(d, k, rep, U)).toThrow(/exploded/);
    setLocked(d, [c], true, U); expect(() => replaceItemNode(d, c, rep, U)).toThrow(/locked/);
    expect(() => replaceItemNode(d, "missing", rep, U)).toThrow(/not found/);
    // Group move moves detached part inside it; explode doesn't copy note; detach keeps part note.
    const d2 = createCanvasDoc(), k2 = kit(d2);
    setReference(d2, k2, { referenceNote: "kit note", referenceRole: "branding" }, U);
    const parts = ops.explode(d2, k2, U);
    for (const id of parts) expect(node(d2, id)).not.toHaveProperty("referenceNote");
    setReference(d2, parts[0]!, { referenceNote: "palette note" }, U);
    const loose = ops.detach(d2, parts[0]!, U, { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] });
    expect(node(d2, loose)).toMatchObject({ referenceNote: "palette note" });
    const gl = groupNodes(d2, [loose], "G", U), x0 = node(d2, loose)!.left;
    moveBy(d2, [gl], 100, 0, U); expect(node(d2, loose)!.left).toBe(x0 + 100);
    moveBy(d2, [k2], 100, 0, U); expect(node(d2, loose)!.left).toBe(x0 + 100);
    // Duplicate group copies members, frame layers, attached parts, remaps panel targets, doesn't double [g, l], respects locks.
    const d3 = createCanvasDoc(), c3 = card(d3), f3 = boardFrame(d3, 2000), l3 = layer(d3, f3), p3 = panel(d3, f3), k3 = kit(d3, 5000);
    ops.explode(d3, k3, U);
    setReference(d3, c3, { referenceNote: "keep", referenceRole: "layout" }, U);
    const g3 = groupNodes(d3, [c3, f3, p3, k3], "Board", U);
    const [g3c] = duplicate(d3, [g3, c3, l3], U);
    const copies = [...arts(d3).values()].map((m) => m.toJSON()).filter((n) => n.parentId === g3c);
    const fc = copies.find((n) => n.type === "frame")!;
    expect(copies.find((n) => Array.isArray(n.targetIds))!.targetIds).toEqual([fc.id]);
    expect([...arts(d3).values()].filter((m) => m.get("parentId") === f3)).toHaveLength(1);
    const kc = copies.find((n) => n.itemId === "syn-kit")!;
    expect([...arts(d3).values()].filter((m) => m.get("parentId") === kc.id)).toHaveLength(3);
    expect(valid(d3)).toBeNull();
    const [solo] = duplicate(d3, [c3], U); expect(node(d3, solo!)).toMatchObject({ parentId: g3, referenceNote: "keep" });
    setLocked(d3, [g3, f3], true, U);
    expect(() => duplicate(d3, [c3], U)).toThrow(/group .* is locked/);
    expect(() => duplicate(d3, [l3], U)).toThrow(/frame .* is locked/);
  });
  it("sync gate validates reference keys, rejects nested groups, preserves long names & old catchall clients", () => {
    const server = createCanvasDoc(), c = card(server), f = boardFrame(server, 2000), l = layer(server, f), g = groupNodes(server, [c], "G", U);
    const raw = (d: Y.Doc, map: "artboards" | "sections", id: string, k: string, v: unknown) => d.transact(() => d.getMap<Y.Map<unknown>>(map).get(id)!.set(k, v), U);
    expect(gateOf(server, (d) => setReference(d, c, { referenceNote: "ok", referenceRole: "chart" }, U))).toBeNull();
    expect(gateOf(server, (d) => setReference(d, l, { referenceNote: "ok", referenceRole: "interaction" }, U))).toBeNull();
    expect(gateOf(server, (d) => groupNodes(d, [f], "New", U))).toBeNull();
    expect(gateOf(server, (d) => renameGroup(d, g, "x".repeat(200), U))).toBeNull();
    expect(gateOf(server, (d) => raw(d, "artboards", c, "referenceNote", "x".repeat(REFERENCE_NOTE_MAX + 1)))).toMatch(/referenceNote/);
    expect(gateOf(server, (d) => raw(d, "artboards", l, "referenceNote", "x".repeat(REFERENCE_NOTE_MAX + 1)))).toMatch(/referenceNote/);
    expect(gateOf(server, (d) => raw(d, "artboards", c, "referenceRole", "hero"))).toMatch(/referenceRole/);
    expect(gateOf(server, (d) => raw(d, "artboards", c, "referenceNote", "  "))).toMatch(/referenceNote/);
    expect(gateOf(server, (d) => raw(d, "sections", g, "name", "x".repeat(201)))).toBeNull();
    expect(gateOf(server, (d) => raw(d, "sections", g, "parentId", g))).toMatch(/cannot have a parent/);
    raw(server, "sections", g, "name", "x".repeat(300));
    expect(gateOf(server, (d) => moveBy(d, [g], 10, 0, U))).toBeNull();
    setReference(server, c, { referenceNote: "from new", referenceRole: "type" }, U);
    const OldItem = CanvasItemNodeSchema.omit({ referenceNote: true, referenceRole: true });
    const old = cloneDoc(server), parsed = OldItem.parse(node(old, c));
    expect(parsed).toMatchObject({ referenceNote: "from new", referenceRole: "type" });
    old.transact(() => arts(old).get(c)!.set("left", parsed.left + 10), U);
    expect(updateProblem(server, delta(old, server))).toBeNull();
  });
});

describe("concurrent peer races (BLOCK 1-4)", () => {
  it("BLOCK 1 & 2: group vs frame move and ungroup vs setGroup converge validly", () => {
    const b1 = createCanvasDoc(), c = card(b1), f = boardFrame(b1, 2000), g = groupNodes(b1, [card(b1, 600)], "G", U);
    race(b1, (d) => applySteps(d, [planCardToLayer(d, c, f, IMAGE)]), (d) => setGroup(d, [c], g, U), (m, gate) => {
      expect(gate).toBeNull(); expect(valid(m)).toBeNull();
      expect([`layer:${f}`, `item:${g}`]).toContain(`${node(m, c)!.type}:${node(m, c)!.parentId}`);
    });
    const b2 = createCanvasDoc(), c1 = card(b2), c2 = card(b2, 600), g2 = groupNodes(b2, [c1], "G", U);
    race(b2, (d) => ungroup(d, g2, U), (d) => setGroup(d, [c2], g2, U), (m, gate) => {
      expect(gate).toBeNull(); expect(valid(m)).toBeNull(); expect(listGroups(m)).toEqual([]);
      expect(groupMemberProblem(m, c2)).toBeNull();
      expect(() => groupNodes(m, [c1, c2], "Again", U)).not.toThrow();
    });
    const b3 = createCanvasDoc(), x = card(b3), y = card(b3, 600), gx = groupNodes(b3, [x], "G", U), gy = groupNodes(b3, [y], "H", U);
    race(b3, (d) => ungroup(d, gx, U), (d) => setGroup(d, [x], gy, U), (m, gate) => {
      expect(gate).toBeNull(); expect(valid(m)).toBeNull();
      expect([gy, null]).toContain(node(m, x)!.parentId ?? null);
    });
  });
  it("BLOCK 3 & 4: concurrent replace binds atomically, replace vs explode refuses mismatch, undo guards peer notes", () => {
    const b1 = createCanvasDoc(), c = card(b1);
    const kinds: Record<string, string> = { "syn-vid": "video", "syn-img-2": "image" };
    race(b1,
      (d) => replaceItemNode(d, c, { itemId: "syn-vid", itemKind: "video", cache: { title: "Clip", cover: null, width: 100, height: 400 } }, U),
      (d) => replaceItemNode(d, c, { itemId: "syn-img-2", itemKind: "image", cache: { title: "Still", cover: null, width: 400, height: 100 } }, U),
      (m, gate) => { expect(gate).toBeNull(); expect(node(m, c)!.itemKind).toBe(kinds[node(m, c)!.itemId]); },
    );
    const b2 = createCanvasDoc(), k = kit(b2);
    race(b2,
      (d) => explode(d, k, U),
      (d) => replaceItemNode(d, k, { itemId: "syn-img-2", itemKind: "image", cache: { title: "Still", cover: null, width: 400, height: 100 } }, U),
      (m, gate) => {
        expect(gate).toMatch(/attached part/);
        for (const [, e] of arts(m)) if (e.get("parentId") === k && e.get("part") != null) expect(e.get("itemId")).toBe(node(m, k)!.itemId);
      },
    );
    const a = createCanvasDoc(); a.clientID = 10;
    const ua = createUndoManager(a, U), c1 = card(a), pb = cloneDoc(a, 20);
    setReference(pb, c1, { referenceNote: "syn note", referenceRole: "motion" }, U);
    Y.applyUpdate(a, delta(pb, a));
    expect(membershipUndoProblem(a, ua, "undo")).toMatch(/someone else changed this note/);
    const base = createCanvasDoc(), c2 = card(base), p1 = cloneDoc(base, 10), p2 = cloneDoc(base, 20), u1 = createUndoManager(p1, U);
    remove(p1, [c2], U); setReference(p2, c2, { referenceNote: "syn note" }, U);
    Y.applyUpdate(p1, delta(p2, p1));
    expect(membershipUndoProblem(p1, u1, "undo")).toMatch(/someone else changed this note/);
    const own = createCanvasDoc(), uOwn = createUndoManager(own, U), c3 = card(own); uOwn.stopCapturing();
    setReference(own, c3, { referenceNote: "mine" }, U); uOwn.stopCapturing();
    expect(membershipUndoProblem(own, uOwn, "undo")).toBeNull();
    uOwn.undo();
    expect(membershipUndoProblem(own, uOwn, "undo")).toBeNull();
  });
});
