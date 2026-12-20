import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addText, agentPlaceItem, createCanvasDoc, createFrame, docInternals, explode, groupNodes, moveBy, parseNodeRemovalInverse, placeItem,
  previewRestoreRemovedNodes, removeNodesAutonomously, restoreRemovedNodes, setBounds,
  type NodeRemovalInverse,
} from "../src/index.ts";
import { art, arts, cloneDoc, secs, U, valid } from "./helpers.ts";

// Regressions for the independent review of a1ec84c: a replay after a restore that put back a surviving member's own
// layer or part (#3), and a replay after a group was made at the restored item's id (#5).

const A = "agent:owner" as const;
const S = "server" as const;
const own = { ownerAutonomy: true } as const;
const canon = (v: unknown): string => JSON.stringify(v, (_k, x) =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x);
const nodesOf = (d: Y.Doc) => canon({ artboards: arts(d).toJSON(), sections: secs(d).toJSON() });
const reload = (d: Y.Doc) => { const r = createCanvasDoc(); Y.applyUpdate(r, Y.encodeStateAsUpdate(d)); return r; };
const json = (inv: NodeRemovalInverse) => parseNodeRemovalInverse(JSON.parse(JSON.stringify(inv)));
const updates = (d: Y.Doc) => { let n = 0; d.on("update", () => { n++; }); return () => n; };
const codes = (r: { conflicts?: { code: string; id: string }[] }) => (r.conflicts ?? []).map((x) => `${x.code}:${x.id}`).sort();
const ALREADY = { status: "already-restored", restored: [], reparented: [] };
const width = (d: Y.Doc, id: string) => secs(d).get(id)!.get("width") as number;

/** Preview and restore both refuse, with these conflicts among theirs, and neither writes to the document. */
function refusedWithoutWrites(doc: Y.Doc, inv: NodeRemovalInverse, want: string[]) {
  const before = nodesOf(doc), n = updates(doc);
  const preview = previewRestoreRemovedNodes(doc, inv), res = restoreRemovedNodes(doc, inv, S);
  expect([preview.status, res.status]).toEqual(["refused", "refused"]);
  for (const r of [preview, res]) expect(codes(r as never)).toEqual(expect.arrayContaining(want));
  expect(n()).toBe(0);
  expect(nodesOf(doc)).toBe(before);
}

describe("a1ec84c #3: a replay after the restore put back a surviving member's own layer or part", () => {
  type Kind = "frame layer at 5000" | "palette part at 1900";
  /** Group G of M (an item at 0) and a member whose layer or attached part lies far out, widening G. */
  function outlying(kind: Kind) {
    const doc = createCanvasDoc();
    const m = placeItem(doc, { itemId: "m", itemKind: "image", x: 0, y: 0 }, U);
    let member: string, child: string;
    if (kind === "frame layer at 5000") {
      member = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 600, y: 0 }, U);
      child = addText(doc, { frameId: member, text: "Far", width: 200, height: 50 }, U);
      setBounds(doc, child, { left: 5000 }, U);
    } else {
      member = agentPlaceItem(doc, { itemId: "kit-1", itemKind: "design-kit", parts: ["palette"], x: 600, y: 0 }, A);
      [child] = explode(doc, member, A) as [string];
      setBounds(doc, child, { left: 1900 }, U);
    }
    const g = groupNodes(doc, [m, member], "G", U);
    expect(art(doc, child)).toMatchObject({ parentId: member });
    expect(valid(doc)).toBeNull();
    return { doc, m, member, child, g };
  }
  const KINDS: Kind[] = ["frame layer at 5000", "palette part at 1900"];

  it.each(KINDS)("removing G with the %s, restoring on a reload and replaying the record answers already-restored", (kind) => {
    const t = outlying(kind), before = nodesOf(t.doc), wide = width(t.doc, t.g);
    const out = removeNodesAutonomously(t.doc, [t.g, t.child], A, own);
    expect([...out.removed].sort()).toEqual([t.g, t.child].sort());
    expect(out.inverse.unparented.map((u) => u.id).sort()).toEqual([t.m, t.member].sort());
    const inv = json(out.inverse), restored = reload(t.doc);
    expect(restoreRemovedNodes(restored, inv, S).status).toBe("restored");
    expect(nodesOf(restored)).toBe(before);
    expect(width(restored, t.g)).toBe(wide);
    expect(valid(restored)).toBeNull();
    // the retry an interrupted receipt makes, on the stored copy
    for (const d of [restored, reload(restored)]) {
      const n = updates(d);
      expect(previewRestoreRemovedNodes(d, inv)).toEqual({ status: "already-restored" });
      expect(restoreRemovedNodes(d, inv, S)).toEqual(ALREADY);
      expect(n()).toBe(0);
    }
  });

  it.each(KINDS)("with the %s back, a member a peer moved since the restore still refuses the replay (group-changed)", (kind) => {
    const t = outlying(kind);
    const inv = json(removeNodesAutonomously(t.doc, [t.g, t.child], A, own).inverse);
    expect(restoreRemovedNodes(t.doc, inv, S).status).toBe("restored");
    moveBy(t.doc, [t.m], -3000, 0, U);
    refusedWithoutWrites(reload(t.doc), inv, [`group-changed:${t.g}`]);
  });

  it.each(KINDS)("with the %s back, the restored layer or part a peer moved since refuses the replay (node-exists)", (kind) => {
    const t = outlying(kind);
    const inv = json(removeNodesAutonomously(t.doc, [t.g, t.child], A, own).inverse);
    expect(restoreRemovedNodes(t.doc, inv, S).status).toBe("restored");
    setBounds(t.doc, t.child, { left: 7000 }, U);
    refusedWithoutWrites(reload(t.doc), inv, [`node-exists:${t.child}`]);
  });
});

describe("a1ec84c #5: a group made at the id of a restored item", () => {
  const groupAt = (d: Y.Doc, id: string) =>
    docInternals.tx(d, U, () => docInternals.put(d, "sections", { ...docInternals.basePlaced(d, { id, name: "Other", left: 0, top: 0, width: 1, height: 1 }), type: "section" }));

  it("a peer's group merged at the item's id after its restore refuses the replay, also after a reload; without it the replay is already-restored", () => {
    const doc = createCanvasDoc();
    const x = agentPlaceItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, A);
    const peer = cloneDoc(doc, 71);
    const inv = json(removeNodesAutonomously(doc, [x], A, own).inverse);
    expect(restoreRemovedNodes(doc, inv, S).status).toBe("restored");
    const control = reload(doc);
    groupAt(peer, x); // made while the peer still saw the item, merged after the restore
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
    expect([arts(doc).has(x), secs(doc).has(x)]).toEqual([true, true]);
    for (const d of [doc, reload(doc)]) refusedWithoutWrites(d, inv, [`node-exists:${x}`]);
    expect(previewRestoreRemovedNodes(control, inv)).toEqual({ status: "already-restored" });
    expect(restoreRemovedNodes(control, inv, S)).toEqual(ALREADY);
  });

  it("a first restore into an id a group took meanwhile is refused as before", () => {
    const doc = createCanvasDoc();
    const x = agentPlaceItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, A);
    const inv = json(removeNodesAutonomously(doc, [x], A, own).inverse);
    groupAt(doc, x);
    for (const d of [doc, reload(doc)]) refusedWithoutWrites(d, inv, [`node-exists:${x}`]);
  });
});
