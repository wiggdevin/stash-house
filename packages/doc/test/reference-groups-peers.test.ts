/**
 * Two peers editing groups, replacements and notes at once (review of 9842d1c0, BLOCK 1 to 4). Each case runs both
 * arrival orders through the sync gate (`updateProblem` on a server copy) and checks the merged document. Fixture ids
 * and titles are synthetic.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  LOCAL,
  applyMembership,
  createCanvasDoc,
  createFrame,
  createUndoManager,
  explode,
  groupMemberProblem,
  groupNodes,
  listGroups,
  membershipUndoProblem,
  ops,
  orderMembership,
  planCardToLayer,
  remove,
  replaceItemNode,
  setGroup,
  setReference,
  ungroup,
  updateProblem,
  type LayerSourceItem,
  type MembershipStep,
} from "../src/index.ts";

const U = LOCAL;
const media = (path: string) => ({ root: "store" as const, path });
const IMAGE: LayerSourceItem = { id: "syn-img", kind: "image", title: "Synthetic image", cover: null, payload: { media: media("syn/a.jpg"), width: 1600, height: 1200 } } as never;
const arts = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("artboards");
const node = (d: Y.Doc, id: string) => arts(d).get(id)?.toJSON() as Record<string, any> | undefined;
const card = (d: Y.Doc, x = 0) =>
  ops.placeItem(d, { itemId: "syn-img", itemKind: "image", x, y: 0, width: 200, height: 100, cache: { title: "Synthetic", width: 200, height: 100 } }, U);
const kit = (d: Y.Doc, x = 0) =>
  ops.placeItem(d, { itemId: "syn-kit", itemKind: "design-kit", x, y: 0, width: 320, height: 240, parts: ["palette", "prompt", "assets[0]"] }, U);
const frame = (d: Y.Doc, x = 0) => createFrame(d, { makeType: "board" as never, presetId: "board-free", x, y: 0 }, U);

/** A peer of `base` with a fixed client id (the id decides which concurrent write wins). */
const peer = (base: Y.Doc, clientID: number) => {
  const v = new Y.Doc();
  v.clientID = clientID;
  Y.applyUpdate(v, Y.encodeStateAsUpdate(base));
  return v;
};
const delta = (d: Y.Doc, base: Y.Doc) => Y.encodeStateAsUpdate(d, Y.encodeStateVector(base));
/** The server: apply updates in order through the gate. Returns the first refusal, or null. */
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
const apply = (d: Y.Doc, steps: MembershipStep[]) => {
  const plan = orderMembership(d, steps);
  if (typeof plan === "string") throw new Error(plan);
  applyMembership(d, plan, U);
};

/** Run `left` on one peer and `right` on another, for both client-id orders and both arrival orders. */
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

describe("BLOCK 1: a group change and a frame move of one card", () => {
  it("merge to one whole membership: a layer in the frame or a card in the group, never a layer in a group", () => {
    const base = createCanvasDoc();
    const c = card(base);
    const other = card(base, 600);
    const f = frame(base, 2000);
    const g = groupNodes(base, [other], "Syn group", U);
    race(
      base,
      (d) => apply(d, [step(planCardToLayer(d, c, f, IMAGE))]),
      (d) => setGroup(d, [c], g, U),
      (merged, gate) => {
        expect(gate).toBeNull();
        expect(valid(merged)).toBeNull();
        const n = node(merged, c)!;
        expect([`layer:${f}`, `item:${g}`]).toContain(`${n.type}:${n.parentId}`);
      },
    );
  });
});

describe("BLOCK 2: ungroup while a peer adds to the group", () => {
  it("the added card survives ungrouped in both arrival orders; the document stays valid", () => {
    const base = createCanvasDoc();
    const [c1, c2] = [card(base), card(base, 600)];
    const g = groupNodes(base, [c1], "Syn group", U);
    race(
      base,
      (d) => ungroup(d, g, U),
      (d) => setGroup(d, [c2], g, U),
      (merged, gate) => {
        expect(gate).toBeNull();
        expect(valid(merged)).toBeNull();
        expect(listGroups(merged)).toEqual([]);
        // A member of a deleted group reads as ungrouped: it can join a new group.
        expect(groupMemberProblem(merged, c2)).toBeNull();
        expect(() => groupNodes(merged, [c1, c2], "Again", U)).not.toThrow();
      },
    );
  });

  it("a concurrent move to another group ends in that group or ungrouped, valid either way", () => {
    const base = createCanvasDoc();
    const [c1, c2] = [card(base), card(base, 600)];
    const g = groupNodes(base, [c1], "Syn G", U);
    const h = groupNodes(base, [c2], "Syn H", U);
    race(
      base,
      (d) => ungroup(d, g, U),
      (d) => setGroup(d, [c1], h, U),
      (merged, gate) => {
        expect(gate).toBeNull();
        expect(valid(merged)).toBeNull();
        expect([h, null]).toContain(node(merged, c1)!.parentId ?? null);
      },
    );
  });
});

describe("BLOCK 3: replace as one binding", () => {
  it("two peers replacing one card merge to one item's id and kind", () => {
    const base = createCanvasDoc();
    const c = card(base);
    const kinds: Record<string, string> = { "syn-vid": "video", "syn-img-2": "image" };
    race(
      base,
      (d) => replaceItemNode(d, c, { itemId: "syn-vid", itemKind: "video", cache: { title: "Syn clip", cover: null, width: 100, height: 400 } }, U),
      (d) => replaceItemNode(d, c, { itemId: "syn-img-2", itemKind: "image", cache: { title: "Syn still", cover: null, width: 400, height: 100 } }, U),
      (merged, gate) => {
        expect(gate).toBeNull();
        const n = node(merged, c)!;
        expect(n.itemKind).toBe(kinds[n.itemId]);
        expect(n.cache.title).toBe(n.itemId === "syn-vid" ? "Syn clip" : "Syn still");
      },
    );
  });

  it("replace and explode at once: the gate refuses the second, so no node holds another item's parts", () => {
    const base = createCanvasDoc();
    const k = kit(base);
    race(
      base,
      (d) => explode(d, k, U),
      (d) => replaceItemNode(d, k, { itemId: "syn-img-2", itemKind: "image", cache: { title: "Syn still", cover: null, width: 400, height: 100 } }, U),
      (merged, gate) => {
        expect(gate).toMatch(/attached part/);
        const parent = node(merged, k)!;
        for (const [, m] of arts(merged)) {
          if (m.get("parentId") === k && m.get("part") != null) expect(m.get("itemId")).toBe(parent.itemId);
        }
      },
    );
  });
});

describe("BLOCK 4: undo never erases a peer's note", () => {
  it("undoing a placement after a peer pinned a note on it is refused", () => {
    const base = createCanvasDoc();
    const a = peer(base, 10);
    const um = createUndoManager(a, U);
    const c = card(a);
    const b = peer(a, 20);
    setReference(b, c, { referenceNote: "syn note", referenceRole: "motion" }, U);
    Y.applyUpdate(a, delta(b, a));
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/someone else changed this note/);
  });

  it("undoing a delete that raced a peer's note is refused (the note would not come back)", () => {
    const base = createCanvasDoc();
    const c = card(base);
    const a = peer(base, 10);
    const b = peer(base, 20);
    const um = createUndoManager(a, U);
    remove(a, [c], U);
    setReference(b, c, { referenceNote: "syn note" }, U);
    Y.applyUpdate(a, delta(b, a));
    expect(membershipUndoProblem(a, um, "undo")).toMatch(/someone else changed this note/);
  });

  it("the owner's own note does not block the undo", () => {
    const a = createCanvasDoc();
    const um = createUndoManager(a, U);
    const c = card(a);
    um.stopCapturing();
    setReference(a, c, { referenceNote: "mine" }, U);
    um.stopCapturing();
    expect(membershipUndoProblem(a, um, "undo")).toBeNull();
    um.undo();
    expect(membershipUndoProblem(a, um, "undo")).toBeNull();
  });
});
