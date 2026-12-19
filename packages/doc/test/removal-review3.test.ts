import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addText, agentEnsureSectionOnce, agentPlaceItem, agentPlaceItemOnce, createCanvasDoc, createFrame, createSection, docInternals, explode,
  getNodeSnapshots, groupNodes, lockedPartOf, moveBy, nodeRemovalInverseProblem, parseNodeRemovalInverse, placeItem,
  previewRestoreRemovedNodes, refitStaleGroups, remove, staleGroupsAfterUpdate, removeNodesAutonomously, removeOwnNodes, restoreNodeSnapshots, restoreRemovedNodes,
  setBounds, setGroup, setLocked, strandedByRemoval, updateProblem,
  type NodeRemovalInverse, type OpOrigin,
} from "../src/index.ts";
import { art, arts, cloneDoc, delta, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const B = "agent:other" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
const json = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const codes = (r: { conflicts?: { code: string; id: string }[] }) => (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
const width = (d: Y.Doc, id: string) => secs(d).get(id)!.get("width");
const ALREADY = { status: "already-restored", restored: [], reparented: [] };

/** Preview and restore both refuse with these conflicts, and neither writes to the document. */
function refusedWithoutWrites(doc: Y.Doc, inv: NodeRemovalInverse, want: string[]) {
  const before = nodesOf(doc), n = updates(doc);
  const preview = previewRestoreRemovedNodes(doc, inv), res = restoreRemovedNodes(doc, inv, S);
  expect([preview.status, res.status]).toEqual(["refused", "refused"]);
  expect(codes(preview as never)).toEqual([...want].sort());
  expect(codes(res as never)).toEqual([...want].sort());
  expect(n()).toBe(0);
  expect(nodesOf(doc)).toBe(before);
  return res;
}
/** Restores, then a repeat on the reloaded canvas writes nothing. */
function restoresThenRepeats(doc: Y.Doc, inv: NodeRemovalInverse) {
  expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
  expect(valid(doc)).toBeNull();
  const again = reload(doc), n = updates(again);
  expect(previewRestoreRemovedNodes(again, inv)).toEqual({ status: "already-restored" });
  expect(restoreRemovedNodes(again, inv, S)).toEqual(ALREADY);
  expect(n()).toBe(0);
}

describe("Astra 796a371 #1: a removal takes a part's own attached parts, whichever listed id comes first", () => {
  /** An agent's kit, its palette part, and a prompt part of the same library item attached to the palette. */
  function nestedParts() {
    const doc = createCanvasDoc();
    const kit = agentPlaceItem(doc, { itemId: "kit-1", itemKind: "design-kit", parts: ["palette"], x: 0, y: 0 }, A);
    const [palette] = explode(doc, kit, A) as [string];
    const prompt = placeItem(doc, { itemId: "kit-1", itemKind: "design-kit", part: "prompt", parentId: palette, x: 1600, y: 1600 }, A);
    expect(art(doc, prompt)).toMatchObject({ parentId: palette, part: "prompt" });
    expect(art(doc, palette)).toMatchObject({ parentId: kit, part: "palette", createdBy: A });
    expect(valid(doc)).toBeNull();
    return { doc, kit, palette, prompt };
  }
  const gone = (t: ReturnType<typeof nestedParts>) => [t.kit, t.palette, t.prompt].map((id) => art(t.doc, id) ?? null);

  it.each(["kit first", "palette first"] as const)("removeNodesAutonomously takes the prompt part with [kit, palette] (%s) and restores all three exactly", (order) => {
    const t = nestedParts();
    const ids = order === "kit first" ? [t.kit, t.palette] : [t.palette, t.kit];
    const was = nodesOf(t.doc), before = cloneDoc(t.doc, 9);
    expect(strandedByRemoval(t.doc, ids)).toEqual([]);
    const out = removeNodesAutonomously(t.doc, ids, A, own);
    expect(out).toMatchObject({ removed: ids, refused: [], cascaded: [t.prompt] });
    expect(gone(t)).toEqual([null, null, null]);
    expect(updateProblem(before, delta(t.doc, before))).toBeNull();
    expect(valid(t.doc)).toBeNull();
    const r = reload(t.doc);
    restoresThenRepeats(r, json(out.inverse));
    expect(nodesOf(r)).toBe(was);
  });

  it.each(["kit first", "palette first"] as const)("removeOwnNodes takes the prompt part with [kit, palette] (%s), and so does the plain remove", (order) => {
    const t = nestedParts();
    const ids = order === "kit first" ? [t.kit, t.palette] : [t.palette, t.kit];
    const before = cloneDoc(t.doc, 9), plain = cloneDoc(t.doc, 8);
    expect(removeOwnNodes(t.doc, ids, A)).toEqual({ removed: ids, refused: [], cascaded: [t.prompt] });
    expect(gone(t)).toEqual([null, null, null]);
    expect(updateProblem(before, delta(t.doc, before))).toBeNull();
    remove(plain, ids, U);
    expect([t.kit, t.palette, t.prompt].map((id) => art(plain, id) ?? null)).toEqual([null, null, null]);
    expect(updateProblem(before, delta(plain, before))).toBeNull();
  });

  it("takes every part attached below the kit when only the kit is listed, and restores them exactly", () => {
    const t = nestedParts();
    const was = nodesOf(t.doc), before = cloneDoc(t.doc, 9);
    expect(strandedByRemoval(t.doc, [t.kit])).toEqual([]);
    const out = removeNodesAutonomously(t.doc, [t.kit], A, own);
    expect(out.removed).toEqual([t.kit]);
    expect([...out.cascaded].sort()).toEqual([t.palette, t.prompt].sort());
    expect(gone(t)).toEqual([null, null, null]);
    expect(updateProblem(before, delta(t.doc, before))).toBeNull();
    const r = reload(t.doc);
    restoresThenRepeats(r, json(out.inverse));
    expect(nodesOf(r)).toBe(was);
  });

  it("refuses the kit, and the plain remove keeps it, while a part attached below its part is locked", () => {
    const t = nestedParts();
    setLocked(t.doc, [t.prompt], true, U);
    expect(lockedPartOf(t.doc, t.kit)?.id).toBe(t.prompt);
    const was = nodesOf(t.doc), n = updates(t.doc);
    expect(removeNodesAutonomously(t.doc, [t.kit], A, own)).toMatchObject({ removed: [], refused: [t.kit] });
    expect(removeOwnNodes(t.doc, [t.kit, t.palette], A)).toEqual({ removed: [], refused: [t.kit, t.palette], cascaded: [] });
    remove(t.doc, [t.kit], U);
    expect(nodesOf(t.doc)).toBe(was);
    expect(n()).toBe(1); // remove() touches the document's meta in its transaction, and deletes no node
    expect(valid(t.doc)).toBeNull();
  });

  it("takes a locked part attached below the kit when the owner forces it, and puts it back locked", () => {
    const t = nestedParts();
    setLocked(t.doc, [t.prompt], true, U);
    const was = nodesOf(t.doc);
    const out = removeNodesAutonomously(t.doc, [t.kit], A, { ...own, forceUnlocked: true });
    expect(out.removed).toEqual([t.kit]);
    expect(gone(t)).toEqual([null, null, null]);
    expect(out.inverse.nodes.find((s) => s.id === t.prompt)!.data.locked).toBe(true);
    const r = reload(t.doc);
    restoresThenRepeats(r, json(out.inverse));
    expect(nodesOf(r)).toBe(was);
  });
});

describe("Astra 796a371 #2: an id that is both a node and a group is refused before any write", () => {
  /** Client 10 places an agent item at slot id "slot" while client 20 makes a group there and (unless kept) lets its member go. */
  function bothAtOnce(order: "item first" | "group first", keep = false) {
    const base = createCanvasDoc();
    const m = agentPlaceItem(base, { itemId: "m", itemKind: "image", x: 3000, y: 0 }, A);
    const a = cloneDoc(base, 10), b = cloneDoc(base, 20);
    expect(agentPlaceItemOnce(a, "slot", { itemId: "s", itemKind: "image" }, A)).toEqual({ id: "slot", written: true });
    expect(agentEnsureSectionOnce(b, "slot", { name: "S", nodeIds: [m] }, B).status).toBe("created");
    if (!keep) setGroup(b, [m], null, U);
    const merged = cloneDoc(base, 1);
    for (const p of order === "item first" ? [a, b] : [b, a]) {
      const u = delta(p, base);
      expect(updateProblem(merged, u)).toBeNull();
      Y.applyUpdate(merged, u);
    }
    expect([arts(merged).has("slot"), secs(merged).has("slot")]).toEqual([true, true]);
    return { doc: merged, m };
  }

  it.each(["item first", "group first"] as const)("refuses through both agent removals and every option (%s)", (order) => {
    const t = bothAtOnce(order);
    const was = nodesOf(t.doc), n = updates(t.doc);
    for (const [origin, opts] of [[A, {}], [A, own], [B, {}], [B, own], [A, { ...own, forceUnlocked: true }]] as [OpOrigin, object][]) {
      const out = removeNodesAutonomously(t.doc, ["slot"], origin, opts);
      expect(out).toMatchObject({ removed: [], refused: ["slot"], cascaded: [], snapshots: [] });
      expect(out.inverse).toMatchObject({ removed: [], cascaded: [], nodes: [], unparented: [], containers: [], groups: [] });
      expect(removeOwnNodes(t.doc, ["slot"], origin)).toEqual({ removed: [], refused: ["slot"], cascaded: [] });
    }
    expect(n()).toBe(0);
    expect(nodesOf(t.doc)).toBe(was);
  });

  it("still removes the other ids in the same call, and refuses a node whose attached part is also a group's id", () => {
    const t = bothAtOnce("item first");
    const loose = agentPlaceItem(t.doc, { itemId: "l", itemKind: "image", x: 9000, y: 0 }, A);
    const out = removeNodesAutonomously(t.doc, ["slot", loose], A, own);
    expect(out).toMatchObject({ removed: [loose], refused: ["slot"] });
    expect([arts(t.doc).has("slot"), secs(t.doc).has("slot"), arts(t.doc).has(loose)]).toEqual([true, true, false]);

    const doc = createCanvasDoc();
    const kit = agentPlaceItem(doc, { itemId: "kit-1", itemKind: "design-kit", parts: ["palette"], x: 0, y: 0 }, A);
    const [palette] = explode(doc, kit, A) as [string];
    docInternals.tx(doc, U, () => docInternals.put(doc, "sections", { ...docInternals.basePlaced(doc, { id: palette, name: "P", left: 0, top: 0, width: 1, height: 1 }), type: "section" }));
    expect([arts(doc).has(palette), secs(doc).has(palette)]).toEqual([true, true]);
    const was = nodesOf(doc), n = updates(doc);
    expect(removeNodesAutonomously(doc, [kit], A, own)).toMatchObject({ removed: [], refused: [kit] });
    expect(removeOwnNodes(doc, [kit], A)).toEqual({ removed: [], refused: [kit], cascaded: [] });
    expect(n()).toBe(0);
    expect(nodesOf(doc)).toBe(was);
  });

  it.each(["item first", "group first"] as const)("refuses a member of a group whose id is also a node (%s)", (order) => {
    const t = bothAtOnce(order, true);
    expect(art(t.doc, t.m)!.parentId).toBe("slot");
    const was = nodesOf(t.doc), n = updates(t.doc);
    expect(removeNodesAutonomously(t.doc, [t.m], A, own)).toMatchObject({ removed: [], refused: [t.m], snapshots: [] });
    expect(removeOwnNodes(t.doc, [t.m], A)).toEqual({ removed: [], refused: [t.m], cascaded: [] });
    expect(n()).toBe(0);
    expect(nodesOf(t.doc)).toBe(was);
  });

  it("refuses a restore, or a replay, once another node lives at a recorded parent's id as well", () => {
    const doc = createCanvasDoc();
    const x = placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const y = placeItem(doc, { itemId: "y", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(doc, [x, y], "G", U);
    const inv = json(removeNodesAutonomously(doc, [x], A, own).inverse);
    expect(inv.containers.map((c) => c.id)).toEqual([g]);
    const squat = (d: Y.Doc) => docInternals.tx(d, U, () => docInternals.placeItemAs(d, g, { itemId: "i", itemKind: "image", x: 9000, y: 0 }, U));
    const first = reload(doc);
    squat(first);
    refusedWithoutWrites(first, inv, [`parent-replaced:${x}`]);
    const again = reload(doc);
    restoresThenRepeats(again, inv);
    squat(again);
    refusedWithoutWrites(reload(again), inv, [`parent-replaced:${x}`]);
  });
});

/** A surviving auto-fit group G of X at x 0 and Z at x 1000 (1336 wide), and Y outside it at x 5000. */
function survivor() {
  const base = createCanvasDoc();
  const x = placeItem(base, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const z = placeItem(base, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
  const y = placeItem(base, { itemId: "y", itemKind: "image", x: 5000, y: 0 }, U);
  const g = groupNodes(base, [x, z], "G", U);
  expect(width(base, g)).toBe(1336);
  return { base, x, y, z, g };
}

type PeerEdit = "move X to -4000" | "put Y at 5000 in the group";
/**
 * Client 50 removes Z and the removal reaches client 40. Client 50 then restores Z while client 40 makes `edit`,
 * and both updates pass the sync gate in `order`. Each peer fits the group to the members it saw, and Yjs keeps
 * each box key from one of them: the merged group is 1336 wide (the restore's keys) while its members span 5336.
 */
function restoreRacesEdit(edit: PeerEdit, order: "restore first" | "edit first") {
  const t = survivor();
  const removed = cloneDoc(t.base, 50);
  const inv = json(removeNodesAutonomously(removed, [t.z], A, own).inverse);
  expect(inv.containers).toEqual([expect.objectContaining({ id: t.g, reachBefore: { x0: -128, y0: -160, x1: 1128, y1: 160 } })]);
  const p50 = cloneDoc(removed, 50), p40 = cloneDoc(removed, 40);
  expect(restoreRemovedNodes(p50, inv, S).status).toBe("restored");
  expect(width(p50, t.g)).toBe(1336);
  if (edit === "move X to -4000") moveBy(p40, [t.x], -4000, 0, U);
  else setGroup(p40, [t.y], t.g, U);
  const merged = cloneDoc(removed, 1);
  for (const p of order === "restore first" ? [p50, p40] : [p40, p50]) {
    const u = delta(p, removed);
    expect(updateProblem(merged, u)).toBeNull();
    Y.applyUpdate(merged, u);
  }
  expect(width(merged, t.g)).toBe(1336);
  return { ...t, inv, merged, zData: canon(art(p50, t.z)) };
}
/** Every peer change and the restored node are kept: X where client 40 put it, Y in the group or not, Z exactly as restored. */
function peerChangesKept(t: ReturnType<typeof restoreRacesEdit>, d: Y.Doc, edit: PeerEdit) {
  expect(art(d, t.x)).toMatchObject({ left: edit === "move X to -4000" ? -4000 : 0, parentId: t.g });
  expect(art(d, t.y)!.parentId).toBe(edit === "put Y at 5000 in the group" ? t.g : null);
  expect(canon(art(d, t.z))).toBe(t.zData);
}
const EDITS = [
  ["move X to -4000", "restore first"], ["move X to -4000", "edit first"],
  ["put Y at 5000 in the group", "restore first"], ["put Y at 5000 in the group", "edit first"],
] as const;

describe("Astra 796a371 #3: a replay is not already-restored when a peer changed the group's members during the first restore", () => {
  it.each(EDITS)("refuses the replay with group-changed (%s, %s)", (edit, order) => {
    const t = restoreRacesEdit(edit, order);
    const r = reload(t.merged);
    const res = refusedWithoutWrites(r, t.inv, [`group-changed:${t.g}`]);
    expect(res).toMatchObject({ conflicts: [{ detail: expect.stringMatching(/take other space than this restore left them in/) }] });
  });

  it.each(EDITS)("refitStaleGroups fits the merged group to all its members and keeps every peer change (%s, %s)", (edit, order) => {
    const t = restoreRacesEdit(edit, order);
    const r = reload(t.merged);
    expect(refitStaleGroups(r, S)).toEqual([t.g]);
    expect(width(r, t.g)).toBe(5336);
    peerChangesKept(t, r, edit);
    expect(valid(r)).toBeNull();
    const n = updates(r);
    expect(refitStaleGroups(r, S)).toEqual([]);
    expect(n()).toBe(0);
    // The canvas has moved on from what this record's restore made, so the replay still refuses and writes nothing.
    refusedWithoutWrites(r, t.inv, [`group-changed:${t.g}`]);
    expect(width(r, t.g)).toBe(5336);
  });

  it.each(EDITS)("peers that repair the merged group at once converge on the same fitted box (%s, %s)", (edit, order) => {
    const t = restoreRacesEdit(edit, order);
    const a = cloneDoc(t.merged, 60), b = cloneDoc(t.merged, 70);
    expect(refitStaleGroups(a, S)).toEqual([t.g]);
    expect(refitStaleGroups(b, U)).toEqual([t.g]);
    const ua = delta(a, t.merged), ub = delta(b, t.merged);
    for (const us of [[ua, ub], [ub, ua]]) {
      const d = cloneDoc(t.merged, 1);
      for (const u of us) { expect(updateProblem(d, u)).toBeNull(); Y.applyUpdate(d, u); }
      expect(width(d, t.g)).toBe(5336);
      expect(nodesOf(d)).toBe(nodesOf(a));
      peerChangesKept(t, d, edit);
    }
  });

  it.each(EDITS)("staleGroupsAfterUpdate names the group when the second peer's update lands on the first (%s, %s)", (edit, order) => {
    const t = survivor();
    const removed = cloneDoc(t.base, 50);
    const inv = json(removeNodesAutonomously(removed, [t.z], A, own).inverse);
    const p50 = cloneDoc(removed, 50), p40 = cloneDoc(removed, 40);
    restoreRemovedNodes(p50, inv, S);
    if (edit === "move X to -4000") moveBy(p40, [t.x], -4000, 0, U);
    else setGroup(p40, [t.y], t.g, U);
    const [first, second] = order === "restore first" ? [p50, p40] : [p40, p50];
    const before = cloneDoc(removed, 1);
    Y.applyUpdate(before, delta(first, removed));
    expect(staleGroupsAfterUpdate(removed, before)).toEqual([]);
    const after = cloneDoc(before, 1);
    Y.applyUpdate(after, delta(second, removed));
    expect(staleGroupsAfterUpdate(before, after)).toEqual([t.g]);
    expect(staleGroupsAfterUpdate(after, after)).toEqual([]);
  });

  it("staleGroupsAfterUpdate leaves out a box changed alone, a fitted move, auto-fit off and a locked group", () => {
    const t = survivor();
    const hand = cloneDoc(t.base, 2);
    setBounds(hand, t.g, { width: 50 }, U);
    expect(staleGroupsAfterUpdate(t.base, hand)).toEqual([]);
    const moved = cloneDoc(t.base, 3);
    moveBy(moved, [t.x], -4000, 0, U);
    expect(staleGroupsAfterUpdate(t.base, moved)).toEqual([]);
    for (const [key, value] of [["autoFitEnabled", false], ["locked", true]] as const) {
      const before = cloneDoc(t.base, 4);
      before.transact(() => secs(before).get(t.g)!.set(key, value), U);
      const after = cloneDoc(before, 5);
      after.transact(() => arts(after).get(t.x)!.set("left", -4000), U);
      expect(staleGroupsAfterUpdate(before, after)).toEqual([]);
      after.transact(() => secs(after).get(t.g)!.set(key, !value), U);
      expect(staleGroupsAfterUpdate(before, after)).toEqual([t.g]);
    }
  });

  it("the next edit of a member through the ops also refits the merged group", () => {
    const t = restoreRacesEdit("put Y at 5000 in the group", "restore first");
    moveBy(t.merged, [t.y], 0, 100, U);
    expect(width(t.merged, t.g)).toBe(5336);
    expect(art(t.merged, t.y)).toMatchObject({ left: 5000, top: 100, parentId: t.g });
  });

  it("refitStaleGroups leaves alone a box that holds its members, a larger one set by hand, auto-fit off, a locked group and unlisted groups", () => {
    const t = survivor();
    const n = updates(t.base);
    expect(refitStaleGroups(t.base, S)).toEqual([]);
    expect(n()).toBe(0);
    setBounds(t.base, t.g, { width: 3000 }, U);
    expect(refitStaleGroups(t.base, S)).toEqual([]);
    expect(width(t.base, t.g)).toBe(3000);
    for (const [key, value] of [["autoFitEnabled", false], ["locked", true]] as const) {
      const d = cloneDoc(t.base, 5);
      setBounds(d, t.g, { width: 50 }, U);
      d.transact(() => secs(d).get(t.g)!.set(key, value), U);
      const was = nodesOf(d);
      expect(refitStaleGroups(d, S)).toEqual([]);
      expect(nodesOf(d)).toBe(was);
    }
    setBounds(t.base, t.g, { width: 50 }, U);
    expect(refitStaleGroups(t.base, S, ["missing"])).toEqual([]);
    expect(width(t.base, t.g)).toBe(50);
    expect(refitStaleGroups(t.base, S, [t.g])).toEqual([t.g]);
    expect(width(t.base, t.g)).toBe(1336);
    expect(() => refitStaleGroups(t.base, "nobody" as never)).toThrow(/invalid origin/);
  });

  it("is already-restored when a peer added a card within the members' space, or moved a member there and back", () => {
    const t = survivor();
    const w = placeItem(t.base, { itemId: "w", itemKind: "image", x: 0, y: 0 }, U);
    const inv = json(removeNodesAutonomously(t.base, [t.z], A, own).inverse);
    expect(restoreRemovedNodes(t.base, inv, S).status).toBe("restored");
    setGroup(t.base, [w], t.g, U);
    moveBy(t.base, [t.x], -4000, 0, U);
    moveBy(t.base, [t.x], 4000, 0, U);
    expect(width(t.base, t.g)).toBe(1336);
    expect(restoreRemovedNodes(reload(t.base), inv, S)).toEqual(ALREADY);
  });

  it("refuses a record whose section container has no reach from before the removal, or a frame container with one", () => {
    const t = survivor();
    const inv = removeNodesAutonomously(t.base, [t.z], A, own).inverse;
    const c = inv.containers[0]!;
    expect(nodeRemovalInverseProblem({ ...inv, containers: [{ ...c, reachBefore: null }] })).toMatch(/reach from before the removal/);
    expect(nodeRemovalInverseProblem({ ...inv, containers: [{ ...c, reachBefore: { x0: 0 } }] })).toMatch(/reachBefore is not a box/);
    const { reachBefore: _r, ...noKey } = c;
    expect(nodeRemovalInverseProblem({ ...inv, containers: [noKey] })).toMatch(/a container entry is not/);

    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const l = addText(doc, { frameId: f, text: "One", width: 200, height: 50 }, U);
    const finv = removeNodesAutonomously(doc, [l], A, own).inverse;
    expect(finv.containers).toEqual([expect.objectContaining({ id: f, map: "artboards", reachBefore: null })]);
    expect(nodeRemovalInverseProblem({ ...finv, containers: [{ ...finv.containers[0]!, reachBefore: { x0: 0, y0: 0, x1: 1, y1: 1 } }] }))
      .toMatch(/only a group keeps/);
  });
});

describe("Astra 796a371 #4: a frame that is both a let-go member and a recorded parent replays as already-restored", () => {
  it("undoes the frame's own removal, then the group's, and a replay of the group's undo after a reload writes nothing", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const t = addText(doc, { frameId: f, text: "Layer", width: 200, height: 50 }, U);
    const g = groupNodes(doc, [f], "G", U);
    const was = nodesOf(doc);
    const first = json(removeNodesAutonomously(doc, [g, t], A, own).inverse);
    expect(first.unparented.map((u) => u.id)).toEqual([f]);
    expect(first.containers.map((c) => c.id)).toEqual([f]);
    const second = json(removeNodesAutonomously(doc, [f], A, own).inverse);
    expect(second.removed).toEqual([f]);
    expect(restoreRemovedNodes(doc, second, S).status).toBe("restored");
    expect(restoreRemovedNodes(doc, first, S).status).toBe("restored");
    expect(nodesOf(doc)).toBe(was);
    const r = reload(doc), n = updates(r);
    expect(previewRestoreRemovedNodes(r, first)).toEqual({ status: "already-restored" });
    expect(restoreRemovedNodes(r, first, S)).toEqual(ALREADY);
    expect(n()).toBe(0);
  });

  it("still refuses the replay once the frame was edited or taken out of the group", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const t = addText(doc, { frameId: f, text: "Layer", width: 200, height: 50 }, U);
    const g = groupNodes(doc, [f], "G", U);
    const first = json(removeNodesAutonomously(doc, [g, t], A, own).inverse);
    const second = json(removeNodesAutonomously(doc, [f], A, own).inverse);
    restoreRemovedNodes(doc, second, S);
    expect(restoreRemovedNodes(doc, first, S).status).toBe("restored");
    const moved = reload(doc);
    moveBy(moved, [f], 100, 0, U);
    expect(restoreRemovedNodes(moved, first, S).status).toBe("refused");
    const out = reload(doc);
    setGroup(out, [f], null, U);
    expect(codes(restoreRemovedNodes(out, first, S) as never)).toContain(`member-moved:${f}`);
  });
});

describe("Astra 796a371 #5: a replay refuses once something lives at a parent that was gone", () => {
  it("answers parent-replaced, not already-restored, after the missing group comes back", () => {
    const base = createCanvasDoc();
    const x = placeItem(base, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const sec = createSection(base, { left: 0, top: 0, name: "S" }, U);
    const secSnap = getNodeSnapshots(base, [sec]);
    const a = cloneDoc(base, 10), b = cloneDoc(base, 20);
    remove(a, [sec], U);
    setGroup(b, [x], sec, U);
    const doc = cloneDoc(base, 30);
    Y.applyUpdate(doc, delta(a, base)); Y.applyUpdate(doc, delta(b, base));
    expect([art(doc, x)?.parentId, secs(doc).has(sec)]).toEqual([sec, false]);
    const inv = json(removeNodesAutonomously(doc, [x], A, own).inverse);
    expect(inv.containers).toEqual([expect.objectContaining({ id: sec, map: null })]);
    const r = reload(doc);
    restoresThenRepeats(r, inv);
    restoreNodeSnapshots(r, secSnap, U);
    expect(secs(r).has(sec)).toBe(true);
    refusedWithoutWrites(reload(r), inv, [`parent-replaced:${x}`]);
  });
});

describe("Astra 796a371 #6: a gate refusal names an id that holds a colon in full", () => {
  it.each(["asset:abc", "a: b", "artboards/x: y"])("reports the rejected node %j", (id) => {
    const doc = createCanvasDoc();
    if (/^[A-Za-z0-9_:-]+$/.test(id)) expect(agentPlaceItemOnce(doc, id, { itemId: "b1", itemKind: "image" }, A).written).toBe(true);
    else docInternals.tx(doc, A, () => docInternals.placeItemAs(doc, id, { itemId: "b1", itemKind: "image", x: 0, y: 0 }, A));
    expect(valid(doc)).toBeNull();
    const inv = json(removeNodesAutonomously(doc, [id], A, own).inverse);
    const gate = { resolveItem: () => null };
    for (const res of [previewRestoreRemovedNodes(doc, inv, { gate }), restoreRemovedNodes(doc, inv, S, { gate })])
      expect(res).toMatchObject({ status: "refused", conflicts: [{ code: "rejected", id, detail: expect.stringContaining(`artboards/${id}: `) }] });
    expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
  });
});

describe("Astra 796a371 #7: the record takes every id the canvas takes", () => {
  it.each([201, 5000])("removes and restores an item and a group with %i-character ids, through a reload", (len) => {
    const doc = createCanvasDoc();
    const item = "n".repeat(len), group = "g".repeat(len + 1);
    docInternals.tx(doc, U, () => docInternals.placeItemAs(doc, item, { itemId: "i", itemKind: "image", x: 0, y: 0 }, U));
    const k = placeItem(doc, { itemId: "k", itemKind: "image", x: 1000, y: 0 }, U);
    docInternals.tx(doc, U, () => docInternals.put(doc, "sections", { ...docInternals.basePlaced(doc, { id: group, name: "G", left: 0, top: 0, width: 1, height: 1 }), type: "section", sectionType: "default", autoFitEnabled: true }));
    setGroup(doc, [item, k], group, U);
    expect(valid(doc)).toBeNull();
    const was = nodesOf(doc);

    const one = removeNodesAutonomously(doc, [item], A, own).inverse;
    expect(nodeRemovalInverseProblem(one)).toBeNull();
    expect(one.containers.map((c) => c.id)).toEqual([group]);
    const r1 = reload(doc);
    restoresThenRepeats(r1, json(one));
    expect(nodesOf(r1)).toBe(was);

    const two = removeNodesAutonomously(r1, [group], A, own).inverse;
    expect(nodeRemovalInverseProblem(two)).toBeNull();
    expect(two.groups).toEqual([{ id: group, members: [item, k].sort() }]);
    const r2 = reload(r1);
    restoresThenRepeats(r2, json(two));
    expect(nodesOf(r2)).toBe(was);
  });

  it("still refuses an empty id or one that is not a string", () => {
    const doc = createCanvasDoc();
    const x = placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const inv = removeNodesAutonomously(doc, [x], A, own).inverse;
    expect(nodeRemovalInverseProblem({ ...inv, removed: [""] })).toMatch(/must hold node ids/);
    expect(nodeRemovalInverseProblem({ ...inv, removed: [7] })).toMatch(/must hold node ids/);
  });
});
