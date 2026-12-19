import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addText, createCanvasDoc, createFrame, explode, groupNodes, nodeRemovalInverseProblem, parseNodeRemovalInverse, placeItem,
  previewRestoreRemovedNodes, removeNodesAutonomously, restoreRemovedNodes, setGroup, setLocked, updateProblem,
  type NodeRemovalInverse,
} from "../src/index.ts";
import { art, arts, cloneDoc, delta, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
/** The record as a store keeps it: plain JSON, read back. */
const json = (inv: NodeRemovalInverse) => JSON.parse(JSON.stringify(inv)) as NodeRemovalInverse;
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const codes = (r: { conflicts?: { code: string; id: string }[] }) => (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
const box = (d: Y.Doc, id: string) => { const s = secs(d).get(id)!.toJSON(); return { left: s.left, top: s.top, width: s.width, height: s.height }; };

/** Preview and restore both refuse with these conflicts, and neither writes to the document. */
function refusedWithoutWrites(doc: Y.Doc, inv: NodeRemovalInverse, want: string[]) {
  const before = nodesOf(doc), n = updates(doc);
  const preview = previewRestoreRemovedNodes(doc, inv), res = restoreRemovedNodes(doc, inv, S);
  expect(preview.status).toBe("refused");
  expect(res.status).toBe("refused");
  expect(codes(preview as never)).toEqual([...want].sort());
  expect(codes(res as never)).toEqual([...want].sort());
  expect(n()).toBe(0);
  expect(nodesOf(doc)).toBe(before);
}
/** Refused as not a usable record, for this reason, by the parser, the preview and the restore. */
function invalidEverywhere(doc: Y.Doc, value: unknown, why: RegExp) {
  expect(nodeRemovalInverseProblem(value)).toMatch(why);
  expect(() => parseNodeRemovalInverse(value)).toThrow(why);
  refusedWithoutWrites(doc, value as NodeRemovalInverse, ["invalid:"]);
  expect(restoreRemovedNodes(doc, value as NodeRemovalInverse, S)).toMatchObject({ conflicts: [{ code: "invalid", detail: expect.stringMatching(why) }] });
}

/** An auto-fit group of two cards, removed by the agent; the record as stored and the canvas reloaded. */
function removedPair() {
  const doc = createCanvasDoc();
  const x = placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const y = placeItem(doc, { itemId: "y", itemKind: "image", x: 400, y: 0 }, U);
  const g = groupNodes(doc, [x, y], "Pair", U);
  const gBox = box(doc, g);
  const inv = json(removeNodesAutonomously(doc, [g], A, own).inverse);
  return { doc: reload(doc), x, y, g, gBox, inv };
}

describe("Astra 699b708 #2: a record that lost a member entry is refused before any write", () => {
  it("records each removed group's member list and a digest of the whole record", () => {
    const t = removedPair();
    expect(t.inv.groups).toEqual([{ id: t.g, members: [t.x, t.y].sort() }]);
    expect(t.inv.sum).toMatch(/^[0-9a-f]{14}$/);
    expect(nodeRemovalInverseProblem(t.inv)).toBeNull();
  });

  it.each(["x", "y"] as const)("refuses a record with the unparented entry of member %s dropped, in the parser, the preview and the restore", (which) => {
    const t = removedPair();
    const dropped = t[which];
    const bad = { ...t.inv, unparented: t.inv.unparented.filter((u) => u.id !== dropped) };
    invalidEverywhere(t.doc, bad, new RegExp(`member ${dropped} of group ${t.g} has no unparented entry`));
    expect(secs(t.doc).has(t.g)).toBe(false);
    for (const id of [t.x, t.y]) expect(art(t.doc, id)!.parentId).toBeNull();
  });

  it("refuses a record that also dropped the member from the group's list, or only from the list", () => {
    const t = removedPair();
    const group = t.inv.groups[0]!;
    const both = { ...t.inv, unparented: t.inv.unparented.filter((u) => u.id !== t.y), groups: [{ ...group, members: group.members.filter((id) => id !== t.y) }] };
    invalidEverywhere(t.doc, both, /does not match its digest/);
    const listOnly = { ...t.inv, groups: [{ ...group, members: group.members.filter((id) => id !== t.y) }] };
    invalidEverywhere(t.doc, listOnly, new RegExp(`member ${t.y} is not in the member list of group ${t.g}`));
    const twice = { ...t.inv, groups: [{ ...group, members: [...group.members, t.x] }] };
    invalidEverywhere(t.doc, twice, new RegExp(`group ${t.g} names a member twice`));
    invalidEverywhere(t.doc, { ...t.inv, groups: [] }, new RegExp(`removed group ${t.g} has no member list`));
    invalidEverywhere(t.doc, { ...t.inv, groups: [group, group] }, new RegExp(`group ${t.g} is listed twice`));
    invalidEverywhere(t.doc, { ...t.inv, groups: [{ id: t.g }] }, /a group entry is not \{id, members\}/);
    invalidEverywhere(t.doc, { ...t.inv, groups: [{ ...group, id: t.x }] }, new RegExp(`group ${t.x} is not a removed group`));
  });

  it("refuses a member entry moved to another removed group, and a changed entry", () => {
    const doc = createCanvasDoc();
    const [a, b, c, d] = [0, 400, 0, 400].map((x, i) => placeItem(doc, { itemId: `i${i}`, itemKind: "image", x, y: i < 2 ? 0 : 3000 }, U)) as [string, string, string, string];
    const g = groupNodes(doc, [a, b], "One", U), h = groupNodes(doc, [c, d], "Two", U);
    const inv = json(removeNodesAutonomously(doc, [g, h], A, own).inverse);
    const r = reload(doc);
    const moved = { ...inv, unparented: inv.unparented.map((u) => (u.id === b ? { ...u, sectionId: h } : u)) };
    invalidEverywhere(r, moved, new RegExp(`member ${b} of group ${g} has no unparented entry`));
    const changed = { ...inv, unparented: inv.unparented.map((u) => (u.id === b ? { ...u, box: { ...u.box, left: u.box.left + 1 } } : u)) };
    invalidEverywhere(r, changed, /does not match its digest/);
    expect(restoreRemovedNodes(r, inv, S)).toMatchObject({ status: "restored", restored: [g, h] });
  });

  it("refuses a record that lost a removed frame's layer, a whole group with its members, or any other entry", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, U);
    const [l1, l2] = ["One", "Two"].map((text) => addText(doc, { frameId: frame, text, width: 200, height: 50 }, U)) as [string, string];
    const m = placeItem(doc, { itemId: "m", itemKind: "image", x: 3000, y: 0 }, U);
    const g = groupNodes(doc, [m], "G", U);
    const inv = json(removeNodesAutonomously(doc, [frame, g], A, own).inverse);
    expect(inv.cascaded.sort()).toEqual([l1, l2].sort());
    const r = reload(doc);
    const noLayer = { ...inv, cascaded: inv.cascaded.filter((id) => id !== l2), nodes: inv.nodes.filter((s) => s.id !== l2) };
    invalidEverywhere(r, noLayer, /does not match its digest/);
    const noGroup = { ...inv, removed: inv.removed.filter((id) => id !== g), nodes: inv.nodes.filter((s) => s.id !== g), unparented: [], groups: [] };
    invalidEverywhere(r, noGroup, /does not match its digest/);
    const renamed = { ...inv, nodes: inv.nodes.map((s) => (s.id === g ? { ...s, data: { ...s.data, name: "Other" } } : s)) };
    invalidEverywhere(r, renamed, /does not match its digest/);
  });

  it("refuses a record from before member lists and digests", () => {
    const t = removedPair();
    const { groups: _g, sum: _s, ...old } = t.inv;
    invalidEverywhere(t.doc, old, /groups is not a list/);
    const { sum: _t, ...unsealed } = t.inv;
    invalidEverywhere(t.doc, unsealed, /no digest of its entries/);
    invalidEverywhere(t.doc, { ...t.inv, sum: "0".repeat(14) }, /does not match its digest/);
  });

  it("still restores the whole record after a reload, with a receipt naming every member, and a repeat writes nothing", () => {
    const t = removedPair();
    const record = parseNodeRemovalInverse(JSON.parse(JSON.stringify(t.inv)));
    expect(previewRestoreRemovedNodes(t.doc, record)).toEqual({ status: "ready", restore: [t.g], reparent: t.inv.unparented.map((u) => u.id) });
    const res = restoreRemovedNodes(t.doc, record, S);
    expect(res).toEqual({ status: "restored", restored: [t.g], reparented: t.inv.unparented.map((u) => u.id) });
    if (res.status !== "restored") throw new Error("expected a restore");
    expect([...res.reparented].sort()).toEqual([t.x, t.y].sort());
    expect(box(t.doc, t.g)).toEqual(t.gBox);
    for (const id of [t.x, t.y]) expect(art(t.doc, id)).toMatchObject({ parentId: t.g, type: "item" });
    expect(valid(t.doc)).toBeNull();
    const n = updates(t.doc);
    expect(restoreRemovedNodes(reload(t.doc), record, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
    expect(restoreRemovedNodes(t.doc, record, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
    expect(n()).toBe(0);
  });
});

/** A group of one card at x 0, with a second card far outside it at x 5000. */
function strayBase() {
  const base = createCanvasDoc();
  const x = placeItem(base, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const y = placeItem(base, { itemId: "y", itemKind: "image", x: 5000, y: 0 }, U);
  const g = groupNodes(base, [x], "G", U);
  return { base, x, y, g, gBox: box(base, g) };
}

describe("Astra 699b708 #1: a node a peer put in the group while it was being removed", () => {
  it.each([
    ["remove first", true], ["remove first", false], ["join first", true], ["join first", false],
  ] as const)("refuses on preview and restore without writes after a reload (%s, Y locked: %s)", (order, lock) => {
    const t = strayBase();
    expect(t.gBox.width).toBe(336);
    const p50 = cloneDoc(t.base, 50), p40 = cloneDoc(t.base, 40);
    const inv = json(removeNodesAutonomously(p50, [t.g], A, own).inverse);
    expect(inv.groups).toEqual([{ id: t.g, members: [t.x] }]);
    expect(setGroup(p40, [t.y], t.g, U)).toEqual([t.y]);
    const merged = cloneDoc(t.base, 1);
    for (const p of order === "remove first" ? [p50, p40] : [p40, p50]) {
      const u = delta(p, t.base);
      expect(updateProblem(merged, u)).toBeNull();
      Y.applyUpdate(merged, u);
    }
    expect(secs(merged).has(t.g)).toBe(false);
    expect(art(merged, t.y)).toMatchObject({ parentId: t.g, left: 5000 });
    if (lock) setLocked(merged, [t.y], true, U);
    const r = reload(merged);
    refusedWithoutWrites(r, inv, [`member-joined:${t.y}`]);
    expect(restoreRemovedNodes(r, inv, S)).toMatchObject({ conflicts: [{ code: "member-joined", id: t.y, detail: expect.stringContaining(t.g) }] });
    expect(secs(r).has(t.g)).toBe(false);
    expect(art(r, t.y)).toMatchObject({ parentId: t.g, left: 5000, locked: lock });

    // Valid replay: once the stray card is taken out, the same record restores exactly, and a repeat writes nothing.
    if (lock) setLocked(r, [t.y], false, U);
    setGroup(r, [t.y], null, U);
    expect(art(r, t.y)!.parentId).toBeNull();
    const again = reload(r);
    expect(restoreRemovedNodes(again, inv, S)).toEqual({ status: "restored", restored: [t.g], reparented: [t.x] });
    expect(box(again, t.g)).toEqual(t.gBox);
    expect(art(again, t.x)!.parentId).toBe(t.g);
    expect(art(again, t.y)!.parentId).toBeNull();
    expect(valid(again)).toBeNull();
    const n = updates(again);
    expect(restoreRemovedNodes(again, inv, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
    expect(n()).toBe(0);
  });

  it("both merge orders reach the same canvas, and without the join the record restores as before", () => {
    const t = strayBase();
    const p50 = cloneDoc(t.base, 50), p40 = cloneDoc(t.base, 40);
    const inv = json(removeNodesAutonomously(p50, [t.g], A, own).inverse);
    setGroup(p40, [t.y], t.g, U);
    const ends = new Set<string>();
    for (const order of [[p50, p40], [p40, p50]]) {
      const s = cloneDoc(t.base, 1);
      for (const p of order) Y.applyUpdate(s, delta(p, t.base));
      ends.add(nodesOf(s));
    }
    expect(ends.size).toBe(1);
    const alone = reload(p50);
    expect(restoreRemovedNodes(alone, inv, S)).toEqual({ status: "restored", restored: [t.g], reparented: [t.x] });
    expect(box(alone, t.g)).toEqual(t.gBox);
  });

  it("refuses a layer or a part a peer added to a removed frame or item, which only an ungated merge can reach", () => {
    const base = createCanvasDoc();
    const frame = createFrame(base, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, U);
    addText(base, { frameId: frame, text: "One", width: 200, height: 50 }, U);
    const kit = placeItem(base, { itemId: "kit-1", itemKind: "brand-guideline", x: 6000, y: 0, parts: ["palette", "pages[0]"] }, U);
    for (const order of [0, 1]) {
      const p50 = cloneDoc(base, 50), p40 = cloneDoc(base, 40);
      const inv = json(removeNodesAutonomously(p50, [frame, kit], A, own).inverse);
      const layer = addText(p40, { frameId: frame, text: "Two", width: 200, height: 50 }, U);
      const parts = explode(p40, kit, U);
      const ups = order ? [delta(p40, base), delta(p50, base)] : [delta(p50, base), delta(p40, base)];
      const gated = cloneDoc(base, 1);
      Y.applyUpdate(gated, ups[0]!);
      expect(updateProblem(gated, ups[1]!)).not.toBeNull();
      const raw = cloneDoc(base, 1);
      for (const u of ups) Y.applyUpdate(raw, u);
      refusedWithoutWrites(reload(raw), inv, [layer, ...parts].map((id) => `member-joined:${id}`));
    }
  });
});
