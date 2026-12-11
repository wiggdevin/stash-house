/**
 * Canvas audit B04: Explode on the same card in two tabs at once. Each tab sees no attached parts and writes its own
 * set; after the merge each part must appear once. A detached part stays independent of a later Explode.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCanvasDoc, ops, partsOf, slotNodeId } from "../src/index.ts";
import { remove } from "../src/ops.ts";

const kit = (doc: Y.Doc) =>
  ops.placeItem(
    doc,
    { itemId: "refero-style-linear", itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette", "prompt", "assets[0]"] },
    "local-user",
  );
const sync = (a: Y.Doc, b: Y.Doc) => {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
};

describe("B04 explode in two tabs at once", () => {
  it("leaves one attached node per part after the merge", () => {
    const a = createCanvasDoc();
    const k = kit(a);
    const b = new Y.Doc();
    sync(a, b);
    ops.explode(a, k, "local-user");
    ops.explode(b, k, "local-user");
    sync(a, b);
    expect(partsOf(a, k).map((n) => n.part)).toEqual(["palette", "prompt", "assets[0]"]);
    expect(ops.listItemNodes(a)).toHaveLength(4);
    expect(ops.listItemNodes(b).map((n) => n.id).sort()).toEqual(ops.listItemNodes(a).map((n) => n.id).sort());
  });

  it("keeps a detached part when the card is exploded again", () => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    const [first, ...rest] = ops.explode(doc, k, "local-user");
    // The detached copy lives under a new id (canvas audit B04 review): the part's id is Explode's stable one.
    const palette = ops.detach(doc, first!, "local-user");
    ops.moveNodes(doc, [palette], 500, 0, "local-user");
    const left = ops.listItemNodes(doc).find((n) => n.id === palette)!.left;
    // With no attached parts left, Explode makes a fresh set; the detached copy is not one of them.
    remove(doc, rest, "local-user");
    const again = ops.explode(doc, k, "local-user");
    expect(again).not.toContain(palette);
    expect(ops.listItemNodes(doc).find((n) => n.id === palette)).toMatchObject({ detachedFrom: k, parentId: null, left });
    expect(partsOf(doc, k).map((n) => n.part)).toEqual(["palette", "prompt", "assets[0]"]);
    expect(ops.listItemNodes(doc)).toHaveLength(5);
  });
});

describe("B04 explode in two tabs while one has a detached copy (review BLOCK)", () => {
  // Tab A explodes, detaches and moves the palette, deletes the prompt part and explodes again; tab B explodes the
  // same kit before it hears of any of that. Both client-id orders, because Yjs picks a key's winner by client id.
  it.each([
    [1, 2],
    [2, 1],
  ])("keeps the detached palette and one attached part per name (A=%i, B=%i)", (ca, cb) => {
    const a = createCanvasDoc();
    a.clientID = ca;
    const k = ops.placeItem(a, { itemId: "refero-style-linear", itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette", "prompt"] }, "local-user");
    const b = new Y.Doc();
    b.clientID = cb;
    sync(a, b);
    const [palette, prompt] = ops.explode(a, k, "local-user");
    const detached = ops.detach(a, palette!, "local-user");
    ops.moveNodes(a, [detached], 500, 0, "local-user");
    const left = ops.listItemNodes(a).find((n) => n.id === detached)!.left;
    remove(a, [prompt!], "local-user");
    ops.explode(a, k, "local-user");
    ops.explode(b, k, "local-user");
    sync(a, b);
    const nodes = ops.listItemNodes(a);
    expect(nodes.find((n) => n.id === detached)).toMatchObject({ detachedFrom: k, parentId: null, part: "palette", left });
    const attached = partsOf(a, k).map((n) => n.part).sort();
    expect(new Set(attached).size).toBe(attached.length);
    expect(attached).toEqual(["palette", "prompt"]);
    expect(ops.listItemNodes(b)).toEqual(nodes);
  });
});

describe("B04 a node already under a part's stable id (review follow-up)", () => {
  it("is never overwritten by Explode: a detached copy kept from an earlier build of this branch survives", () => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    ops.explode(doc, k, "local-user");
    const slot = slotNodeId(k, "part:palette");
    // The earlier C1 build detached in place: the copy kept the stable id.
    const old = doc.getMap("artboards").get(slot) as Y.Map<unknown>;
    doc.transact(() => {
      old.set("parentId", null);
      old.set("detachedFrom", k);
      old.set("left", 900);
    });
    remove(doc, partsOf(doc, k).map((p) => p.id), "local-user");
    const ids = ops.explode(doc, k, "local-user");
    const kept = ops.listItemNodes(doc).find((n) => n.id === slot);
    expect(kept).toMatchObject({ detachedFrom: k, parentId: null, part: "palette", left: 900 });
    expect(ids).not.toContain(slot);
    expect(partsOf(doc, k).map((n) => n.part)).toEqual(["palette", "prompt", "assets[0]"]);
  });
});
