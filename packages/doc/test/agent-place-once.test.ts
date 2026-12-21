import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  agentEditRefusal, agentPlaceItem, agentPlaceItemOnce, createCanvasDoc, createSection, obstacles, placeItem,
  slotNodeId, updateProblem,
} from "../src/index.ts";
import { art, arts, cloneDoc, delta, gateOf, recorder, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const input = { itemId: "img-1", itemKind: "image" as const, cache: { title: "One", width: 1600, height: 900 } };
const overlaps = (doc: Y.Doc, id: string) => {
  const boxes = obstacles(doc), me = boxes.find((b) => b.id === id)!;
  return boxes.some((b) => b.id !== id && b.left < me.left + me.width && b.left + b.width > me.left && b.top < me.top + me.height && b.top + b.height > me.top);
};

describe("agentPlaceItemOnce", () => {
  it("places once under the given id with createdBy, and a retry changes nothing", () => {
    const doc = createCanvasDoc(), id = slotNodeId("run-1", `img-1\u0000null`, 0), origins = recorder(doc);
    let updates = 0;
    doc.on("update", () => { updates++; });
    expect(gateOf(doc, (d) => void agentPlaceItemOnce(d, id, { ...input, x: 100, y: 200 }, A))).toBeNull();
    expect(agentPlaceItemOnce(doc, id, { ...input, x: 100, y: 200 }, A)).toEqual({ id, written: true });
    expect(art(doc, id)).toMatchObject({ id, itemId: "img-1", left: 100, top: 200, createdBy: A, type: "item" });
    expect(agentEditRefusal(doc, id, A, [])).toBeNull();
    expect(origins).toEqual([A]);
    expect(updates).toBe(1);
    expect(agentPlaceItemOnce(doc, id, { ...input, itemId: "img-2", x: 900, y: 900 }, A)).toEqual({ id, written: false });
    expect(art(doc, id)).toMatchObject({ itemId: "img-1", left: 100, top: 200 });
    expect(updates).toBe(1);
    expect(valid(doc)).toBeNull();
  });

  it("finds a free spot like agentPlaceItem when x and y are not both given", () => {
    const doc = createCanvasDoc();
    placeItem(doc, { itemId: "taken", itemKind: "image", x: 0, y: 0, width: 400, height: 400 }, U);
    const twin = cloneDoc(doc, 9);
    const { id } = agentPlaceItemOnce(doc, "place-1", { ...input, x: 0 }, A);
    expect(overlaps(doc, id)).toBe(false);
    const other = agentPlaceItem(twin, { ...input, x: 0 }, A);
    expect([art(doc, id)!.left, art(doc, id)!.top]).toEqual([art(twin, other)!.left, art(twin, other)!.top]);
  });

  it("does not write over a group that holds the id", () => {
    const doc = createCanvasDoc(), sid = createSection(doc, { left: 0, top: 0, name: "G" }, U);
    expect(agentPlaceItemOnce(doc, sid, { ...input, x: 0, y: 0 }, A)).toEqual({ id: sid, written: false });
    expect(arts(doc).has(sid)).toBe(false);
  });

  it("refuses a bad id or origin and writes nothing", () => {
    const doc = createCanvasDoc();
    let updates = 0;
    doc.on("update", () => { updates++; });
    for (const bad of ["", "has space", "x".repeat(101), "slash/id", 7 as never]) {
      expect(() => agentPlaceItemOnce(doc, bad, { ...input, x: 0, y: 0 }, A)).toThrow(/bad node id/);
    }
    expect(() => agentPlaceItemOnce(doc, "ok-id", { ...input, x: 0, y: 0 }, "nobody" as never)).toThrow(/invalid origin/);
    expect(updates).toBe(0);
  });

  it("two peers placing the same id converge to one node", () => {
    const base = createCanvasDoc(), id = slotNodeId("run-2", "img-1\u0000null", 0);
    for (const [ia, ib] of [[10, 20], [20, 10]] as const) {
      const a = cloneDoc(base, ia), b = cloneDoc(base, ib);
      agentPlaceItemOnce(a, id, { ...input, x: 0, y: 0 }, A);
      agentPlaceItemOnce(b, id, { ...input, x: 0, y: 0 }, A);
      const ua = delta(a, base), ub = delta(b, base);
      const finals = [[ua, ub], [ub, ua]].map((order) => {
        const s = cloneDoc(base, 1);
        for (const u of order) { expect(updateProblem(s, u)).toBeNull(); Y.applyUpdate(s, u); }
        expect([...arts(s).keys()]).toEqual([id]);
        expect(valid(s)).toBeNull();
        return JSON.stringify(arts(s).toJSON());
      });
      expect(finals[0]).toBe(finals[1]);
      expect(agentPlaceItemOnce(cloneDoc(base, 3), id, { ...input, x: 0, y: 0 }, A).written).toBe(true);
    }
  });
});
