import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { FRAME_CHILDREN_MAX } from "@stash/schema";
import {
  addCard, addShape, addText, createCanvasDoc, createFrame, explode, getNodeSnapshots, groupNodes,
  moveBy, nodeRemovalInverseProblem, parseNodeRemovalInverse, pinWidgetPanel, placeItem,
  previewRestoreRemovedNodes, remove, removeNodesAutonomously, restoreNodeSnapshots, restoreRemovedNodes,
  setGroup, setLocked, topLevel, ungroup, updateProblem,
  type NodeRemovalInverse,
} from "../src/index.ts";
import { art, arts, fillTexts, recorder, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
const stored = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const sv = (d: Y.Doc) => Buffer.from(Y.encodeStateVector(d)).toString("hex");

/** A canvas with every kind of related state a removal touches. */
function richCanvas() {
  const doc = createCanvasDoc();
  const m1 = placeItem(doc, { itemId: "m1", itemKind: "image", x: 0, y: 0 }, U);
  const m2 = placeItem(doc, { itemId: "m2", itemKind: "image", x: 400, y: 0 }, U);
  const memberFrame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 900, y: 0 }, U);
  const memberLayer = addText(doc, { frameId: memberFrame, text: "In a group", width: 200, height: 50 }, U);
  const group = groupNodes(doc, [m1, m2, memberFrame], "Hero", U);
  const keep1 = placeItem(doc, { itemId: "k1", itemKind: "image", x: 0, y: 3000 }, U);
  const inStay = placeItem(doc, { itemId: "k2", itemKind: "image", x: 600, y: 3000 }, U);
  const stay = groupNodes(doc, [keep1, inStay], "Stays", U);
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 4000, y: 0 }, U);
  const l1 = addText(doc, { frameId: frame, text: "One", width: 200, height: 50 }, U);
  const l2 = addShape(doc, { frameId: frame, shape: "rect", width: 100, height: 100 }, U);
  const kit = placeItem(doc, { itemId: "kit-1", itemKind: "brand-guideline", x: 6000, y: 0, parts: ["palette", "pages[0]"] }, U);
  const parts = explode(doc, kit, U);
  const card = addCard(doc, { cardKind: "checklist", title: "Shoot", rows: [{ text: "lights" }, { text: "lens", done: true }], x: 8000, y: 0 }, U);
  const widget = pinWidgetPanel(doc, { title: "Tokens", artifactId: "art_1", props: { cols: 3 }, x: 9000, y: 0, targetIds: [frame] }, A);
  const locked = placeItem(doc, { itemId: "l1", itemKind: "image", x: 10000, y: 0 }, U);
  setLocked(doc, [locked], true, U);
  const bystander = placeItem(doc, { itemId: "b1", itemKind: "image", x: 12000, y: 0 }, U);
  return { doc, m1, m2, memberFrame, memberLayer, group, keep1, inStay, stay, frame, l1, l2, kit, parts, card, widget, locked, bystander };
}

describe("removeNodesAutonomously inverse", () => {
  it("captures exact pre-removal data, the members a group lets go of and the surviving parents", () => {
    const c = richCanvas();
    const asked = [c.group, c.inStay, c.frame, c.kit, c.card, c.widget];
    const before = getNodeSnapshots(c.doc, [...asked, c.l1, c.l2, ...c.parts]);
    const { left, top, width, height, scaleX, scaleY } = secs(c.doc).get(c.stay)!.toJSON(), stayBefore = { left, top, width, height, scaleX, scaleY };
    const out = removeNodesAutonomously(c.doc, [...asked, "missing"], A, own);
    const inv = out.inverse;
    expect(nodeRemovalInverseProblem(inv)).toBeNull();
    expect(inv).toMatchObject({ kind: "canvas-node-removal", version: 1 });
    expect(inv.removed).toEqual(out.removed);
    expect(inv.cascaded.sort()).toEqual(out.cascaded.sort());
    expect(inv.nodes.map((s) => s.id).sort()).toEqual(before.map((s) => s.id).sort());
    for (const s of inv.nodes) expect(s).toEqual({ ...before.find((b) => b.id === s.id), ref: expect.stringMatching(/^\d+:\d+$/) });
    expect(inv.unparented.map(({ id, sectionId, locked }) => ({ id, sectionId, locked })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [c.m1, c.m2, c.memberFrame].map((id) => ({ id, sectionId: c.group, locked: false })).sort((a, b) => a.id.localeCompare(b.id)));
    for (const u of inv.unparented) expect(u.box).toMatchObject({ left: art(c.doc, u.id)!.left, top: art(c.doc, u.id)!.top });
    expect(inv.containers.map(({ id, map, locked, parentId }) => ({ id, map, locked, parentId }))).toEqual([{ id: c.stay, map: "sections", locked: false, parentId: null }]);
    const g = inv.containers[0]!, stayNow = secs(c.doc).get(c.stay)!.toJSON();
    expect(g.before).toEqual(stayBefore);
    expect(g.box).toMatchObject({ left: stayNow.left, top: stayNow.top, width: stayNow.width, height: stayNow.height });
    expect({ ...g.box, angle: undefined }).not.toEqual({ ...g.before, angle: undefined });
    for (const s of inv.nodes) expect(arts(c.doc).has(s.id) || secs(c.doc).has(s.id)).toBe(false);
    expect(JSON.parse(JSON.stringify(inv))).toEqual(inv);
    // The old fields keep their meaning.
    expect(out.snapshots.map((s) => s.id).sort()).toEqual([...before.map((s) => s.id), c.m1, c.m2, c.memberFrame].sort());
  });

  it("is empty when everything is refused, and restoring it changes nothing", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.locked, c.bystander, "missing"], A);
    expect(out.removed).toEqual([]);
    expect(out.inverse).toEqual({ kind: "canvas-node-removal", version: 1, removed: [], cascaded: [], nodes: [], unparented: [], containers: [], groups: [], sum: expect.stringMatching(/^[0-9a-f]{14}$/) });
    const n = updates(c.doc);
    expect(restoreRemovedNodes(c.doc, out.inverse, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
    expect(n()).toBe(0);
  });

  it("records the locked flag that forceUnlocked clears, and puts it back", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.locked], A, { ownerAutonomy: true, forceUnlocked: true });
    expect(out.inverse.nodes[0]?.data.locked).toBe(true);
    expect(restoreRemovedNodes(c.doc, stored(out.inverse), S).status).toBe("restored");
    expect(art(c.doc, c.locked)).toMatchObject({ id: c.locked, locked: true });
  });
});

describe("restoreRemovedNodes", () => {
  it("restores exactly on a reloaded document in one transaction with the given origin", () => {
    const c = richCanvas();
    const was = nodesOf(c.doc), order = topLevel(c.doc).map((n) => n.id);
    const out = removeNodesAutonomously(c.doc, [c.group, c.inStay, c.frame, c.kit, c.card, c.widget], A, own);
    const saved = JSON.stringify(out.inverse);
    const doc = reload(c.doc), base = reload(c.doc), origins = recorder(doc), n = updates(doc);
    const preview = previewRestoreRemovedNodes(doc, parseNodeRemovalInverse(JSON.parse(saved)));
    expect(preview).toMatchObject({ status: "ready" });
    if (preview.status !== "ready") throw new Error("not ready");
    expect(preview.restore.sort()).toEqual(out.inverse.nodes.map((s) => s.id).sort());
    expect(preview.reparent.sort()).toEqual([c.m1, c.m2, c.memberFrame].sort());
    expect(n()).toBe(0);
    const res = restoreRemovedNodes(doc, parseNodeRemovalInverse(JSON.parse(saved)), S);
    expect(res).toMatchObject({ status: "restored" });
    expect(origins).toEqual([S]);
    expect(n()).toBe(1);
    expect(nodesOf(doc)).toBe(was);
    expect(topLevel(doc).map((x) => x.id)).toEqual(order);
    expect(updateProblem(base, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(base)))).toBeNull();
    expect(valid(doc)).toBeNull();
  });

  it("answers a repeat with already-restored and writes nothing", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.group, c.kit], A, own);
    expect(restoreRemovedNodes(c.doc, out.inverse, S).status).toBe("restored");
    const n = updates(c.doc), at = sv(c.doc);
    expect(previewRestoreRemovedNodes(c.doc, out.inverse)).toEqual({ status: "already-restored" });
    expect(restoreRemovedNodes(c.doc, out.inverse, S)).toEqual({ status: "already-restored", restored: [], reparented: [] });
    expect(restoreRemovedNodes(reload(c.doc), stored(out.inverse), S).status).toBe("already-restored");
    expect(n()).toBe(0);
    expect(sv(c.doc)).toBe(at);
  });

  it("refuses with member-changed when a member was moved after the removal, since its group's box would no longer hold it", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.group], A, own);
    moveBy(c.doc, [c.m1], -2000, 0, U);
    const n = updates(c.doc);
    expect(restoreRemovedNodes(c.doc, out.inverse, S)).toEqual({ status: "refused", conflicts: [expect.objectContaining({ code: "member-changed", id: c.m1 })] });
    expect(n()).toBe(0);
    moveBy(c.doc, [c.m1], 2000, 0, U);
    expect(restoreRemovedNodes(c.doc, out.inverse, S).status).toBe("restored");
  });

  it("refuses with node-exists when a removed node is back, and writes nothing", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.frame, c.kit], A, own);
    restoreNodeSnapshots(c.doc, out.inverse.nodes.filter((s) => s.id === c.l1 || s.id === c.frame), U);
    const n = updates(c.doc);
    const res = restoreRemovedNodes(c.doc, out.inverse, S);
    expect(res.status).toBe("refused");
    if (res.status !== "refused") return;
    expect(res.conflicts.map((x) => [x.code, x.id]).sort()).toEqual([["node-exists", c.frame], ["node-exists", c.l1]].sort());
    expect(n()).toBe(0);
    expect(art(c.doc, c.kit)).toBeUndefined();
  });

  it("refuses a repeat when a restored node was changed after it came back", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.inStay], A, own);
    restoreRemovedNodes(c.doc, out.inverse, S);
    moveBy(c.doc, [c.inStay], 10, 0, U);
    const res = restoreRemovedNodes(c.doc, out.inverse, S);
    expect(res.status).toBe("refused");
    if (res.status === "refused") expect(res.conflicts.map((x) => `${x.code}:${x.id}`).sort()).toEqual([`group-changed:${c.stay}`, `node-exists:${c.inStay}`].sort());
  });

  it("refuses with parent-missing when a surviving group or frame is deleted later", () => {
    const c = richCanvas();
    const fromGroup = removeNodesAutonomously(c.doc, [c.inStay], A, own);
    expect(fromGroup.inverse.containers).toMatchObject([{ id: c.stay, map: "sections", locked: false }]);
    ungroup(c.doc, c.stay, U);
    expect(restoreRemovedNodes(c.doc, fromGroup.inverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "parent-missing", id: c.inStay }] });
    const layer = removeNodesAutonomously(c.doc, [c.l1], A, own);
    expect(layer.inverse.containers).toMatchObject([{ id: c.frame, map: "artboards", parentId: null, locked: false, before: null }]);
    remove(c.doc, [c.frame], U);
    expect(restoreRemovedNodes(c.doc, layer.inverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "parent-missing", id: c.l1 }] });
  });

  it("refuses with parent-locked only when the parent was locked after the removal", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.inStay], A, own);
    setLocked(c.doc, [c.stay], true, U);
    expect(restoreRemovedNodes(c.doc, out.inverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "parent-locked", id: c.inStay }] });
    setLocked(c.doc, [c.stay], false, U);
    expect(restoreRemovedNodes(c.doc, out.inverse, S).status).toBe("restored");
    // Already locked at removal time: putting the node back is what undo means.
    const d = richCanvas();
    setLocked(d.doc, [d.stay], true, U);
    const lockedOut = removeNodesAutonomously(d.doc, [d.inStay], A, own);
    expect(lockedOut.inverse.containers).toMatchObject([{ id: d.stay, map: "sections", locked: true }]);
    const held = lockedOut.inverse.containers[0]!;
    expect({ ...held.box, angle: undefined }).toEqual({ ...held.before, angle: undefined });
    expect(restoreRemovedNodes(d.doc, lockedOut.inverse, S).status).toBe("restored");
    expect(art(d.doc, d.inStay)?.parentId).toBe(d.stay);
  });

  it("refuses with frame-full when the frame filled up since", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, U);
    fillTexts(doc, frame, FRAME_CHILDREN_MAX);
    const victim = arts(doc).toJSON(), layer = Object.values(victim).find((n: any) => n.parentId === frame) as { id: string };
    const out = removeNodesAutonomously(doc, [layer.id], A, own);
    fillTexts(doc, frame, 1);
    expect(restoreRemovedNodes(doc, out.inverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "frame-full", id: frame }] });
  });

  it("refuses when a member the group let go of was deleted, moved or locked since", () => {
    const missing = richCanvas();
    let out = removeNodesAutonomously(missing.doc, [missing.group], A, own);
    remove(missing.doc, [missing.m2], U);
    expect(restoreRemovedNodes(missing.doc, out.inverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "member-missing", id: missing.m2 }] });

    const moved = richCanvas();
    out = removeNodesAutonomously(moved.doc, [moved.group], A, own);
    setGroup(moved.doc, [moved.m1], moved.stay, U);
    expect(restoreRemovedNodes(moved.doc, out.inverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "member-moved", id: moved.m1 }] });

    const locked = richCanvas();
    out = removeNodesAutonomously(locked.doc, [locked.group], A, own);
    setLocked(locked.doc, [locked.m1], true, U);
    const n = updates(locked.doc);
    expect(restoreRemovedNodes(locked.doc, out.inverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "member-locked", id: locked.m1 }] });
    expect(n()).toBe(0);
    expect(secs(locked.doc).has(locked.group)).toBe(false);
  });

  it("names every conflict at once", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.group, c.inStay], A, own);
    remove(c.doc, [c.m2], U);
    ungroup(c.doc, c.stay, U);
    const res = restoreRemovedNodes(c.doc, out.inverse, S);
    if (res.status !== "refused") throw new Error("expected a refusal");
    expect(res.conflicts.map((x) => `${x.code}:${x.id}`).sort()).toEqual([`member-missing:${c.m2}`, `parent-missing:${c.inStay}`].sort());
    for (const x of res.conflicts) expect(x.detail).toContain(x.id);
  });

  it("refuses an inverse that is not well formed or holds a node that is not valid", () => {
    const c = richCanvas();
    const inv = removeNodesAutonomously(c.doc, [c.kit], A, own).inverse;
    const bad: [unknown, RegExp][] = [
      [null, /not an object/],
      [{ ...inv, kind: "other" }, /kind/],
      [{ ...inv, version: 2 }, /version 2 is not supported/],
      [{ ...inv, nodes: inv.nodes.slice(1) }, /exactly the removed and cascaded/],
      [{ ...inv, nodes: inv.nodes.map((s, i) => (i ? s : { ...s, data: { ...s.data, id: "x" } })) }, /data.id does not match/],
      [{ ...inv, removed: [...inv.removed, inv.removed[0]] }, /repeat an id/],
      [{ ...inv, unparented: [{ id: c.m1, sectionId: c.kit, locked: false, ref: "1:2", sum: "0".repeat(14), key: "0".repeat(14), box: { left: 0, top: 0, width: 1, height: 1, scaleX: 1, scaleY: 1, angle: 0 }, reach: { x0: 0, y0: 0, x1: 1, y1: 1 } }] }, /not a removed group/],
      [{ ...inv, unparented: [{ id: c.m1, sectionId: c.kit, locked: false }] }, /ref, sum or key is missing/],
      [{ ...inv, containers: [{ id: c.kit, map: "artboards", parentId: null, locked: false, ref: "1:2", sum: "0".repeat(14), key: "0".repeat(14), box: null, before: null, reach: null, reachBefore: null }] }, /listed twice/],
      [{ ...inv, containers: [{ id: c.kit, map: "artboards", locked: false }] }, /container entry is not/],
      [{ ...inv, nodes: inv.nodes.map((s, i) => (i ? s : { id: s.id, map: s.map, data: s.data })) }, /ref is missing/],
      [JSON.parse(`{"kind":"canvas-node-removal","version":1,"removed":["a"],"cascaded":[],"nodes":[{"id":"a","map":"artboards","data":{"id":"a","__proto__":{}},"ref":"1:1"}],"unparented":[],"containers":[],"groups":[],"sum":"00000000000000"}`), /__proto__/],
    ];
    for (const [value, why] of bad) {
      expect(nodeRemovalInverseProblem(value)).toMatch(why);
      expect(() => parseNodeRemovalInverse(value)).toThrow(why);
      const res = restoreRemovedNodes(c.doc, value as NodeRemovalInverse, S);
      expect(res).toMatchObject({ status: "refused", conflicts: [{ code: "invalid" }] });
    }
    // An edited node no longer matches the record's digest; a record that holds an invalid node as it was
    // on the canvas (written there without the ops) matches it, and the node itself is refused.
    const edited = { ...inv, nodes: inv.nodes.map((s) => (s.id === c.kit ? { ...s, data: { ...s.data, width: -5 } } : s)) };
    expect(restoreRemovedNodes(c.doc, edited, S)).toMatchObject({ status: "refused", conflicts: [{ code: "invalid", detail: expect.stringMatching(/does not match its digest/) }] });
    const d = richCanvas();
    arts(d.doc).get(d.kit)!.set("width", -5);
    const broken = removeNodesAutonomously(d.doc, [d.kit], A, own).inverse;
    expect(nodeRemovalInverseProblem(broken)).toBeNull();
    expect(restoreRemovedNodes(d.doc, broken, S)).toMatchObject({ status: "refused", conflicts: [{ code: "invalid", id: d.kit }] });
    expect(art(c.doc, c.kit)).toBeUndefined();
    expect(art(d.doc, d.kit)).toBeUndefined();
    expect(() => restoreRemovedNodes(c.doc, inv, "nobody" as never)).toThrow(/invalid origin/);
  });

  it("refuses with rejected when the sync gate would refuse the restore", () => {
    const c = richCanvas();
    const out = removeNodesAutonomously(c.doc, [c.bystander], A, own);
    const gate = { resolveItem: () => null };
    expect(previewRestoreRemovedNodes(c.doc, out.inverse, { gate })).toMatchObject({ status: "refused", conflicts: [{ code: "rejected", id: c.bystander }] });
    const n = updates(c.doc);
    expect(restoreRemovedNodes(c.doc, out.inverse, S, { gate })).toMatchObject({ status: "refused", conflicts: [{ code: "rejected", id: c.bystander }] });
    expect(n()).toBe(0);
    expect(restoreRemovedNodes(c.doc, out.inverse, S).status).toBe("restored");
  });
});
