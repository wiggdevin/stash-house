/**
 * C2 item 6: two tabs detach the same exploded part at the same time. Each used to give its copy a fresh id, so the
 * merge kept two detached copies. The copy's id now comes from the part's own id, so both tabs write one key.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createCanvasDoc, ops, partsOf } from "../src/index.ts";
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
const detached = (doc: Y.Doc) => ops.listItemNodes(doc).filter((n) => n.detachedFrom);

describe("detach of one part in two tabs at once", () => {
  // Both client-id orders: Yjs picks a key's winner by client id.
  it.each([
    [1, 2],
    [2, 1],
  ])("ends with one detached copy (A=%i, B=%i)", (ca, cb) => {
    const a = createCanvasDoc();
    a.clientID = ca;
    const k = kit(a);
    const [palette] = ops.explode(a, k, "local-user");
    const b = new Y.Doc();
    b.clientID = cb;
    sync(a, b);
    const ia = ops.detach(a, palette!, "local-user", { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] });
    const ib = ops.detach(b, palette!, "local-user", { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] });
    sync(a, b);
    for (const d of [a, b]) {
      expect(detached(d)).toHaveLength(1);
      expect([ia, ib]).toContain(detached(d)[0]!.id);
      expect(partsOf(d, k).map((n) => n.part)).toEqual(["prompt", "assets[0]"]);
    }
    expect(ia).toBe(ib);
  });

  it("a part exploded again and detached again is a second copy", () => {
    const doc = createCanvasDoc();
    const k = kit(doc);
    const [palette, ...rest] = ops.explode(doc, k, "local-user");
    const first = ops.detach(doc, palette!, "local-user");
    remove(doc, rest, "local-user");
    const [again] = ops.explode(doc, k, "local-user");
    const second = ops.detach(doc, again!, "local-user");
    expect(second).not.toBe(first);
    expect(detached(doc).map((n) => n.id).sort()).toEqual([first, second].sort());
  });
});
