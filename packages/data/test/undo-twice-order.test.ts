import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { PickStore, UndoConflictError, buildUserItem, deleteItemWithChange, moveSaveWithChange, removeSavesWithChange, revertAgentChange, updatePicksWithChange } from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Two changes that each removed rows of one group, a row added after both, then both undone: every undo after the
 * first must see the rows an earlier undo re-keyed where they were when its own change was made.
 */
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const undoneAlready = (s: FixtureStore, change: StoreAgentChange) => {
  try { revertAgentChange(s, change); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts.map((c) => c.code); throw e; }
  return ["undone again"];
};
const orders = [["newest first", (c1: StoreAgentChange, c2: StoreAgentChange) => [c2, c1]], ["oldest first", (c1: StoreAgentChange, c2: StoreAgentChange) => [c1, c2]]] as const;

describe("two undos in a row put rows back in their first order", () => {
  for (const [label, undoOrder] of orders) {
    it(`saves: A B C, remove B, remove C, add X, undo both ${label}: A B C X`, () => {
      const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, bb, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
      const c1 = removeSavesWithChange(s, [bb!.id]).change, c2 = removeSavesWithChange(s, [c!.id]).change;
      const [x] = s.addSaves(b.id, ["lib_03"]);
      for (const ch of undoOrder(c1, c2)) revertAgentChange(s, ch);
      const rows = s.db.prepare("SELECT id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(b.id).map((r) => ({ id: String(r.id), ord: String(r.ord) }));
      expect(rows.map((r) => r.id)).toEqual([a!.id, bb!.id, c!.id, x!.id]);
      expect(new Set(rows.map((r) => r.ord)).size).toBe(4);
      expect(rows[3]!.ord).toBe(x!.order);
      expect([undoneAlready(s, c1), undoneAlready(s, c2)]).toEqual([["already_undone"], ["already_undone"]]);
    });

    it(`kit members: A B C, remove B, remove C, add X, undo both ${label}: A B C X`, () => {
      const s = fixtureStore(), kit = userItem(s, "Kit"), [a, bb, c] = ["A", "B", "C"].map((t) => userItem(s, t));
      for (const itemId of [a!, bb!, c!]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
      const c1 = deleteItemWithChange(s, bb!)!.change, c2 = deleteItemWithChange(s, c!)!.change;
      const x = s.addMembership({ kitId: kit, itemId: userItem(s, "X"), part: null, role: "member" });
      for (const ch of undoOrder(c1, c2)) revertAgentChange(s, ch);
      const members = s.listMemberships(kit);
      expect(members.map((m) => m.itemId)).toEqual([a, bb, c, x.itemId]);
      expect(new Set(members.map((m) => m.order)).size).toBe(4);
      expect(members[3]!.order).toBe(x.order);
      expect([undoneAlready(s, c1), undoneAlready(s, c2)]).toEqual([["already_undone"], ["already_undone"]]);
    });

    it(`picks: A B C D E, remove B and D, remove C and E, add X, undo both ${label}: A B C D E X`, () => {
      const s = fixtureStore();
      s.registerCanvas("cv1", "Canvas");
      const [a, bb, c, d, e] = ["A", "B", "C", "D", "E"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
      const c1 = updatePicksWithChange(s, "cv1", (p) => { p.remove(bb!); p.remove(d!); }).change;
      const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.remove(e!); }).change;
      const x = userItem(s, "X");
      new PickStore(s).add("cv1", { itemId: x });
      for (const ch of undoOrder(c1, c2)) revertAgentChange(s, ch);
      const picks = new PickStore(s).list("cv1");
      expect(picks.map((p) => p.itemId)).toEqual([a, bb, c, d, e, x]);
      expect(picks.map((p) => p.ord)).toEqual([0, 1, 2, 3, 4, 5]);
      expect([undoneAlready(s, c1), undoneAlready(s, c2)]).toEqual([["already_undone"], ["already_undone"]]);
    });
  }
});

describe("where an undo reads the rows that were there already", () => {
  const boardOf = (s: FixtureStore, id: string) => {
    const rows = s.db.prepare("SELECT id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(id).map((r) => ({ id: String(r.id), ord: String(r.ord) }));
    return { ids: rows.map((r) => r.id), distinct: new Set(rows.map((r) => r.ord)).size === rows.length };
  };

  it("does not follow a key move an undo made before the change", () => {
    // X takes B's key while B is gone, so B's undo re-keys B below X; only then does the agent remove X, and X goes
    // back after B, where it was when it was removed.
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, bb] = s.addSaves(b.id, ["lib_00", "lib_01"]);
    const c0 = removeSavesWithChange(s, [bb!.id]).change;
    const [x] = s.addSaves(b.id, ["lib_02"]);
    expect(x!.order).toBe(bb!.order);
    revertAgentChange(s, c0);
    expect(boardOf(s, b.id)).toEqual({ ids: [a!.id, bb!.id, x!.id], distinct: true });
    const c1 = removeSavesWithChange(s, [x!.id]).change;
    revertAgentChange(s, c1);
    expect(boardOf(s, b.id)).toEqual({ ids: [a!.id, bb!.id, x!.id], distinct: true });
  });

  it("reads a row the agent moved after an undo re-keyed it where it is now", () => {
    // C is re-keyed by the first undo, then the agent moves it to the front; B goes back after A, its row before.
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, bb, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = removeSavesWithChange(s, [bb!.id]).change, c2 = removeSavesWithChange(s, [c!.id]).change;
    const [x] = s.addSaves(b.id, ["lib_03"]);
    revertAgentChange(s, c2);
    moveSaveWithChange(s, c!.id, null, a!.id);
    revertAgentChange(s, c1);
    expect(boardOf(s, b.id)).toEqual({ ids: [c!.id, a!.id, bb!.id, x!.id], distinct: true });
  });
});

describe("an undo keeps the order a person set since", () => {
  const boardOf = (s: FixtureStore, id: string) => {
    const rows = s.db.prepare("SELECT id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(id).map((r) => ({ id: String(r.id), ord: String(r.ord) }));
    return { ids: rows.map((r) => r.id), distinct: new Set(rows.map((r) => r.ord)).size === rows.length };
  };

  it("saves: A B C, remove B, remove C, add X, undo C, a person moves A between C and X, undo B: C A B X", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, bb, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = removeSavesWithChange(s, [bb!.id]).change, c2 = removeSavesWithChange(s, [c!.id]).change;
    const [x] = s.addSaves(b.id, ["lib_03"]);
    revertAgentChange(s, c2);
    s.moveSave(a!.id, c!.id, x!.id);
    expect(boardOf(s, b.id).ids).toEqual([c!.id, a!.id, x!.id]);
    revertAgentChange(s, c1);
    // C A X stays as the person left it; B goes back after A, the row before it when it was removed.
    expect(boardOf(s, b.id)).toEqual({ ids: [c!.id, a!.id, bb!.id, x!.id], distinct: true });
  });

  it("saves: a restored row goes after every row that sat below it, wherever a person moved them since", () => {
    // A B C D, remove D, remove B C, add X, undo B C, a person moves A between C and X, undo D: B C A D X.
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, bb, c, d] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03"]);
    const c1 = removeSavesWithChange(s, [d!.id]).change, c2 = removeSavesWithChange(s, [bb!.id, c!.id]).change;
    const [x] = s.addSaves(b.id, ["lib_04"]);
    revertAgentChange(s, c2);
    s.moveSave(a!.id, c!.id, x!.id);
    expect(boardOf(s, b.id).ids).toEqual([bb!.id, c!.id, a!.id, x!.id]);
    revertAgentChange(s, c1);
    expect(boardOf(s, b.id)).toEqual({ ids: [bb!.id, c!.id, a!.id, d!.id, x!.id], distinct: true });
  });

  it("picks: A B C D E, remove B C, remove D E, add X, undo D E, a person reorders to E D A X, undo B C: E D A B C X", () => {
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, bb, c, d, e] = ["A", "B", "C", "D", "E"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    const c1 = updatePicksWithChange(s, "cv1", (p) => { p.remove(bb!); p.remove(c!); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(d!); p.remove(e!); }).change;
    const x = userItem(s, "X");
    new PickStore(s).add("cv1", { itemId: x });
    revertAgentChange(s, c2);
    new PickStore(s).reorder("cv1", [e!, d!, a!, x].map((itemId) => ({ itemId })));
    revertAgentChange(s, c1);
    // E D A X stays as the person left it; B and C go back together after A, the only pick that sat below them before
    // c1 (as for saves above: a row's place then counts, wherever a person moved it since, never its key now).
    const picks = new PickStore(s).list("cv1");
    expect(picks.map((p) => p.itemId)).toEqual([e, d, a, bb, c, x]);
    expect(picks.map((p) => p.ord)).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe("an undo leaves no two picks on one ord", () => {
  afterEach(() => { vi.useRealTimers(); });

  // A B C, remove C, add X 50 ms later, undo C: C goes back on 2, which X holds. Left as A0 B1 C2 X2 (listed by
  // creation time), the undo of an agent's removal of X put X back before C. The undo renumbers instead, so removing
  // either of C and X and undoing that at once lists A B C X again.
  for (const removed of ["X", "C"] as const) {
    it(`A B C, remove C, add X later, undo C, then remove ${removed} and undo it at once: A B C X`, () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
      const s = fixtureStore();
      s.registerCanvas("cv1", "Canvas");
      const [a, b, c] = ["A", "B", "C"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
      const c1 = updatePicksWithChange(s, "cv1", (p) => p.remove(c!)).change;
      vi.setSystemTime(new Date("2026-12-20T12:00:00.050Z"));
      const x = userItem(s, "X");
      new PickStore(s).add("cv1", { itemId: x });
      revertAgentChange(s, c1);
      const listed = () => new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]);
      expect(listed()).toEqual([[a, 0], [b, 1], [c, 2], [x, 3]]);
      const c2 = updatePicksWithChange(s, "cv1", (p) => p.remove(removed === "X" ? x : c!)).change;
      revertAgentChange(s, c2);
      expect(listed()).toEqual([[a, 0], [b, 1], [c, 2], [x, 3]]);
    });
  }
});

describe("picks are placed in the order the canvas lists them", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("B and X tie on ord and creation time: the canvas lists them as undo places them, before and after an undo", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    // X's id sorts before B's, but B is added first, so row order and id order disagree.
    const [x, b] = ["P", "Q"].map((t) => userItem(s, t)).sort();
    const a = userItem(s, "A");
    for (const itemId of [a, b!, x!]) new PickStore(s).add("cv1", { itemId });
    s.db.prepare("UPDATE canvas_picks SET ord=1 WHERE item_id=?").run(x!);
    const order = () => new PickStore(s).list("cv1").map((p) => p.itemId);
    expect(order()).toEqual([a, x, b]);
    revertAgentChange(s, updatePicksWithChange(s, "cv1", (w) => w.remove(a)).change);
    expect(order()).toEqual([a, x, b]);
  });
});
