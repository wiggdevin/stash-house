/**
 * C2 review WARN 3: detach a palette, explode the card again and sync both tabs. A deletes the old loose copy; before B
 * sees that, both tabs detach the recreated attachment. The copy id used to be the first free slot from the part id,
 * so A reused slot 0 and B took slot 1, and two copies survived. It now comes from the attachment being removed.
 */
import { expect, it } from "vitest";
import * as Y from "yjs";
import { createCanvasDoc, LOCAL, ops, partsOf } from "../src/index.ts";

const kit = { itemId: "sample-kit", itemKind: "design-kit" as const, x: 0, y: 0, parts: ["palette"] };
const palette = { palette: [{ name: "Ink", hex: "#111111", role: null, usage: null }] };
const pull = (to: Y.Doc, from: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), "peer");
const sync = (a: Y.Doc, b: Y.Doc) => {
  pull(b, a);
  pull(a, b);
};
const detached = (doc: Y.Doc) => ops.listItemNodes(doc).filter((n) => n.detachedFrom);

it.each([
  [1, 2],
  [2, 1],
])("a re-exploded part detached in two tabs while one deletes the old copy ends with one new copy (A=%i, B=%i)", (ca, cb) => {
  const a = createCanvasDoc();
  a.clientID = ca;
  const parent = ops.placeItem(a, kit, LOCAL);
  const [first] = ops.explode(a, parent, LOCAL);
  const oldCopy = ops.detach(a, first!, LOCAL, palette);
  const [again] = ops.explode(a, parent, LOCAL);
  const b = new Y.Doc();
  b.clientID = cb;
  pull(b, a);
  ops.deleteNodes(a, [oldCopy], LOCAL);
  const ia = ops.detach(a, again!, LOCAL, palette);
  const ib = ops.detach(b, again!, LOCAL, palette);
  sync(a, b);
  expect(ia).toBe(ib);
  for (const d of [a, b]) {
    expect(detached(d).map((n) => n.id)).toEqual([ia]);
    expect(partsOf(d, parent)).toHaveLength(0);
  }
});
