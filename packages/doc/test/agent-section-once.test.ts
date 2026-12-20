import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addText, agentEnsureSectionOnce, agentPlaceItemOnce, createCanvasDoc, createFrame, createSection, placeItem, remove,
  renameGroup, sectionOnceProblem, setLocked, slotNodeId, updateProblem,
} from "../src/index.ts";
import { fitBox, groupExtent, parentIndex } from "../src/group-bounds.ts";
import { art, arts, cloneDoc, delta, gateOf, recorder, secs, U, valid } from "./helpers.ts";

const A = "agent:owner" as const;
const B = "agent:other" as const;
const img = (itemId: string) => ({ itemId, itemKind: "image" as const, cache: { title: itemId, width: 800, height: 600 } });
const sectionId = (scope: string, name: string) => slotNodeId(scope, `section\u0000${name}`, 0);
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };

describe("agentEnsureSectionOnce", () => {
  it("creates an auto-fit group under the given id, stamped with the origin, in one transaction", () => {
    const doc = createCanvasDoc();
    const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, A);
    const b = placeItem(doc, { itemId: "b", itemKind: "image", x: 700, y: 0 }, A);
    const id = sectionId("op-1", "Refs"), origins = recorder(doc);
    expect(gateOf(doc, (d) => void agentEnsureSectionOnce(d, id, { name: " Refs ", nodeIds: [a, b] }, A))).toBeNull();
    expect(agentEnsureSectionOnce(doc, id, { name: " Refs ", nodeIds: [a, b, a] }, A)).toEqual({ id, status: "created", added: [a, b] });
    expect(origins).toEqual([A]);
    expect(secs(doc).get(id)!.toJSON()).toMatchObject({ id, type: "section", name: "Refs", autoFitEnabled: true, createdBy: A, parentId: null, locked: false });
    for (const m of [a, b]) expect(art(doc, m)?.parentId).toBe(id);
    const s = secs(doc).get(id)!.toJSON();
    expect({ left: s.left, top: s.top, width: s.width, height: s.height }).toEqual(fitBox(groupExtent(doc, id, parentIndex(doc))!));
    expect(valid(doc)).toBeNull();
  });

  it("joins new members on a retry, ignores a rename by the person, and writes nothing when there is nothing new", () => {
    const doc = createCanvasDoc();
    const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, A);
    const b = placeItem(doc, { itemId: "b", itemKind: "image", x: 700, y: 0 }, A);
    const id = sectionId("op-2", "Refs");
    agentEnsureSectionOnce(doc, id, { name: "Refs", nodeIds: [a] }, A);
    renameGroup(doc, id, "Renamed by Devin", U);
    expect(agentEnsureSectionOnce(doc, id, { name: "Refs", nodeIds: [a, b] }, A)).toEqual({ id, status: "joined", added: [b] });
    expect(art(doc, b)?.parentId).toBe(id);
    expect(secs(doc).get(id)!.get("name")).toBe("Renamed by Devin");
    const n = updates(doc);
    expect(agentEnsureSectionOnce(doc, id, { name: "Refs", nodeIds: [a, b] }, A)).toEqual({ id, status: "joined", added: [] });
    expect(agentEnsureSectionOnce(doc, id, { name: "Refs", nodeIds: [] }, A)).toEqual({ id, status: "joined", added: [] });
    expect(n()).toBe(0);
  });

  it("refuses anything else at the id before writing, and the pure check names the same reason", () => {
    const doc = createCanvasDoc();
    const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, A);
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0 }, A);
    const layer = addText(doc, { frameId: frame, text: "x", width: 50, height: 20 }, A);
    const others = sectionId("op-3", "Theirs"), locked = sectionId("op-3", "Locked"), deleted = sectionId("op-3", "Gone");
    agentEnsureSectionOnce(doc, others, { name: "Theirs", nodeIds: [placeItem(doc, { itemId: "o", itemKind: "image", x: 9000, y: 0 }, B)] }, B);
    agentEnsureSectionOnce(doc, locked, { name: "Locked", nodeIds: [placeItem(doc, { itemId: "l", itemKind: "image", x: 12000, y: 0 }, A)] }, A);
    setLocked(doc, [locked], true, U);
    agentEnsureSectionOnce(doc, deleted, { name: "Gone", nodeIds: [placeItem(doc, { itemId: "g", itemKind: "image", x: 15000, y: 0 }, A)] }, A);
    remove(doc, [deleted], U);
    const n = updates(doc);
    const cases: [string, unknown[], RegExp][] = [
      [a, [a], /taken by a node that is not a group/],
      [others, [a], /made by someone else/],
      [locked, [a], /is locked/],
      [deleted, [a], /was deleted/],
      ["bad id", [a], /bad group id/],
      [sectionId("op-3", "Empty"), [], /no nodes given/],
      [sectionId("op-3", "Layer"), [layer], /frame layer/],
      [sectionId("op-3", "Missing"), ["nope"], /not found/],
    ];
    for (const [id, nodeIds, why] of cases) {
      expect(() => agentEnsureSectionOnce(doc, id, { name: "X", nodeIds: nodeIds as string[] }, A)).toThrow(why);
      if (nodeIds.length === 1 && nodeIds[0] === a) expect(sectionOnceProblem(doc, id, A)).toMatch(why);
    }
    expect(() => agentEnsureSectionOnce(doc, sectionId("op-3", "Blank"), { name: "  ", nodeIds: [a] }, A)).toThrow(/cannot be empty/);
    expect(sectionOnceProblem(doc, sectionId("op-3", "Fresh"), A)).toBeNull();
    expect(sectionOnceProblem(doc, others, B)).toBeNull();
    expect(n()).toBe(0);
    expect(art(doc, a)?.parentId).toBeNull();
  });

  it("works inside a caller's transaction as one update", () => {
    const doc = createCanvasDoc(), n = updates(doc), id = sectionId("op-4", "Batch");
    const out = doc.transact(() => {
      const p = agentPlaceItemOnce(doc, slotNodeId("op-4", "a\u0000null", 0), { ...img("a"), x: 0, y: 0 }, A);
      const q = agentPlaceItemOnce(doc, slotNodeId("op-4", "b\u0000null", 0), { ...img("b"), x: 900, y: 0 }, A);
      return agentEnsureSectionOnce(doc, id, { name: "Batch", nodeIds: [p.id, q.id] }, A);
    }, A);
    expect(out.status).toBe("created");
    expect(n()).toBe(1);
  });

  it("two peers with the same operation converge on one group holding every member, in both orders", () => {
    const base = createCanvasDoc();
    createSection(base, { left: 20000, top: 0, name: "Unrelated" }, U);
    const id = sectionId("op-5", "Refs"), slots = ["a", "b", "c"].map((k) => slotNodeId("op-5", `${k}\u0000null`, 0));
    const run = (d: Y.Doc) => d.transact(() => {
      slots.forEach((slot, i) => agentPlaceItemOnce(d, slot, { ...img(`item-${i}`), x: i * 900, y: 0 }, A));
      return agentEnsureSectionOnce(d, id, { name: "Refs", nodeIds: slots }, A);
    }, A);
    const finals: string[] = [];
    for (const [ia, ib] of [[10, 20], [20, 10]] as const) {
      const a = cloneDoc(base, ia), b = cloneDoc(base, ib);
      expect(run(a).status).toBe("created");
      expect(run(b).status).toBe("created");
      const ua = delta(a, base), ub = delta(b, base);
      for (const order of [[ua, ub], [ub, ua]]) {
        const s = cloneDoc(base, 1);
        for (const u of order) { expect(updateProblem(s, u)).toBeNull(); Y.applyUpdate(s, u); }
        expect([...secs(s).keys()].filter((k) => k === id)).toEqual([id]);
        expect(secs(s).size).toBe(2);
        for (const slot of slots) expect(art(s, slot)?.parentId).toBe(id);
        expect([...arts(s).keys()].sort()).toEqual([...slots].sort());
        expect(valid(s)).toBeNull();
        expect(agentEnsureSectionOnce(s, id, { name: "Refs", nodeIds: slots }, A)).toEqual({ id, status: "joined", added: [] });
        finals.push(JSON.stringify({ a: arts(s).toJSON(), s: secs(s).toJSON() }));
      }
    }
    expect(new Set(finals).size).toBe(1);
  });
});
