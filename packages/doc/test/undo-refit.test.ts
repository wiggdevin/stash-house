import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  createCanvasDoc, createSection, createUndoManager, DETACH_META, groupIsFit, groupNodes, moveBy, ops, refitGroups, setBounds, setGroupBox,
  setGroup, setLocked, type OpOrigin,
} from "../src/index.ts";
import { U, cloneDoc, delta, pull } from "./helpers.ts";

// Review of e44987f, blocker 2: the size a group has after an Undo or Redo must be the one packages/doc's own operations
// give, so the sync server has one reference to match. Yjs puts a member back where it was but keeps a group box
// another person wrote since; an Undo or Redo that moves a member now refits its group in the same step.
const A: OpOrigin = "agent:other";
const width = (d: Y.Doc, id: string) => (d.getMap("sections").get(id) as Y.Map<unknown>).get("width");
const left = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown>).get("left");
function canvas(at: number[] = [0, 1000]) {
  const d = createCanvasDoc();
  d.clientID = 1;
  const ids = at.map((x, i) => ops.placeItem(d, { itemId: "n" + i, itemKind: "image", x, y: 0 }, A));
  const g = groupNodes(d, ids.slice(0, 2), "G", A);
  return { d, ids, g, x: ids[0]!, z: ids[1]! };
}

describe("an Undo or Redo through createUndoManager", () => {
  it.each([[500, 2336, 1836], [-500, 2336, 2836]])("refits the group when it moves a member and another person wrote the box since (X by %i)", (dx, undone, redone) => {
    const t = canvas(), um = createUndoManager(t.d, U);
    moveBy(t.d, [t.x], dx, 0, U);
    um.stopCapturing();
    moveBy(t.d, [t.z], 1000, 0, A); // A's fit replaces the box B's move wrote: Yjs cannot put B's box back
    expect(um.undo()).not.toBeNull();
    expect(left(t.d, t.x)).toBe(0);
    expect(width(t.d, t.g)).toBe(undone);
    expect(groupIsFit(t.d, t.g)).toBe(true);
    expect(um.redo()).not.toBeNull();
    expect(left(t.d, t.x)).toBe(dx);
    expect(width(t.d, t.g)).toBe(redone);
    expect(groupIsFit(t.d, t.g)).toBe(true);
    // One step each way: the refit is part of it.
    expect(um.undoStack).toHaveLength(1);
    expect(um.redoStack).toHaveLength(0);
    expect(um.undo()).not.toBeNull();
    expect(width(t.d, t.g)).toBe(undone);
    expect(um.undoStack).toHaveLength(0);
    expect(um.redoStack).toHaveLength(1);
  });

  it("puts back the box the person's own move replaced, a size set by hand included", () => {
    const t = canvas(), um = createUndoManager(t.d, U);
    setBounds(t.d, t.g, { width: 50 }, A);
    moveBy(t.d, [t.x], -500, 0, U);
    expect(width(t.d, t.g)).toBe(1836);
    expect(um.undo()).not.toBeNull();
    expect(left(t.d, t.x)).toBe(0);
    expect(width(t.d, t.g)).toBe(50);
    expect(um.redo()).not.toBeNull();
    expect(width(t.d, t.g)).toBe(1836);
  });

  it.each([1300, 50])("keeps a size set by hand when the step only changes which members the group has (%i)", (size) => {
    const t = canvas([0, 1000, 500]), um = createUndoManager(t.d, U), y = t.ids[2]!;
    setGroup(t.d, [y], t.g, U);
    um.stopCapturing();
    setBounds(t.d, t.g, { width: size }, A);
    expect(um.undo()).not.toBeNull();
    expect((t.d.getMap("artboards").get(y) as Y.Map<unknown>).get("parentId") ?? null).toBeNull();
    expect(width(t.d, t.g)).toBe(size);
    expect(um.redo()).not.toBeNull();
    expect((t.d.getMap("artboards").get(y) as Y.Map<unknown>).get("parentId")).toBe(t.g);
    expect(width(t.d, t.g)).toBe(size);
  });

  it("leaves a locked group, a group with auto-fit off and an ungrouped node alone", () => {
    for (const how of ["locked", "auto-fit off", "ungrouped"] as const) {
      const t = canvas([0, 1000, 3000]), um = createUndoManager(t.d, U), target = how === "ungrouped" ? t.ids[2]! : t.x;
      if (how === "auto-fit off") t.d.transact(() => (t.d.getMap("sections").get(t.g) as Y.Map<unknown>).set("autoFitEnabled", false), A);
      moveBy(t.d, [target], -500, 0, U);
      um.stopCapturing();
      moveBy(t.d, [t.z], 1000, 0, A);
      if (how === "locked") setLocked(t.d, [t.g], true, A);
      const before = width(t.d, t.g);
      expect(um.undo()).not.toBeNull();
      expect(left(t.d, target)).toBe(how === "ungrouped" ? 3000 : 0);
      expect(width(t.d, t.g), how).toBe(before);
    }
  });

  it("sends the step and its refit as one update, from the manager, and tells stack-item-popped after it", () => {
    const t = canvas(), um = createUndoManager(t.d, U), sent: unknown[] = [], events: string[] = [];
    moveBy(t.d, [t.x], 500, 0, U);
    um.stopCapturing();
    moveBy(t.d, [t.z], 1000, 0, A);
    t.d.on("update", (_u: Uint8Array, origin: unknown) => sent.push(origin));
    const undone = um.undoStack.at(-1);
    um.on("stack-item-popped", (e: { stackItem: unknown; changedParentTypes: Map<unknown, unknown> }) => {
      events.push(`popped ${width(t.d, t.g)} ${e.changedParentTypes.has(t.d.getMap("sections").get(t.g))} ${um.redoStack.length}`);
      expect(e.stackItem).toBe(undone);
    });
    expect(um.undo()).not.toBeNull();
    // The step names its state first (its own transaction), then the step and the refit go out together.
    expect(sent).toEqual([U, um]);
    expect(events).toEqual(["popped 2336 true 1"]);
  });

  it("still carries a step's records to the step that takes it back", () => {
    const t = canvas(), um = createUndoManager(t.d, U), rec = [{ partId: "p1", copyId: "c1", sourceId: "s", part: "p" }];
    t.d.transact((tr) => { moveBy(t.d, [t.x], 500, 0, U); tr.meta.set(DETACH_META, rec); }, U);
    um.stopCapturing();
    moveBy(t.d, [t.z], 1000, 0, A);
    const top = um.undoStack.at(-1)!;
    expect(top.meta.get(DETACH_META)).toEqual(rec);
    expect(um.undo()).not.toBeNull();
    expect(um.redoStack.at(-1)!.meta.get(DETACH_META)).toEqual(rec);
    expect(um.redo()).not.toBeNull();
    expect(um.undoStack.at(-1)!.meta.get(DETACH_META)).toEqual(rec);
  });

  it("gives the same size on a peer that receives the step", () => {
    const t = canvas(), b = cloneDoc(t.d, 2), um = createUndoManager(b, U);
    moveBy(b, [t.x], 500, 0, U);
    pull(t.d, b);
    moveBy(t.d, [t.z], 1000, 0, A);
    pull(b, t.d);
    expect(width(b, t.g)).toBe(1836);
    expect(um.undo()).not.toBeNull();
    const step = delta(b, t.d);
    Y.applyUpdate(t.d, step);
    expect(width(t.d, t.g)).toBe(2336);
    expect(width(b, t.g)).toBe(2336);
  });
});

describe("groupIsFit and refitGroups", () => {
  it("tells an exact fit from a box that is larger, smaller or scaled, and reads an overlay in place of the canvas", () => {
    const t = canvas();
    expect(groupIsFit(t.d, t.g)).toBe(true);
    expect(groupIsFit(t.d, "missing")).toBe(true);
    const over = (id: string, k: string, v: unknown) => new Map([[id, new Map([[k, v]])]]);
    expect(groupIsFit(t.d, t.g, undefined, over(t.x, "left", -500))).toBe(false);
    expect(groupIsFit(t.d, t.g, undefined, over(t.x, "left", 0))).toBe(true);
    const three = canvas([0, 500, 1000]);
    setGroup(three.d, [three.ids[2]!], three.g, A);
    expect(groupIsFit(three.d, three.g, undefined, over(three.z, "left", 600))).toBe(true); // a middle member inside the fit
    expect(groupIsFit(three.d, three.g, undefined, over(three.z, "top", 900))).toBe(false);
    expect(groupIsFit(t.d, t.g, undefined, over(t.g, "width", 50))).toBe(false);
    for (const [k, v] of [["width", 2000], ["width", 50], ["scaleX", 2]] as const) {
      const d = cloneDoc(t.d, 3);
      d.transact(() => (d.getMap("sections").get(t.g) as Y.Map<unknown>).set(k, v), A);
      expect(groupIsFit(d, t.g), `${k} ${v}`).toBe(false);
    }
    const empty = createSection(t.d, { left: 0, top: 0, width: 10, height: 10, name: "E" }, A);
    expect(groupIsFit(t.d, empty)).toBe(true);
  });

  it("fits auto-fit groups exactly, shrinking a box that is too large, in one transaction, and skips the others", () => {
    const t = canvas(), d = t.d, sent: unknown[] = [];
    setBounds(d, t.g, { width: 5000 }, A);
    const locked = groupNodes(d, [ops.placeItem(d, { itemId: "l", itemKind: "image", x: 0, y: 4000 }, A)], "L", A);
    setBounds(d, locked, { width: 9000 }, A);
    setLocked(d, [locked], true, A);
    const off = createSection(d, { left: 0, top: 9000, width: 7000, height: 400, name: "Off" }, A);
    setGroup(d, [ops.placeItem(d, { itemId: "o", itemKind: "image", x: 0, y: 9000 }, A)], off, A);
    d.on("update", (_u: Uint8Array, origin: unknown) => sent.push(origin));
    expect(refitGroups(d, "server", [t.g, locked, off, "missing", t.g])).toEqual([t.g]);
    expect(sent).toEqual(["server"]);
    expect(width(d, t.g)).toBe(1336);
    expect(groupIsFit(d, t.g)).toBe(true);
    expect(width(d, locked)).toBe(9000);
    expect(width(d, off)).toBe(7000);
    expect(refitGroups(d, "server", [t.g])).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(() => refitGroups(d, "nobody" as never, [t.g])).toThrow(/invalid origin/);
  });

  it("fits every group it is given in the same transaction", () => {
    const t = canvas(), d = t.d, sent: unknown[] = [];
    const second = groupNodes(d, [ops.placeItem(d, { itemId: "s", itemKind: "image", x: 0, y: 4000 }, A)], "S", A);
    setBounds(d, t.g, { width: 5000 }, A);
    setBounds(d, second, { width: 50 }, A);
    d.on("update", (_u: Uint8Array, origin: unknown) => sent.push(origin));
    expect(refitGroups(d, "server", [t.g, second])).toEqual([t.g, second]);
    expect(sent).toEqual(["server"]);
    expect([width(d, t.g), width(d, second)]).toEqual([1336, 336]);
    expect([groupIsFit(d, t.g), groupIsFit(d, second)]).toEqual([true, true]);
  });
});

describe("setGroupBox", () => {
  it("sets the box keys that differ in one transaction, and leaves other keys, locked groups and repeats alone", () => {
    const t = canvas(), d = t.d, sent: unknown[] = [], s = () => d.getMap("sections").get(t.g) as Y.Map<unknown>;
    const name = s().get("name"), before = { left: s().get("left"), top: s().get("top") };
    d.on("update", (_u: Uint8Array, origin: unknown) => sent.push(origin));
    const values = new Map<string, unknown>([["width", 1300], ["height", s().get("height")], ["name", "Renamed"], ["angle", 45], ["scaleX", Number.NaN], ["top", "9"]]);
    expect(setGroupBox(d, "server", t.g, values)).toEqual(["width"]);
    expect(sent).toEqual(["server"]);
    expect([s().get("width"), s().get("name"), s().get("angle"), s().get("scaleX"), s().get("left"), s().get("top")]).toEqual([1300, name, 0, 1, before.left, before.top]);
    expect(setGroupBox(d, "server", t.g, values)).toEqual([]);
    expect(setGroupBox(d, "server", "missing", values)).toEqual([]);
    setLocked(d, [t.g], true, A);
    expect(setGroupBox(d, "server", t.g, new Map([["width", 50]]))).toEqual([]);
    expect(width(d, t.g)).toBe(1300);
    expect(sent).toHaveLength(2); // the lock's own update
    expect(() => setGroupBox(d, "nobody" as never, t.g, values)).toThrow(/invalid origin/);
  });
});
