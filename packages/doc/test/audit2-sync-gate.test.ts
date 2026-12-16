/**
 * Bug audit 2026-12-15, wave 2 (doc-sync slice): sync gate checks (validate.ts). Every change keeps a valid stored doc passing.
 * Two-peer cases run both client-id orders and both arrival orders through `updateProblem` on a server copy, as in
 * reference-groups-peers.test.ts. Fixture ids and titles are synthetic.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  LOCAL,
  addCard,
  addText,
  applyMembership,
  applySlotPlan,
  copyNodes,
  createCanvasDoc,
  createFrame,
  createUndoManager,
  duplicate,
  frameChildIds,
  frameChildren,
  getFrame,
  groupBounds,
  groupNodes,
  renameGroup,
  orderMembership,
  paste,
  pinLivePanel,
  placeGenerationPlaceholder,
  placeItem,
  planCardToLayer,
  remove,
  reorder,
  resizeFrame,
  setDisplay,
  setLocked,
  setParent,
  showSitePages,
  updateProblem,
  moveBy,
  type LayerSourceItem,
  type MembershipStep,
} from "../src/index.ts";
import { FRAME_CHILDREN_MAX, type NodePlan } from "@stash/schema";

const U = LOCAL;
const media = (path: string) => ({ root: "store" as const, path });
const IMAGE: LayerSourceItem = { id: "syn-img", kind: "image", title: "Synthetic image", cover: null, payload: { media: media("syn/a.jpg"), width: 1600, height: 1200 } } as never;
const arts = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("artboards");
const node = (d: Y.Doc, id: string) => arts(d).get(id)?.toJSON() as Record<string, any> | undefined;
const card = (d: Y.Doc, x = 0) =>
  placeItem(d, { itemId: "syn-img", itemKind: "image", x, y: 0, width: 200, height: 100, cache: { title: "Synthetic", width: 200, height: 100 } }, U);
const frame = (d: Y.Doc, x = 0) => createFrame(d, { makeType: "board" as never, presetId: "board-free", x, y: 0 }, U);

const peer = (base: Y.Doc, clientID: number) => {
  const v = new Y.Doc();
  v.clientID = clientID;
  Y.applyUpdate(v, Y.encodeStateAsUpdate(base));
  return v;
};
const delta = (d: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(d, Y.encodeStateVector(base));
const server = (base: Y.Doc, updates: Uint8Array[]) => {
  const s = peer(base, 1);
  for (const u of updates) {
    const p = updateProblem(s, u);
    if (p) return { problem: p, doc: s };
    Y.applyUpdate(s, u);
  }
  return { problem: null, doc: s };
};
/** Every entry of `d` checked by the gate as if new. */
const valid = (d: Y.Doc) => updateProblem(new Y.Doc(), Y.encodeStateAsUpdate(d));
const step = (r: MembershipStep | string) => {
  if (typeof r === "string") throw new Error(r);
  return r;
};
const toLayer = (d: Y.Doc, id: string, f: string) => {
  const plan = orderMembership(d, [step(planCardToLayer(d, id, f, IMAGE))]);
  if (typeof plan === "string") throw new Error(plan);
  applyMembership(d, plan, U);
};
function race(base: Y.Doc, left: (d: Y.Doc) => void, right: (d: Y.Doc) => void, check: (merged: Y.Doc, gate: string | null) => void) {
  for (const [ia, ib] of [[10, 20], [20, 10]] as const) {
    const a = peer(base, ia);
    const b = peer(base, ib);
    left(a);
    right(b);
    const ua = delta(a, base);
    const ub = delta(b, base);
    for (const order of [[ua, ub], [ub, ua]]) {
      const { problem, doc } = server(base, order);
      check(doc, problem);
    }
  }
}
/** The gate's answer to one local edit of `base`. */
const gateOf = (base: Y.Doc, edit: (d: Y.Doc) => void, opts?: Parameters<typeof updateProblem>[2]) => {
  const d = peer(base, 30);
  edit(d);
  return updateProblem(peer(base, 1), delta(d, base), opts);
};

describe("validate.ts:54 order keys on item and section nodes", () => {
  const bad = (base: Y.Doc, map: "artboards" | "sections", id: string) =>
    gateOf(base, (d) => d.getMap<Y.Map<unknown>>(map).get(id)!.set("orderIndex", "~"));

  it("refuses an update that sets a malformed key on an item card or a section", () => {
    const base = createCanvasDoc();
    const c = card(base);
    const g = groupNodes(base, [card(base, 600)], "Syn group", U);
    expect(bad(base, "artboards", c)).toMatch(/orderIndex is not a valid ordering key/);
    expect(bad(base, "sections", g)).toMatch(/orderIndex is not a valid ordering key/);
  });

  it("a stored doc with a malformed key still passes: move, unrelated edit, delete and the reorder repair", () => {
    const base = createCanvasDoc();
    const c = card(base);
    const other = card(base, 600);
    // A legacy key the gate never saw (written past the gate, as an old snapshot would be).
    arts(base).get(c)!.set("orderIndex", "~");
    expect(gateOf(base, (d) => moveBy(d, [c], 10, 10, U))).toBeNull();
    expect(gateOf(base, (d) => moveBy(d, [other], 10, 10, U))).toBeNull();
    expect(gateOf(base, (d) => remove(d, [c], U))).toBeNull();
    expect(gateOf(base, (d) => reorder(d, other, "front", U))).toBeNull();
  });

  it("a stored section with a malformed key still moves and renames", () => {
    const base = createCanvasDoc();
    const g = groupNodes(base, [card(base), card(base, 600)], "Syn group", U);
    base.getMap<Y.Map<unknown>>("sections").get(g)!.set("orderIndex", "~");
    expect(gateOf(base, (d) => moveBy(d, [g], 10, 10, U))).toBeNull();
    expect(gateOf(base, (d) => renameGroup(d, g, "Renamed", U))).toBeNull();
  });

  it("undo of a deleted card or group with a valid key passes; a legacy bad key is refused on undo (0 such keys in live data, 2026-12-15)", () => {
    const undoGate = (base: Y.Doc, ids: string[]) => {
      const d = peer(base, 30);
      const um = createUndoManager(d, U);
      remove(d, ids, U);
      const server = peer(base, 1);
      expect(updateProblem(server, delta(d, base))).toBeNull();
      Y.applyUpdate(server, delta(d, base));
      const sv = Y.encodeStateVector(d);
      um.undo();
      expect(node(d, ids[0]!) ?? d.getMap("sections").get(ids[0]!)).toBeDefined();
      return updateProblem(server, Y.encodeStateAsUpdate(d, sv));
    };
    const base = createCanvasDoc();
    const c = card(base);
    const g = groupNodes(base, [card(base, 600)], "Syn group", U);
    expect(undoGate(base, [c])).toBeNull();
    expect(undoGate(base, [g])).toBeNull();
    arts(base).get(c)!.set("orderIndex", "~");
    expect(undoGate(base, [c])).toMatch(/orderIndex is not a valid ordering key/);
  });

  it("a valid stored doc passes as a whole", () => {
    const doc = createCanvasDoc();
    groupNodes(doc, [card(doc), card(doc, 600)], "Syn group", U);
    addText(doc, { frameId: frame(doc, 3000), text: "Syn", width: 10, height: 10 }, U);
    expect(valid(doc)).toBeNull();
  });
});

describe("validate.ts:210 a frame delete racing a layer insert", () => {
  // OPEN: audit 2026-12-15 finding validate.ts:210 is parked (lead decision); the gate still refuses both orders.
  it.skip("a frame delete and a concurrent layer insert pass the gate in both arrival orders", () => {
    const base = createCanvasDoc();
    const f = frame(base);
    race(
      base,
      (d) => remove(d, [f], U),
      (d) => void addText(d, { frameId: f, text: "New", width: 10, height: 10 }, U),
      (merged, gate) => {
        expect(gate).toBeNull();
        expect(getFrame(merged, f)).toBeNull();
      },
    );
  });
});
