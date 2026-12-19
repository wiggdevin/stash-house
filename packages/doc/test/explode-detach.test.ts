import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { PART_SNAPSHOT_SWATCHES_MAX, PART_SNAPSHOT_TEXT_MAX } from "@stash/schema";
import {
  createCanvasDoc, createUndoManager, duplicate, LOCAL, membershipUndoProblem, ops, partsOf,
  remove, slotNodeId, updateProblem,
} from "../src/index.ts";
import { arts, cloneDoc, detached, pull, sync, U } from "./helpers.ts";

const kitInput = { itemId: "sample-kit", itemKind: "design-kit" as const, x: 0, y: 0, width: 320, height: 240, parts: ["palette", "prompt", "assets[0]"] };
const swatch = (hex = "#111111") => ({ name: "Ink", hex, role: null, usage: null });
const resolveKit = (id: string) => ({ id, kind: "design-kit" as const });

describe("concurrent explode & detach", () => {
  it("two tabs exploding at once converge to one attached node per part", () => {
    const a = createCanvasDoc(), k = ops.placeItem(a, kitInput, U), b = cloneDoc(a);
    ops.explode(a, k, U); ops.explode(b, k, U);
    sync(a, b);
    expect(partsOf(a, k).map((n) => n.part)).toEqual(["palette", "prompt", "assets[0]"]);
    expect(ops.listItemNodes(a)).toHaveLength(4);
    expect(ops.listItemNodes(b).map((n) => n.id).sort()).toEqual(ops.listItemNodes(a).map((n) => n.id).sort());
  });
  it("keeps a detached copy (and legacy in-place detached slot) when re-exploded", () => {
    const doc = createCanvasDoc(), k = ops.placeItem(doc, kitInput, U);
    const [first, ...rest] = ops.explode(doc, k, U);
    const pal = ops.detach(doc, first!, U);
    ops.moveNodes(doc, [pal], 500, 0, U);
    const left = ops.listItemNodes(doc).find((n) => n.id === pal)!.left;
    remove(doc, rest, U);
    const again = ops.explode(doc, k, U);
    expect(again).not.toContain(pal);
    expect(ops.listItemNodes(doc).find((n) => n.id === pal)).toMatchObject({ detachedFrom: k, parentId: null, left });
    expect(partsOf(doc, k).map((n) => n.part)).toEqual(["palette", "prompt", "assets[0]"]);
    expect(ops.listItemNodes(doc)).toHaveLength(5);
    const d2 = createCanvasDoc(), k2 = ops.placeItem(d2, kitInput, U);
    ops.explode(d2, k2, U);
    const slot = slotNodeId(k2, "part:palette");
    d2.transact(() => { const m = arts(d2).get(slot)!; m.set("parentId", null); m.set("detachedFrom", k2); m.set("left", 900); });
    remove(d2, partsOf(d2, k2).map((p) => p.id), U);
    const ids = ops.explode(d2, k2, U);
    expect(ids).not.toContain(slot);
    expect(ops.listItemNodes(d2).find((n) => n.id === slot)).toMatchObject({ detachedFrom: k2, parentId: null, part: "palette", left: 900 });
    expect(partsOf(d2, k2).map((n) => n.part)).toEqual(["palette", "prompt", "assets[0]"]);
  });
  it.each([[1, 2], [2, 1]])("concurrent explode + detach across two tabs keeps detached copy & one part per name (A=%i, B=%i)", (ca, cb) => {
    const a = createCanvasDoc(); a.clientID = ca;
    const k = ops.placeItem(a, { ...kitInput, parts: ["palette", "prompt"] }, U);
    const b = cloneDoc(a, cb);
    const [pal, prompt] = ops.explode(a, k, U);
    const det = ops.detach(a, pal!, U);
    ops.moveNodes(a, [det], 500, 0, U);
    const left = ops.listItemNodes(a).find((n) => n.id === det)!.left;
    remove(a, [prompt!], U);
    ops.explode(a, k, U);
    ops.explode(b, k, U);
    sync(a, b);
    expect(ops.listItemNodes(a).find((n) => n.id === det)).toMatchObject({ detachedFrom: k, parentId: null, part: "palette", left });
    expect(partsOf(a, k).map((n) => n.part).sort()).toEqual(["palette", "prompt"]);
    expect(ops.listItemNodes(b)).toEqual(ops.listItemNodes(a));
  });
  it.each([[1, 2], [2, 1]])("concurrent detach (initial & re-exploded with old copy deleted) yields one copy (A=%i, B=%i)", (ca, cb) => {
    const a = createCanvasDoc(); a.clientID = ca;
    const k = ops.placeItem(a, kitInput, U), [pal] = ops.explode(a, k, U), b = cloneDoc(a, cb);
    const ia = ops.detach(a, pal!, U, { palette: [swatch()] });
    const ib = ops.detach(b, pal!, U, { palette: [swatch()] });
    sync(a, b);
    expect(ia).toBe(ib);
    for (const d of [a, b]) {
      expect(detached(d).map((n) => n.id)).toEqual([ia]);
      expect(partsOf(d, k).map((n) => n.part)).toEqual(["prompt", "assets[0]"]);
    }
    const a2 = createCanvasDoc(); a2.clientID = ca;
    const p2 = ops.placeItem(a2, { ...kitInput, parts: ["palette"] }, U);
    const oldCopy = ops.detach(a2, ops.explode(a2, p2, U)[0]!, U, { palette: [swatch()] });
    const [again] = ops.explode(a2, p2, U);
    const b2 = cloneDoc(a2, cb);
    ops.deleteNodes(a2, [oldCopy], U);
    const ja = ops.detach(a2, again!, U, { palette: [swatch()] });
    const jb = ops.detach(b2, again!, U, { palette: [swatch()] });
    sync(a2, b2);
    expect(ja).toBe(jb);
    for (const d of [a2, b2]) { expect(detached(d).map((n) => n.id)).toEqual([ja]); expect(partsOf(d, p2)).toHaveLength(0); }
  });
  it("re-exploding and detaching a second time in one tab yields a second copy", () => {
    const doc = createCanvasDoc(), k = ops.placeItem(doc, kitInput, U);
    const [pal, ...rest] = ops.explode(doc, k, U), first = ops.detach(doc, pal!, U);
    remove(doc, rest, U);
    const second = ops.detach(doc, ops.explode(doc, k, U)[0]!, U);
    expect(second).not.toBe(first);
    expect(detached(doc).map((n) => n.id).sort()).toEqual([first, second].sort());
  });
});

describe("detach undo/redo guard", () => {
  const step = (doc: Y.Doc, um: Y.UndoManager, dir: "undo" | "redo") => {
    const problem = membershipUndoProblem(doc, um, dir, { resolveItem: resolveKit });
    if (!problem) (dir === "undo" ? um.undo() : um.redo());
    return problem;
  };
  it.each([[1, 2], [2, 1]])("never loses a concurrently detached part across undo/redo (A=%i, B=%i)", (ca, cb) => {
    const a = createCanvasDoc(); a.clientID = ca;
    const parent = ops.placeItem(a, { ...kitInput, parts: ["palette"] }, U), [part] = ops.explode(a, parent, U);
    const b = cloneDoc(a, cb), ua = createUndoManager(a, U), ub = createUndoManager(b, U);
    ops.detach(a, part!, U, { palette: [swatch("#111111")] });
    ops.detach(b, part!, U, { palette: [swatch("#222222")] });
    const count = (d: Y.Doc) => [partsOf(d, parent).length, detached(d).length] as const;
    const holds = () => {
      sync(a, b, "peer");
      for (const d of [a, b]) { const [att, cop] = count(d); expect(att === 1 ? cop === 0 : att === 0 && cop >= 1).toBe(true); }
    };
    holds();
    const loser = (arts(a).get(detached(a)[0]!.id) as unknown as { _item: { id: { client: number } } })._item.id.client === ca ? b : a;
    const [lu, wu, w] = loser === a ? [ua, ub, b] : [ub, ua, a];
    expect(step(loser, lu, "undo")).toMatch(/someone else detached this part/);
    holds();
    step(loser, lu, "redo"); holds();
    expect(step(w, wu, "undo")).toBeNull(); holds(); expect(count(a)).toEqual([1, 0]);
    step(w, wu, "redo"); holds(); expect(count(a)).toEqual([0, 1]);
  });
  it("plain detach and copy delete undo/redo cleanly", () => {
    const doc = createCanvasDoc(), parent = ops.placeItem(doc, { ...kitInput, parts: ["palette"] }, U), [part] = ops.explode(doc, parent, U);
    const um = createUndoManager(doc, U);
    ops.detach(doc, part!, U, { palette: [swatch()] });
    expect(step(doc, um, "undo")).toBeNull(); expect(partsOf(doc, parent)).toHaveLength(1);
    expect(step(doc, um, "redo")).toBeNull(); expect(partsOf(doc, parent)).toHaveLength(0);
    um.stopCapturing();
    ops.deleteNodes(doc, [detached(doc)[0]!.id], U);
    expect(step(doc, um, "undo")).toBeNull();
    expect(step(doc, um, "redo")).toBeNull();
    expect(ops.listItemNodes(doc)).toHaveLength(1);
  });
});

describe("detached part snapshot bounds at sync gate", () => {
  const sw = swatch();
  function detachedWith(part: "palette" | "prompt", embedded: unknown) {
    const server = createCanvasDoc(), parent = ops.placeItem(server, { ...kitInput, parts: ["palette", "prompt"] }, U);
    const [pal, pr] = ops.explode(server, parent, U), peer = cloneDoc(server);
    const copy = ops.detach(peer, part === "palette" ? pal! : pr!, U, part === "palette" ? { palette: [sw] } : { prompt: "ok" });
    peer.transact(() => arts(peer).get(copy)!.set("embedded", embedded), U);
    return { server, peer, copy };
  }
  const check = (server: Y.Doc, peer: Y.Doc, resolveItem: (id: string) => { id: string; kind: "design-kit" } | null = resolveKit) =>
    updateProblem(server, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server)), { resolveItem });
  it.each([
    ["wrong-typed swatch", "palette", { palette: [{ hex: 42 }] }],
    ["extra key", "palette", { palette: [sw], script: "x" }],
    ["too many swatches", "palette", { palette: Array.from({ length: PART_SNAPSHOT_SWATCHES_MAX + 1 }, () => sw) }],
    ["prompt past cap", "prompt", { prompt: "x".repeat(PART_SNAPSHOT_TEXT_MAX + 1) }],
    ["empty prompt", "prompt", { prompt: "  " }],
  ] as const)("refuses %s", (_, part, embedded) => {
    const { server, peer } = detachedWith(part, embedded);
    expect(check(server, peer)).toMatch(/embedded is not a valid part snapshot/);
  });
  it.each([["palette", { palette: [sw] }], ["prompt", { prompt: "Short" }]] as const)("accepts valid %s and syncs duplicate after source deletion", (part, embedded) => {
    const { server, peer, copy } = detachedWith(part, embedded);
    expect(check(server, peer)).toBeNull();
    const s2 = cloneDoc(peer), [id] = duplicate(peer, [copy], U);
    expect(check(s2, peer, () => null)).toBeNull();
    pull(s2, peer);
    expect(ops.listItemNodes(s2).find((n) => n.id === id)).toMatchObject({ part, embedded, itemId: kitInput.itemId });
  });
  it.each([
    ["no snapshot", { embedded: null }],
    ["mismatched snapshot", { embedded: { prompt: "Text" } }],
    ["no detach marker", { detachedFrom: null }],
    ["unverified cover", { cache: { title: "Sample", width: 20, height: 20, cover: "/media/store/sample.png" } }],
    ["non-detachable kind", { itemKind: "image" }],
    ["different prior kind", { itemKind: "site-template" }],
    ["different prior part", { part: "prompt", embedded: { prompt: "Text" } }],
  ] as const)("refuses duplicated snapshot without source when mutated (%s)", (_, changes) => {
    const { peer, copy } = detachedWith("palette", { palette: [sw] });
    ops.deleteNodes(peer, [ops.listItemNodes(peer).find((n) => n.part === "prompt")!.id], U);
    const server = cloneDoc(peer), [id] = duplicate(peer, [copy], U);
    for (const [k, v] of Object.entries(changes)) arts(peer).get(id!)!.set(k, v);
    expect(check(server, peer, () => null)).toMatch(/item not found or wrong kind/);
  });
  it("refuses malformed detach op, retargeting/stripping unreadable snapshots, and allows moving legacy snapshots", () => {
    const doc = createCanvasDoc(), p = ops.placeItem(doc, kitInput, U), [pal] = ops.explode(doc, p, U);
    expect(() => ops.detach(doc, pal!, U, { palette: [{ hex: 42 }] })).toThrow();
    expect(detached(doc)).toHaveLength(0);
    const scoped = (id: string) => (id === kitInput.itemId ? resolveKit(id) : null);
    const { server, peer, copy } = detachedWith("palette", { palette: [sw] });
    pull(server, peer);
    arts(peer).get(copy)!.set("itemId", "unreadable");
    expect(check(server, peer, scoped)).toMatch(/item not found or wrong kind/);
    const r2 = detachedWith("palette", { palette: [sw] });
    pull(r2.server, r2.peer);
    const [d2] = duplicate(r2.peer, [r2.copy], U);
    arts(r2.peer).get(d2!)!.set("itemId", "unreadable");
    arts(r2.peer).get(d2!)!.set("detachedFrom", "absent");
    expect(check(r2.server, r2.peer, scoped)).toMatch(/item not found or wrong kind/);
    for (const field of ["detachedFrom", "embedded"] as const) {
      const r3 = detachedWith("palette", { palette: [sw] });
      pull(r3.server, r3.peer);
      const [id] = duplicate(r3.peer, [r3.copy], U);
      expect(check(r3.server, r3.peer, () => null)).toBeNull();
      pull(r3.server, r3.peer);
      arts(r3.peer).get(id!)!.set(field, null);
      expect(check(r3.server, r3.peer, () => null)).toMatch(/item not found or wrong kind/);
    }
    const r4 = detachedWith("palette", { palette: [{ hex: 42 }], legacy: true });
    const s4 = cloneDoc(r4.peer), mover = cloneDoc(s4);
    ops.moveNodes(mover, [r4.copy], 40, 0, LOCAL);
    expect(check(s4, mover)).toBeNull();
  });
});
