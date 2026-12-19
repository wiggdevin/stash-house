import { CanvasItemNodeSchema } from "@stash/schema";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addShape, agentCreateSection, agentPlaceItem, completeGeneration, createCanvasDoc, createFrame,
  createUndoManager, createdByOrigin, docInternals, duplicate, entityProblem, explode, getFrame,
  listItemNodes, moveBy, obstacles, ops, placeGenerationPlaceholder, placeItem, remove,
  removeOwnNodes, setGenerationStatus, setLocked, updateProblem,
} from "../src/index.ts";
import { arts, cloneDoc, recorder, U } from "./helpers.ts";

const A = "agent:chat" as const, B = "agent:other" as const;
const item = (c: string) => "u_" + c.repeat(32);
const job = (c: string) => "g_" + c.repeat(32);
const node = (doc: Y.Doc, id: string) => listItemNodes(doc).find((n) => n.id === id)!;
const hasOverlap = (doc: Y.Doc) => {
  const o = obstacles(doc);
  return o.some((a, i) => o.slice(i + 1).some((b) => a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top));
};

describe("agent-ops & seam", () => {
  it("agentPlaceItem & seam stamp createdBy in one tx, avoid overlaps, and stay outside human undo", () => {
    const doc = createCanvasDoc(), um = createUndoManager(doc);
    ops.placeItem(doc, { itemId: "lib-1", itemKind: "image", x: 0, y: 0, width: 300, height: 300 }, U);
    um.stopCapturing();
    const seen = recorder(doc);
    const id = agentPlaceItem(doc, { itemId: "lib-2", itemKind: "image", width: 300, height: 300 }, A);
    expect(seen).toEqual([A]);
    expect(node(doc, id).createdBy).toBe(A);
    expect(() => CanvasItemNodeSchema.parse(node(doc, id))).not.toThrow();
    expect(hasOverlap(doc)).toBe(false);
    um.undo();
    expect(listItemNodes(doc)).toHaveLength(1);
    expect(listItemNodes(doc)[0]!.id).toBe(id);
    expect(node(doc, agentPlaceItem(doc, { itemId: "lib-3", itemKind: "image", x: 500, y: -200 }, A))).toMatchObject({ left: 500, top: -200 });
    const seamId = docInternals.tx(doc, A, () => {
      const nid = ops.placeItem(doc, { itemId: item("a"), itemKind: "image", x: 1000, y: 0 }, A);
      docInternals.patch(doc, "artboards", nid, { createdBy: A, genJobId: job("b"), genStatus: "in_progress" });
      return nid;
    });
    expect(node(doc, seamId)).toMatchObject({ createdBy: A, genStatus: "in_progress" });
    docInternals.tx(doc, "server", () => docInternals.patch(doc, "artboards", seamId, { genJobId: undefined, genStatus: undefined }));
    expect(node(doc, seamId).genStatus).toBeUndefined();
    expect(node(doc, seamId).createdBy).toBe(A);
  });
  it("agentCreateSection wraps nodes, places free, and refuses unknown ids atomically", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100 }, U);
    const b = ops.placeItem(doc, { itemId: "y", itemKind: "image", x: 400, y: 0, width: 100, height: 100 }, U);
    const seen = recorder(doc);
    const s = agentCreateSection(doc, { name: "Moodboard", nodeIds: [a, b] }, A);
    expect(seen).toEqual([A]);
    expect(docInternals.get<Record<string, unknown>>(doc, "sections", s)).toMatchObject({ name: "Moodboard", createdBy: A, left: 200, top: 0 });
    expect([node(doc, a).parentId, node(doc, b).parentId]).toEqual([s, s]);
    expect(() => agentCreateSection(doc, { name: "S", nodeIds: ["nope"] }, A)).toThrow(/not found/);
    const d2 = createCanvasDoc();
    ops.placeItem(d2, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100 }, U);
    agentCreateSection(d2, { name: "Empty" }, A);
    expect(hasOverlap(d2)).toBe(false);
  });
  it("createdByOrigin & removeOwnNodes enforce ownership, locks, frame children and cascaded parts", () => {
    expect([createdByOrigin({ createdBy: A }, A), createdByOrigin({ createdBy: B }, A), createdByOrigin({}, A), createdByOrigin({ createdBy: null }, A)]).toEqual([true, false, false, false]);
    const doc = createCanvasDoc();
    const human = ops.placeItem(doc, { itemId: "h", itemKind: "image", x: 0, y: 0 }, U);
    const mine = agentPlaceItem(doc, { itemId: "m", itemKind: "image" }, A);
    const theirs = agentPlaceItem(doc, { itemId: "t", itemKind: "image" }, B);
    const locked = agentPlaceItem(doc, { itemId: "l", itemKind: "image" }, A);
    setLocked(doc, [locked], true, U);
    const sec = agentCreateSection(doc, { name: "S" }, A);
    const kit = placeItem(doc, { itemId: "bg-1", itemKind: "brand-guideline", x: 400, y: 0, parts: ["palette", "pages[0]"] }, A);
    docInternals.patch(doc, "artboards", kit, { createdBy: A });
    const parts = explode(doc, kit, A);
    expect(parts.every((p) => node(doc, p).createdBy === A)).toBe(true);
    const mixed = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 3000 }, A);
    addShape(doc, { frameId: mixed, shape: "rect", width: 10, height: 10 }, U);
    const lockedKid = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 3000 }, A);
    const lk = addShape(doc, { frameId: lockedKid, shape: "rect", width: 10, height: 10 }, A);
    setLocked(doc, [lk], true, U);
    const clean = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 6000, y: 3000 }, A);
    const kid = addShape(doc, { frameId: clean, shape: "rect", width: 10, height: 10 }, A);
    const out = removeOwnNodes(doc, [human, mine, theirs, locked, sec, kit, mixed, lockedKid, clean, "missing", mine], A);
    expect(out.removed.sort()).toEqual([mine, sec, kit, clean].sort());
    expect(out.refused.sort()).toEqual([human, theirs, locked, mixed, lockedKid, "missing"].sort());
    expect(out.cascaded.sort()).toEqual([...parts, kid].sort());
    expect(getFrame(doc, mixed)).not.toBeNull();
  });
  it("generation placeholder lifecycle, free placement, failure, lock, deleted no-op, duplicate strip & world bounds", () => {
    const doc = createCanvasDoc(), seen = recorder(doc);
    const id = placeGenerationPlaceholder(doc, { itemId: item("a"), jobId: job("1"), name: "Red square", width: 400, height: 400, x: 10, y: 20 }, A);
    setGenerationStatus(doc, job("1"), "in_progress", null, "server");
    expect(node(doc, id).genStatus).toBe("in_progress");
    expect(node(doc, id).genError).toBeUndefined();
    completeGeneration(doc, job("1"), { title: "Red square", cover: "/media/store/uploads/" + item("a") + ".png", width: 800, height: 400 }, "server");
    expect(seen).toEqual([A, "server", "server"]);
    expect(node(doc, id)).toMatchObject({ id, itemId: item("a"), left: 10, top: 20, width: 400, height: 200, createdBy: A });
    expect(node(doc, id).genJobId).toBeUndefined();
    docInternals.patch(doc, "artboards", id, { genStatus: "success", genError: "x" });
    const [dup] = duplicate(doc, [id], U);
    expect([node(doc, dup!).createdBy, node(doc, dup!).genJobId, node(doc, dup!).genStatus]).toEqual([undefined, undefined, undefined]);
    const ph2 = placeGenerationPlaceholder(doc, { itemId: item("b"), jobId: job("2"), name: "x", width: 300, height: 300, x: 10, y: 20 }, A);
    expect(duplicate(doc, [ph2], U)).toEqual([]);
    setGenerationStatus(doc, job("2"), "failure", "provider_error", "server");
    expect(node(doc, ph2)).toMatchObject({ genStatus: "failure", genError: "provider_error" });
    setLocked(doc, [ph2], true, U);
    completeGeneration(doc, job("2"), { title: "Result", cover: "/media/x.png", width: 100, height: 50 }, "server");
    expect(node(doc, ph2)).toMatchObject({ name: "x", width: 300, height: 300 });
    expect(node(doc, ph2).cache.cover).toBe("/media/x.png");
    const ph3 = placeGenerationPlaceholder(doc, { itemId: item("c"), jobId: job("3"), name: "x", width: 300, height: 300 }, A);
    remove(doc, [ph3], U);
    const afterDel = recorder(doc);
    setGenerationStatus(doc, job("3"), "in_progress", null, "server");
    completeGeneration(doc, job("3"), { title: "x", cover: null, width: 10, height: 10 }, "server");
    expect(afterDel).toEqual([]);
    expect(() => placeGenerationPlaceholder(doc, { itemId: item("d"), jobId: job("4"), name: "x", width: 1, height: 1 }, "evil" as never)).toThrow();
    // Stays inside section; clamps moveBy; updateProblem rejects NaN.
    const d2 = createCanvasDoc();
    agentCreateSection(d2, { name: "Ideas", x: 0, y: 0 }, A);
    const inSec = placeGenerationPlaceholder(d2, { itemId: item("e"), jobId: job("6"), name: "x", width: 300, height: 300, x: 100, y: 0 }, A);
    expect(node(d2, inSec)).toMatchObject({ left: 100, top: 0 });
    expect(() => moveBy(d2, [inSec], 1e300, 0, U)).toThrow(/within/);
    moveBy(d2, [inSec], 9e6, 0, U); moveBy(d2, [inSec], 9e6, 0, U);
    expect(node(d2, inSec).left).toBe(1e7);
    const server = createCanvasDoc(), peer = cloneDoc(server);
    const pId = agentPlaceItem(peer, { itemId: item("f"), itemKind: "image", width: 100, height: 100, x: 0, y: 0 }, A);
    const good = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server));
    expect(updateProblem(server, good)).toBeNull();
    Y.applyUpdate(server, good);
    const sv = Y.encodeStateVector(peer);
    arts(peer).get(pId)!.set("left", Number.NaN);
    expect(updateProblem(server, Y.encodeStateAsUpdate(peer, sv))).toMatch(/left/);
    expect(entityProblem("artboards", pId, { id: pId, type: "weird" })).toMatch(/type/);
  });
});
