/**
 * Bug audit 2026-12-15, wave 2 (doc-sync slice): canvas ops that made writes the sync gate refuses, and gate checks.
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
  duplicate,
  frameChildIds,
  frameChildren,
  getFrame,
  groupBounds,
  groupNodes,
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

const plan = (n: number, prefix = "ad."): NodePlan[] =>
  Array.from({ length: n }, (_, i) => ({ type: "shape", slot: `${prefix}s${i}`, x: 0, y: 0, width: 10, height: 10, shape: "rect", style: {} }) as never);

describe("slot-plan.ts:53 applySlotPlan on a locked or full frame", () => {
  it("refuses a locked frame before it removes or adds anything", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    applySlotPlan(doc, f, "ad.", "#ffffff", plan(2), U);
    const before = frameChildren(doc, f).map((n) => n.id);
    setLocked(doc, [f], true, U);
    expect(() => applySlotPlan(doc, f, "ad.", "#000000", plan(3), U)).toThrow(/locked/);
    expect(frameChildren(doc, f).map((n) => n.id)).toEqual(before);
    expect(getFrame(doc, f)!.background).toBe("#ffffff");
  });

  it("refuses a plan past the child cap before the old layers go", () => {
    const doc = createCanvasDoc();
    const f = frame(doc);
    applySlotPlan(doc, f, "ad.", "#ffffff", plan(2), U);
    for (let i = 0; i < FRAME_CHILDREN_MAX - 2; i++) addText(doc, { frameId: f, text: `own ${i}`, width: 10, height: 10 }, U);
    const before = frameChildIds(doc, f);
    expect(() => applySlotPlan(doc, f, "ad.", "#000000", plan(3), U)).toThrow(/most is/);
    expect(frameChildIds(doc, f)).toEqual(before);
    expect(getFrame(doc, f)!.background).toBe("#ffffff");
    // The same number of managed layers still fits.
    expect(applySlotPlan(doc, f, "ad.", "#000000", plan(2), U).added).toBe(2);
  });
});

describe("maker-ops.ts:390 frame changes refit the auto-fit group", () => {
  const fitted = (doc: Y.Doc, g: string) => {
    const s = doc.getMap<Y.Map<unknown>>("sections").get(g)!.toJSON();
    expect({ left: s.left, top: s.top, width: s.width, height: s.height }).toEqual(groupBounds(doc, g));
  };
  it("resizeFrame", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const g = groupNodes(doc, [f, card(doc, 3000)], "Syn group", U);
    resizeFrame(doc, f, { presetId: "ad-story" }, U);
    fitted(doc, g);
  });
  it("setDisplay", () => {
    const doc = createCanvasDoc();
    const c = card(doc);
    const g = groupNodes(doc, [c, card(doc, 3000)], "Syn group", U);
    setDisplay(doc, c, "sheet", U);
    fitted(doc, g);
  });
  it("showSitePages", () => {
    const doc = createCanvasDoc();
    const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: `m_${"a".repeat(32)}` }, U);
    const g = groupNodes(doc, [owner], "Syn group", U);
    expect(showSitePages(doc, owner, [{ path: "index", title: "Home" }, { path: "about", title: "About" }], U)).toHaveLength(1);
    fitted(doc, g);
  });
});

describe("ops.ts:204 placeItem refuses a parent the sync gate refuses", () => {
  it("a canvas card, a live panel or a frame layer is not an item's parent; a section or an item is", () => {
    const doc = createCanvasDoc();
    const note = addCard(doc, { cardKind: "note", x: 0, y: 0 }, U);
    const panel = pinLivePanel(doc, { libraryId: "syn-lib", version: 1, source: "export default 1", targetIds: [], x: 900, y: 0 }, U);
    const f = frame(doc, 3000);
    const text = addText(doc, { frameId: f, text: "Syn", width: 10, height: 10 }, U);
    for (const parentId of [note, panel, text]) {
      expect(() => placeItem(doc, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, parentId }, U)).toThrow(/parent must be a section or an item/);
    }
    const host = card(doc, 6000);
    const g = groupNodes(doc, [card(doc, 9000)], "Syn group", U);
    const base = peer(doc, 2);
    for (const parentId of [host, g]) {
      expect(gateOf(base, (d) => placeItem(d, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, parentId }, U))).toBeNull();
    }
  });
});

describe("ops.ts:692 group delete and setParent write the whole membership", () => {
  it("deleting a group while a peer moves its card into a frame merges to one valid membership", () => {
    const base = createCanvasDoc();
    const c = card(base);
    const f = frame(base, 3000);
    const g = groupNodes(base, [c, card(base, 600)], "Syn group", U);
    race(
      base,
      (d) => remove(d, [g], U),
      (d) => toLayer(d, c, f),
      (merged, gate) => {
        expect(gate).toBeNull();
        expect(valid(merged)).toBeNull();
        const n = node(merged, c)!;
        expect([`layer:${f}`, "item:null"]).toContain(`${n.type}:${n.parentId}`);
      },
    );
  });

  it("setParent into a group while a peer moves the card into a frame merges to one valid membership", () => {
    const base = createCanvasDoc();
    const c = card(base);
    const f = frame(base, 3000);
    const g = groupNodes(base, [card(base, 600)], "Syn group", U);
    race(
      base,
      (d) => setParent(d, [c], g, U),
      (d) => toLayer(d, c, f),
      (merged, gate) => {
        expect(gate).toBeNull();
        expect(valid(merged)).toBeNull();
        const n = node(merged, c)!;
        expect([`layer:${f}`, `item:${g}`]).toContain(`${n.type}:${n.parentId}`);
      },
    );
  });
});

describe("ops.ts:822 duplicate and paste of a generation placeholder", () => {
  const item = "u_" + "b".repeat(32);
  const job = "g_" + "1".repeat(32);
  // A browser connection: the reserved item does not exist yet and the job exemption is for the job's own grant.
  const browser = { resolveItem: (id: string) => (id === "syn-img" ? IMAGE : null), allowMissingGeneratedItem: () => false };

  it("skips the pending placeholder, so the update passes the gate", () => {
    const base = createCanvasDoc();
    const ph = placeGenerationPlaceholder(base, { itemId: item, jobId: job, name: "gen", width: 100, height: 100 }, "agent:chat");
    const c = card(base, 3000);
    let out: string[] = [];
    expect(gateOf(base, (d) => (out = duplicate(d, [ph, c], U)), browser)).toBeNull();
    expect(out).toHaveLength(1);
    expect(gateOf(base, (d) => (out = paste(d, copyNodes(d, [ph, c]), 50, 50, U)), browser)).toBeNull();
    expect(out).toHaveLength(1);
  });

  it("skips a placeholder's item child with it, so paste and duplicate pass the gate (review 2026-12-15)", () => {
    const base = createCanvasDoc();
    const ph = placeGenerationPlaceholder(base, { itemId: item, jobId: job, name: "gen", width: 100, height: 100 }, "agent:chat");
    const kid = placeItem(base, { itemId: "syn-img", itemKind: "image", x: 0, y: 0, parentId: ph }, U);
    const c = card(base, 3000);
    const g = groupNodes(base, [ph, c], "Syn group", U);
    let out: string[] = [];
    expect(gateOf(base, (d) => (out = paste(d, copyNodes(d, [ph, c]), 50, 50, U)), browser)).toBeNull();
    expect(out).toHaveLength(1);
    expect(gateOf(base, (d) => (out = paste(d, copyNodes(d, [g]), 50, 50, U)), browser)).toBeNull();
    expect(out).toHaveLength(2);
    expect(gateOf(base, (d) => (out = duplicate(d, [ph, kid, c], U)), browser)).toBeNull();
    expect(gateOf(base, (d) => duplicate(d, [g], U), browser)).toBeNull();
  });

  it("skips a placeholder that is a member of a duplicated group", () => {
    const base = createCanvasDoc();
    const ph = placeGenerationPlaceholder(base, { itemId: item, jobId: job, name: "gen", width: 100, height: 100 }, "agent:chat");
    const c = card(base, 3000);
    const g = groupNodes(base, [ph, c], "Syn group", U);
    expect(gateOf(base, (d) => duplicate(d, [g], U), browser)).toBeNull();
  });
});

describe("ops.ts:833 a duplicated group keeps its members' stacking order", () => {
  it("the copies get strictly increasing keys in member order", () => {
    const doc = createCanvasDoc();
    const [a, b, c] = [card(doc), card(doc, 50), card(doc, 100)];
    const g = groupNodes(doc, [a, b, c], "Syn group", U);
    const [copy] = duplicate(doc, [g], U);
    const kids = [...arts(doc).values()].map((m) => m.toJSON()).filter((n) => n.parentId === copy);
    const byName = (id: string) => kids.find((k) => k.left === node(doc, id)!.left + 50)!;
    const keys = [a, b, c].map((id) => byName(id).orderIndex as string);
    expect(keys[0]! < keys[1]! && keys[1]! < keys[2]!).toBe(true);
  });
});
