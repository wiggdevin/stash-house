import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, StoreAgentChangeSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, addSavesWithChange, buildUserItem, checkAgentChangeRevert, deleteItemWithChange, isStoreChangeEmpty, moveSaveWithChange,
  revertAgentChange, revertAgentChangeWithPutBack, setFavorite, updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/** Regressions from Devin's review of d41f8f1: put-backs replayed later, after other undos and a person's edits. */
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
/** Which row instance each row is and which order change placed it, and the position log (row-instances.ts). */
const instances = (s: FixtureStore) => s.db.prepare("SELECT entity, row_key, identity, placed_by FROM agent_row_identities ORDER BY entity, row_key").all();
const instanceOf = (s: FixtureStore, entity: string, rowKey: string) => s.db.prepare("SELECT identity, placed_by FROM agent_row_identities WHERE entity=? AND row_key=?").get(entity, rowKey);
/** Everything an undo can write: the instance records, the position log and change counter, and the store's row tables. */
const everything = (s: FixtureStore) => ({
  instances: instances(s),
  positions: s.db.prepare("SELECT * FROM agent_row_positions ORDER BY entity, row_key, seq").all(),
  seq: s.db.prepare("SELECT * FROM agent_change_seq").all(),
  saves: s.db.prepare("SELECT * FROM saves ORDER BY id").all(),
  picks: s.db.prepare("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id, part").all(),
  memberships: s.db.prepare("SELECT * FROM memberships ORDER BY kit_id, item_id, part").all(),
  items: s.db.prepare("SELECT id, json FROM items ORDER BY id").all(),
  favorites: s.db.prepare("SELECT * FROM favorites ORDER BY user_id, item_id").all(),
});
const conflictsOf = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; } return []; };
const at = (second: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(Date.UTC(2026, 11, 20, 12, 0, second))); };
const listed = (s: FixtureStore, canvasId = "cv1") => new PickStore(s).list(canvasId).map((p) => [p.itemId, p.ord]);

afterEach(() => { vi.useRealTimers(); });

describe("put-backs replayed in a chain", () => {
  it("saves: the agent adds B and moves it before A, both undone; X takes B's key; both put-backs replayed give B A X", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [a] = s.addSaves(board.id, ["lib_00"]);
    const ids = () => s.db.prepare("SELECT id FROM saves WHERE board_id=? ORDER BY ord, id").all(board.id).map((r) => String(r.id));
    const keys = () => s.db.prepare("SELECT ord FROM saves WHERE board_id=?").all(board.id).map((r) => String(r.ord));
    const { saves: [b], change: c1 } = addSavesWithChange(s, board.id, ["lib_01"]);
    const c2 = moveSaveWithChange(s, b!.id, null, a!.id).change;
    expect(ids()).toEqual([b!.id, a!.id]);
    const bHad = instanceOf(s, "save", b!.id);
    // The undo of the run, newest change first, keeping each put-back; the compensation replays them oldest change first.
    const p2 = revertAgentChangeWithPutBack(s, c2).putBack, p1 = revertAgentChangeWithPutBack(s, c1).putBack;
    const [x] = s.addSaves(board.id, ["lib_02"]);
    expect(x!.order).toBe(b!.order);
    s.transaction(() => { revertAgentChange(s, p1); revertAgentChange(s, p2); });
    expect(ids()).toEqual([b!.id, a!.id, x!.id]);
    expect(new Set(keys()).size).toBe(3);
    // Replaying the add put B back as the row it was (moving it off X's key only to keep its place); replaying the move
    // put B before A again as the move placed it: B is the instance it was before the undo, placed by the same move.
    expect(instanceOf(s, "save", b!.id)).toEqual(bHad);
    expect([checkAgentChangeRevert(s, c2), checkAgentChangeRevert(s, c1)]).toEqual([[], []]);
    revertAgentChange(s, c2);
    revertAgentChange(s, c1);
    expect(ids()).toEqual([a!.id, x!.id]);
  });

  it("picks: the agent adds B and reorders it before A, both undone; X takes B's ord; both put-backs replayed give B A X", () => {
    at(0);
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b, x] = ["A", "B", "X"].map((t) => userItem(s, t));
    new PickStore(s).add("cv1", { itemId: a! });
    at(1);
    const c1 = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b! }); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (w) => w.reorder([{ itemId: b! }, { itemId: a! }])).change;
    const p2 = revertAgentChangeWithPutBack(s, c2).putBack, p1 = revertAgentChangeWithPutBack(s, c1).putBack;
    at(2);
    new PickStore(s).add("cv1", { itemId: x! });
    expect(listed(s)).toEqual([[a, 0], [x, 1]]);
    s.transaction(() => { revertAgentChange(s, p1); revertAgentChange(s, p2); });
    expect(listed(s)).toEqual([[b, 0], [a, 1], [x, 2]]);
    expect([checkAgentChangeRevert(s, c2), checkAgentChangeRevert(s, c1)]).toEqual([[], []]);
  });
});

describe("put-backs replayed in a chain keep the order the person left (Devin's review of 3955844, blocker 1)", () => {
  it("picks: A3 B4, the agent removes B, X4 added, the agent replaces A with C; both undone, Y added; both replayed keep X before C", () => {
    at(0);
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [f0, f1, f2, a, b, x, c, y] = ["F0", "F1", "F2", "A", "B", "X", "C", "Y"].map((t) => userItem(s, t));
    for (const id of [f0, f1, f2, a, b]) new PickStore(s).add("cv1", { itemId: id! });
    for (const id of [f0, f1, f2]) new PickStore(s).remove("cv1", id!);
    expect(listed(s)).toEqual([[a, 3], [b, 4]]);
    const c1 = updatePicksWithChange(s, "cv1", (w) => w.remove(b!)).change;
    new PickStore(s).add("cv1", { itemId: x! });
    const c2 = updatePicksWithChange(s, "cv1", (w) => { w.remove(a!); w.add({ itemId: c! }); }).change;
    expect(listed(s)).toEqual([[x, 4], [c, 5]]);
    const p2 = revertAgentChangeWithPutBack(s, c2).putBack, p1 = revertAgentChangeWithPutBack(s, c1).putBack;
    expect(listed(s)).toEqual([[a, 0], [b, 1], [x, 2]]);
    new PickStore(s).add("cv1", { itemId: y! });
    s.transaction(() => { revertAgentChange(s, p1); revertAgentChange(s, p2); });
    // The person's Y came after everything the undo left, and X came before C when both changes were made. X was
    // renumbered by the undo of c1 only to keep its place, so the put-backs do not move it back: the canvas is
    // numbered 0..2 in that order.
    expect(listed(s)).toEqual([[x, 0], [c, 1], [y, 2]]);
    expect([checkAgentChangeRevert(s, c2), checkAgentChangeRevert(s, c1)]).toEqual([[], []]);
    revertAgentChange(s, c2);
    revertAgentChange(s, c1);
    expect(listed(s).map(([id]) => id)).toEqual([a, b, x, y]);
  });
});

describe("a put-back that only gives back which order change placed a row", () => {
  /**
   * A0 B1, the agent removes A, then reorders B to 0; A's removal is undone (B renumbered to 1, still placed by the
   * reorder), then the reorder, with a put-back: B keeps ord 1, so the put-back only gives back B's order change.
   */
  const orderChangeOnly = () => {
    at(0);
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b, c, d] = ["A", "B", "C", "D"].map((t) => userItem(s, t));
    for (const id of [a!, b!]) new PickStore(s).add("cv1", { itemId: id });
    const c1 = updatePicksWithChange(s, "cv1", (w) => w.remove(a!)).change;
    const c2 = updatePicksWithChange(s, "cv1", (w) => w.reorder([{ itemId: b! }])).change;
    revertAgentChange(s, c1);
    const { putBack } = revertAgentChangeWithPutBack(s, c2);
    const [diff] = putBack.rows.picks;
    expect([putBack.rows.picks.length, diff!.before!.ord, diff!.after!.ord, diff!.before!.placedBy === c2.rows.picks[0]!.after!.placedBy]).toEqual([1, 1, 1, true]);
    return { s, a: a!, b: b!, c: c!, d: d!, putBack };
  };

  it("refuses, writing nothing, when the row was reordered since, so the latest reorder still undoes (Devin's case)", () => {
    const { s, a, b, c, d, putBack } = orderChangeOnly();
    at(1);
    for (const id of [c, d]) new PickStore(s).add("cv1", { itemId: id });
    const c3 = updatePicksWithChange(s, "cv1", (w) => w.remove(a)).change;
    const c4 = updatePicksWithChange(s, "cv1", (w) => w.reorder([{ itemId: c }, { itemId: d }, { itemId: b }])).change;
    revertAgentChange(s, c3);
    expect(listed(s)).toEqual([[a, 0], [c, 1], [d, 2], [b, 3]]);
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, putBack)).map((x) => [x.entity, x.code])).toEqual([["pick", "changed"]]);
    expect(everything(s)).toEqual(was);
    expect(checkAgentChangeRevert(s, c4)).toEqual([]);
  });

  it("refuses, writing nothing, when the row was removed and added again since", () => {
    const { s, b, putBack } = orderChangeOnly();
    at(1);
    new PickStore(s).remove("cv1", b);
    new PickStore(s).add("cv1", { itemId: b });
    const was = everything(s);
    const conflicts = conflictsOf(() => revertAgentChange(s, putBack));
    expect(conflicts.map((x) => [x.entity, x.code])).toEqual([["pick", "missing"]]);
    expect(everything(s)).toEqual(was);
  });

  it("has an inverse that gives the order change back", () => {
    const { s, putBack } = orderChangeOnly();
    const was = { listed: listed(s), instances: instances(s) };
    const { putBack: inverse } = revertAgentChangeWithPutBack(s, putBack);
    expect(isStoreChangeEmpty(inverse)).toBe(false);
    expect(instances(s)).not.toEqual(was.instances);
    revertAgentChange(s, inverse);
    expect({ listed: listed(s), instances: instances(s) }).toEqual(was);
  });

  it("refuses, writing nothing, a put-back stored without its number, or with an order history, well formed or not (as earlier heads stored them)", () => {
    const { s, b, putBack } = orderChangeOnly();
    const was = everything(s);
    const noSeq = { ...putBack, seq: undefined };
    const history = (moves: { seq: number; fromKey: string; toKey: string }[]) => [{ entity: "pick" as const, rowKey: `cv1\u0000${b}\u0000`, moves, arrival: null, after: { moves: [], arrival: null } }];
    const move = (seq: number) => ({ seq, fromKey: "1", toKey: "2" });
    const withHistory = { ...putBack, orderHistory: history([]) };
    // Each breaks one rule an earlier head checked: a row listed twice, and a move numbered past the put-back itself.
    const rowTwice = { ...putBack, orderHistory: [...history([]), ...history([])] };
    const past = { ...putBack, orderHistory: history([move(putBack.seq! + 1)]) };
    expect(conflictsOf(() => revertAgentChange(s, noSeq)).map((x) => [x.entity, x.code])).toEqual([["pick", "unsupported"]]);
    for (const stored of [withHistory, rowTwice, past]) {
      expect(StoreAgentChangeSchema.safeParse(stored).success).toBe(true);
      expect(conflictsOf(() => revertAgentChange(s, stored)).map((x) => [x.entity, x.code])).toEqual([["change", "unsupported"]]);
      expect(checkAgentChangeRevert(s, stored).map((x) => [x.entity, x.code])).toEqual([["change", "unsupported"]]);
    }
    expect(everything(s)).toEqual(was);
  });

  it("reads as undone already when it is replayed twice", () => {
    const { s, putBack } = orderChangeOnly();
    revertAgentChange(s, putBack);
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, putBack)).map((x) => [x.entity, x.code])).toEqual([["change", "already_undone"]]);
    expect(everything(s)).toEqual(was);
  });
});

describe("undo tells a pick or kit member removed and added again from the one its change recorded", () => {
  it("refuses to reorder back a pick a person removed and added again with another role", () => {
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b] = ["A", "B"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    const c = updatePicksWithChange(s, "cv1", (w) => w.reorder([{ itemId: b! }, { itemId: a! }])).change;
    new PickStore(s).remove("cv1", a!);
    new PickStore(s).add("cv1", { itemId: a!, role: "hero" });
    expect(listed(s)).toEqual([[b, 0], [a, 1]]);
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, c)).map((x) => [x.entity, x.code])).toEqual([["pick", "missing"]]);
    expect(everything(s)).toEqual(was);
  });

  it("refuses to delete an identical pick a person removed and added again in the same millisecond", () => {
    at(0);
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const p = userItem(s, "P");
    const c = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: p }); }).change;
    new PickStore(s).remove("cv1", p);
    new PickStore(s).add("cv1", { itemId: p });
    // The pick on P's key now reads exactly as the agent's did.
    const made = c.rows.picks[0]!.after!;
    expect(s.db.prepare("SELECT role, ord, created_at FROM canvas_picks WHERE item_id=?").get(p)).toEqual({ role: made.role, ord: made.ord, created_at: made.createdAt });
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, c)).map((x) => [x.entity, x.code])).toEqual([["pick", "missing"]]);
    expect(everything(s)).toEqual(was);
  });

  it("refuses to delete a kit member removed and added again since the undo it puts back (no store call removes one member: a direct delete)", () => {
    const s = fixtureStore(), item = userItem(s, "Item"), kit = userItem(s, "Kit");
    s.addMembership({ kitId: kit, itemId: item, part: null, role: "member" });
    const { putBack } = revertAgentChangeWithPutBack(s, deleteItemWithChange(s, item)!.change);
    s.db.prepare("DELETE FROM memberships WHERE kit_id=? AND item_id=?").run(kit, item);
    s.addMembership({ kitId: kit, itemId: item, part: null, role: "member" });
    const was = everything(s);
    expect(conflictsOf(() => revertAgentChange(s, putBack)).map((x) => [x.entity, x.code])).toEqual([["membership", "missing"]]);
    expect(everything(s)).toEqual(was);
  });
});

describe("a put-back's known dependents", () => {
  it("does not take a favorite made again since, even in the same millisecond, for the one there at the undo", () => {
    at(0);
    const s = fixtureStore(), fav = userItem(s, "Fav");
    setFavorite(s, fav, true);
    const { putBack } = revertAgentChangeWithPutBack(s, deleteItemWithChange(s, fav)!.change);
    setFavorite(s, fav, false);
    setFavorite(s, fav, true);
    expect(checkAgentChangeRevert(s, putBack).map((x) => x.message)).toEqual([`item ${fav} was made a favorite since this change`]);
  });
});

describe("picks on one ord stay in the order they listed", () => {
  it("an undo of a removal keeps A B X when B and X share an ord from older data", () => {
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b, x] = ["A", "B", "X"].map((t, i) => { at(i); const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    s.db.prepare("UPDATE canvas_picks SET ord=1 WHERE item_id=?").run(x!);
    expect(listed(s).map(([id]) => id)).toEqual([a, b, x]);
    revertAgentChange(s, updatePicksWithChange(s, "cv1", (w) => w.remove(x!)).change);
    expect(listed(s)).toEqual([[a, 0], [b, 1], [x, 2]]);
  });

  it("an item deletion's undo keeps A X I when X and I share an ord from older data", () => {
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, x, i] = ["A", "X", "I"].map((t, n) => { at(n); const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    s.db.prepare("UPDATE canvas_picks SET ord=1 WHERE item_id=?").run(i!);
    expect(listed(s).map(([id]) => id)).toEqual([a, x, i]);
    revertAgentChange(s, deleteItemWithChange(s, i!)!.change);
    expect(listed(s)).toEqual([[a, 0], [x, 1], [i, 2]]);
  });

  it("a put-back puts its pick before one a person added on its ord in the same millisecond, whatever their ids", () => {
    at(0);
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const a = userItem(s, "A"), [x, b] = [userItem(s, "X"), userItem(s, "B")].sort();
    new PickStore(s).add("cv1", { itemId: a });
    const c1 = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b! }); }).change;
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    new PickStore(s).add("cv1", { itemId: x! });
    revertAgentChange(s, putBack);
    expect(listed(s)).toEqual([[a, 0], [b, 1], [x, 2]]);
  });
});
