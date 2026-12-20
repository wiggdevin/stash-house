import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addLayer, containerLockProblem, createCanvasDoc, createFrame, groupAbove, groupNodes, nodeRemovalInverseProblem, parseNodeRemovalInverse, placeItem,
  previewRestoreRemovedNodes, removeNodesAutonomously, replaceItemNode, restoreRemovedNodes, setBounds, setGroup,
  setLocked, type NodeRemovalInverse,
} from "../src/index.ts";
import { art, arts, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
const stored = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const codes = (r: { status: string; conflicts?: { code: string; id: string }[] }) => (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
const box = (d: Y.Doc, id: string) => { const s = secs(d).get(id)!.toJSON(); return { left: s.left, top: s.top, width: s.width, height: s.height }; };
const media = { root: "store" as const, path: "u/a.png" };
const image = (itemId: string) => ({ itemId, itemKind: "image" as const, cache: { title: itemId, cover: null, width: 300, height: 300 } });

/** Both paths refuse with these codes, and neither writes. */
function refusedBoth(doc: Y.Doc, inv: NodeRemovalInverse, want: string[]) {
  const was = nodesOf(doc), n = updates(doc);
  expect(codes(previewRestoreRemovedNodes(doc, inv) as never)).toEqual([...want].sort());
  expect(codes(restoreRemovedNodes(doc, inv, S) as never)).toEqual([...want].sort());
  expect(n()).toBe(0);
  expect(nodesOf(doc)).toBe(was);
}

describe("re-review: a node that kept its map but shows another item is a different node", () => {
  it("refuses a group member replaced in place by another 300x300 image, after a reload, on preview and restore", () => {
    const doc = createCanvasDoc();
    const img = placeItem(doc, { ...image("img-a"), x: 0, y: 0, width: 300, height: 300 }, U);
    const g = groupNodes(doc, [img], "G", U);
    const out = removeNodesAutonomously(doc, [g], A, own);
    expect(out.inverse.unparented.map((u) => u.id)).toEqual([img]);
    const was = arts(doc).get(img)!;
    replaceItemNode(doc, img, image("img-b"), U);
    expect(arts(doc).get(img)).toBe(was); // the same Y.Map
    expect(art(doc, img)).toMatchObject({ itemId: "img-b", width: 300, height: 300, left: 0, top: 0, parentId: null });
    const later = reload(doc);
    refusedBoth(later, stored(out.inverse), [`member-replaced:${img}`]);
    refusedBoth(doc, out.inverse, [`member-replaced:${img}`]);
    // Showing the first image again is the same member: the restore goes ahead.
    replaceItemNode(later, img, image("img-a"), U);
    expect(previewRestoreRemovedNodes(later, stored(out.inverse))).toMatchObject({ status: "ready", reparent: [img] });
    expect(restoreRemovedNodes(later, stored(out.inverse), S)).toMatchObject({ status: "restored", reparented: [img] });
    expect(art(later, img)?.parentId).toBe(g);
    expect(valid(later)).toBeNull();
  });

  it("refuses a parent item replaced in place before its part comes back", () => {
    const doc = createCanvasDoc();
    const kit = placeItem(doc, { itemId: "kit-a", itemKind: "design-kit", x: 0, y: 0, parts: ["palette"] }, U);
    const part = placeItem(doc, { itemId: "kit-a", itemKind: "design-kit", part: "palette", parentId: kit, x: 900, y: 0 }, U);
    const out = removeNodesAutonomously(doc, [part], A, own);
    expect(out.inverse.containers).toMatchObject([{ id: kit, map: "artboards", parentId: null, before: null }]);
    replaceItemNode(doc, kit, { itemId: "kit-b", itemKind: "design-kit", cache: { title: "B", cover: null, width: 1600, height: 1000 }, parts: ["palette"] }, U);
    refusedBoth(reload(doc), stored(out.inverse), [`parent-replaced:${part}`]);
  });
});

/** A group around a frame whose layer reaches past the frame, so removing the layer shrinks the group. */
function groupedFrame() {
  const doc = createCanvasDoc();
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, U);
  const inside = addLayer(doc, { frameId: frame, itemId: "in", itemKind: "image", media, mediaKind: "image", x: 10, y: 10, width: 100, height: 100 }, U);
  const wide = addLayer(doc, { frameId: frame, itemId: "wide", itemKind: "image", media, mediaKind: "image", x: 10, y: 10, width: 100, height: 100 }, U);
  setBounds(doc, wide, { left: 2600, top: 0, width: 400, height: 200 }, U);
  const g = groupNodes(doc, [frame], "Around the frame", U);
  const other = placeItem(doc, { ...image("other"), x: 9000, y: 9000 }, U);
  const h = groupNodes(doc, [other], "Unrelated", U);
  return { doc, frame, inside, wide, g, other, h };
}

describe("re-review: every live ancestor of a removed node is recorded and checked", () => {
  it("records the grouped frame and its group with the group's box from before, and restores it exactly after a reload", () => {
    const t = groupedFrame();
    const was = nodesOf(t.doc), gBefore = box(t.doc, t.g), hBefore = box(t.doc, t.h);
    const out = removeNodesAutonomously(t.doc, [t.wide], A, own);
    expect(box(t.doc, t.g).width).toBeLessThan(gBefore.width);
    const inv = out.inverse;
    expect(nodeRemovalInverseProblem(inv)).toBeNull();
    expect(inv.containers.map(({ id, map, parentId }) => ({ id, map, parentId }))).toEqual([
      { id: t.frame, map: "artboards", parentId: t.g },
      { id: t.g, map: "sections", parentId: null },
    ]);
    expect(inv.containers[1]!.before).toMatchObject(gBefore);
    expect(inv.containers[1]!.box).toMatchObject(box(t.doc, t.g));
    const later = reload(t.doc);
    expect(previewRestoreRemovedNodes(later, stored(inv))).toMatchObject({ status: "ready", restore: [t.wide] });
    expect(restoreRemovedNodes(later, stored(inv), S).status).toBe("restored");
    expect(nodesOf(later)).toBe(was);
    expect(box(later, t.g)).toEqual(gBefore);
    expect(box(later, t.h)).toEqual(hBefore);
    expect(valid(later)).toBeNull();
  });

  it("refuses a record that leaves out the group above the frame, or that names an unrelated group, without writes", () => {
    const t = groupedFrame();
    const inv = removeNodesAutonomously(t.doc, [t.wide], A, own).inverse;
    const [cf, cg] = inv.containers as [NodeRemovalInverse["containers"][number], NodeRemovalInverse["containers"][number]];
    const hbox = { ...box(t.doc, t.h), scaleX: 1, scaleY: 1 };
    const unrelated = { ...cg, id: t.h, box: { ...hbox, angle: 0 }, before: { ...hbox, width: hbox.width + 500 } };
    const broken: [unknown, RegExp][] = [
      [{ ...inv, containers: [cf] }, new RegExp(`container ${t.frame}: its parent ${t.g} has no container record`)],
      [{ ...inv, containers: [cf, { ...cg, before: null }] }, /before is not a box/],
      [{ ...inv, containers: [{ ...cf, parentId: null }, cg] }, new RegExp(`container ${t.g} is not a parent or an ancestor`)],
      [{ ...inv, containers: [cf, cg, unrelated] }, new RegExp(`container ${t.h} is not a parent or an ancestor`)],
    ];
    const was = nodesOf(t.doc), n = updates(t.doc);
    for (const [value, why] of broken) {
      expect(nodeRemovalInverseProblem(value)).toMatch(why);
      expect(previewRestoreRemovedNodes(t.doc, value as NodeRemovalInverse)).toMatchObject({ status: "refused", conflicts: [{ code: "invalid" }] });
      expect(restoreRemovedNodes(t.doc, value as NodeRemovalInverse, S)).toMatchObject({ status: "refused", conflicts: [{ code: "invalid" }] });
    }
    expect(n()).toBe(0);
    expect(nodesOf(t.doc)).toBe(was);
  });

  it("refuses when the group above the frame is locked, moved or resized after the removal, on preview and restore", () => {
    for (const change of ["lock", "resize", "move"] as const) {
      const t = groupedFrame();
      const inv = stored(removeNodesAutonomously(t.doc, [t.wide], A, own).inverse);
      if (change === "lock") setLocked(t.doc, [t.g], true, U);
      else setBounds(t.doc, t.g, change === "resize" ? { width: 5000 } : { left: box(t.doc, t.g).left + 70 }, U);
      refusedBoth(t.doc, inv, [change === "lock" ? `parent-locked:${t.wide}` : `group-changed:${t.g}`]);
      refusedBoth(reload(t.doc), inv, [change === "lock" ? `parent-locked:${t.wide}` : `group-changed:${t.g}`]);
    }
  });

  it("refuses when the frame is moved, resized or taken out of its group after the removal", () => {
    for (const change of ["move", "resize", "ungroup"] as const) {
      const t = groupedFrame();
      const inv = stored(removeNodesAutonomously(t.doc, [t.wide], A, own).inverse);
      if (change === "ungroup") setGroup(t.doc, [t.frame], null, U);
      else setBounds(t.doc, t.frame, change === "move" ? { left: (art(t.doc, t.frame)!.left as number) + 30 } : { width: 1234 }, U);
      // The removal refit the group, so its old box goes back only while its members (the frame and its
      // layers) take the space they took after the removal. Moving, resizing or taking out the frame
      // changes that, and also refits the group's box when the frame stays in it.
      refusedBoth(t.doc, inv, [`parent-changed:${t.wide}`, `group-changed:${t.g}`]);
    }
  });

  it("never writes a group that was locked when the removal ran, and leaves unrelated groups alone", () => {
    const t = groupedFrame();
    setLocked(t.doc, [t.g], true, U);
    const gWas = canon(secs(t.doc).get(t.g)!.toJSON()), hWas = canon(secs(t.doc).get(t.h)!.toJSON());
    const out = removeNodesAutonomously(t.doc, [t.wide], A, own);
    expect(out.removed).toEqual([t.wide]);
    expect(canon(secs(t.doc).get(t.g)!.toJSON())).toBe(gWas); // a locked group is not refit
    const cg = out.inverse.containers.find((c) => c.id === t.g)!;
    expect(cg).toMatchObject({ locked: true, before: { width: cg.box!.width, height: cg.box!.height, left: cg.box!.left, top: cg.box!.top } });
    expect(nodeRemovalInverseProblem({ ...out.inverse, containers: out.inverse.containers.map((c) => (c.id === t.g ? { ...c, before: { ...c.before!, width: 1 } } : c)) }))
      .toMatch(/a locked group is never refit/);
    const later = reload(t.doc);
    expect(previewRestoreRemovedNodes(later, stored(out.inverse))).toMatchObject({ status: "ready", restore: [t.wide] });
    expect(restoreRemovedNodes(later, stored(out.inverse), S).status).toBe("restored");
    expect(canon(secs(later).get(t.g)!.toJSON())).toBe(gWas);
    expect(canon(secs(later).get(t.h)!.toJSON())).toBe(hWas);
    expect(art(later, t.wide)).toMatchObject({ parentId: t.frame, left: 2600 });
  });
});

// Review of e812d5f, finding 3: parts attach to parts at any depth, but the group above a node and the first lock above
// it were looked for three parents up only, so a part five deep under a locked kit or group was taken as unlocked.
describe("review of e812d5f, finding 3: a chain of parts deeper than three parents", () => {
  /** A design kit in group G and five parts, each attached to the one before. */
  function partChain() {
    const doc = createCanvasDoc();
    const ids = [placeItem(doc, { itemId: "kit", itemKind: "design-kit", x: 0, y: 0 }, U)];
    for (const [i, part] of ["palette", "prompt", "typefaces[0]", "assets[0]", "assets[1]"].entries())
      ids.push(placeItem(doc, { itemId: "kit", itemKind: "design-kit", part, parentId: ids.at(-1)!, x: 600 * (i + 1), y: 0 }, U));
    const g = groupNodes(doc, [ids[0]!], "G", U);
    expect(valid(doc)).toBeNull();
    return { doc, g, kit: ids[0]!, leaf: ids.at(-1)!, ids };
  }

  it("finds the group and the first lock above the deepest part, and stops at a cycle", () => {
    const t = partChain(), parent = art(t.doc, t.leaf)!.parentId;
    expect(groupAbove(t.doc, t.leaf)).toBe(t.g);
    expect(containerLockProblem(t.doc, parent)).toBeNull();
    setLocked(t.doc, [t.kit], true, U);
    expect(containerLockProblem(t.doc, parent)).toBe(`its item ${t.kit} is locked`);
    setLocked(t.doc, [t.kit], false, U);
    setLocked(t.doc, [t.g], true, U);
    expect(containerLockProblem(t.doc, parent)).toBe(`its group ${t.g} is locked`);
    const loop = reload(t.doc);
    loop.transact(() => arts(loop).get(t.ids[1]!)!.set("parentId", t.leaf)); // a raw write: no op makes a cycle
    expect(groupAbove(loop, t.leaf)).toBeNull();
    expect(containerLockProblem(loop, parent)).toBeNull();
  });

  it("records every parent and the group when an agent removes the deepest part, and restores exactly after a reload", () => {
    const t = partChain(), was = nodesOf(t.doc), g = box(t.doc, t.g);
    const out = removeNodesAutonomously(t.doc, [t.leaf], A, own);
    expect(out).toMatchObject({ removed: [t.leaf], refused: [] });
    expect(out.inverse.containers.map((c) => c.id).sort()).toEqual([...t.ids.slice(0, -1), t.g].sort());
    expect(box(t.doc, t.g)).toEqual(g); // a group fits its members and their own parts, not parts of parts
    const r = reload(t.doc), inv = stored(out.inverse);
    expect(previewRestoreRemovedNodes(r, inv)).toMatchObject({ status: "ready" });
    expect(restoreRemovedNodes(r, inv, S).status).toBe("restored");
    expect(nodesOf(r)).toBe(was);
    expect(valid(r)).toBeNull();
  });
});
