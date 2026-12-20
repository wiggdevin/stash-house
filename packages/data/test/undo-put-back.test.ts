import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, buildUserItem, checkAgentChangeRevert, deleteItemWithChange, mergeBoardsWithChange, moveSaveWithChange, readChangeRows,
  removeSavesWithChange, revertAgentChange, revertAgentChangeWithPutBack, updateItemWithChange, updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
/** Every key move and arrival record the store keeps (order-history.ts), in a fixed order. */
const orderHistory = (s: FixtureStore) => ({
  moves: s.db.prepare("SELECT entity, row_key, seq, from_key, to_key FROM agent_undo_key_moves ORDER BY entity, row_key, seq").all(),
  arrivals: s.db.prepare("SELECT entity, row_key, after_seq FROM agent_row_arrivals ORDER BY entity, row_key").all(),
});

afterEach(() => { vi.useRealTimers(); });

describe("putting an undo back", () => {
  it("puts back picks the undo renumbered but the change does not name (A0 X1 stays A0 X1)", () => {
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b, c] = ["A", "B", "C"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    const change = updatePicksWithChange(s, "cv1", (p) => { p.remove(b!); p.remove(c!); }).change;
    const x = userItem(s, "X");
    new PickStore(s).add("cv1", { itemId: x });
    const listed = () => new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]);
    // readChangeRows reads every pick on the canvas, the ones the change does not name included.
    expect(readChangeRows(s, change).canvasPicks.map((p) => [p.itemId, p.ord])).toEqual([[a, 0], [x, 1]]);
    const { counts, putBack } = revertAgentChangeWithPutBack(s, change);
    expect([counts.picks, listed()]).toEqual([2, [[a, 0], [b, 1], [c, 2], [x, 3]]]);
    // B and C go again, and X, renumbered by the undo though the change does not name it, goes back to 1.
    expect(putBack.rows.picks.map((d) => [d.before?.itemId ?? null, d.before?.ord ?? null, d.after?.itemId ?? null, d.after?.ord ?? null]))
      .toEqual([[null, null, b, 1], [null, null, c, 2], [x, 1, x, 3]]);
    expect([putBack.seq, putBack.at, putBack.mediaHoldId, putBack.arrivals]).toEqual([undefined, undefined, undefined, undefined]);
    // Only X's order history changed (the undo recorded its renumbering): that is all the put-back gives back.
    expect(putBack.orderHistory!.map((h) => [h.entity, h.rowKey, h.moves])).toEqual([["pick", `cv1\u0000${x}\u0000`, []]]);
    revertAgentChange(s, putBack);
    expect(listed()).toEqual([[a, 0], [x, 1]]);
  });

  it("names the board a merge undo touches, and writes nothing when the undo is refused", () => {
    // The undo stamps the target board a second after the merge did, so the two stamps always differ.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
    const s = fixtureStore(), target = s.createBoard({ title: "Target" }), source = s.createBoard({ title: "Source" });
    s.addSaves(source.id, ["lib_00"]);
    const { change } = mergeBoardsWithChange(s, target.id, { sourceIds: [source.id], deleteSources: false });
    vi.setSystemTime(new Date("2026-12-20T12:00:01.000Z"));
    const { putBack } = revertAgentChangeWithPutBack(s, change);
    expect(putBack.rows.boards.map((d) => [d.before?.id, d.after?.id])).toContainEqual([target.id, target.id]);
    expect(s.listSaves(target.id)).toEqual([]);

    const picked = fixtureStore();
    picked.registerCanvas("cv1", "Canvas");
    const [, p2] = ["P1", "P2"].map((t) => { const id = userItem(picked, t); new PickStore(picked).add("cv1", { itemId: id }); return id; });
    const removal = updatePicksWithChange(picked, "cv1", (p) => p.remove(p2!)).change;
    new PickStore(picked).add("cv1", { itemId: p2! }); // put back by hand: the undo is refused
    const frozen = new PickStore(picked).list("cv1");
    expect(() => revertAgentChangeWithPutBack(picked, removal)).toThrow(UndoConflictError);
    expect(new PickStore(picked).list("cv1")).toEqual(frozen);
  });

  it("keeps the undo history of earlier changes when the put-back is reverted (picks)", () => {
    // A B C D, remove A B, remove C D, add X Y, the agent reorders to Y X, undo C D. Undoing A B and reverting its
    // put-back must leave the canvas and its order history as they were, so the reorder still undoes cleanly.
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const add = (t: string) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; };
    const [a, b, c, d] = ["A", "B", "C", "D"].map(add);
    const c1 = updatePicksWithChange(s, "cv1", (p) => { p.remove(a!); p.remove(b!); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.remove(d!); }).change;
    const [x, y] = ["X", "Y"].map(add);
    const c3 = updatePicksWithChange(s, "cv1", (p) => p.reorder([y!, x!].map((itemId) => ({ itemId })))).change;
    revertAgentChange(s, c2);
    const state = () => ({ listed: new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]), history: orderHistory(s), reorder: checkAgentChangeRevert(s, c3) });
    const was = state();
    expect([was.listed, was.reorder]).toEqual([[[c, 0], [d, 1], [y, 2], [x, 3]], []]);
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(new PickStore(s).list("cv1").map((p) => p.itemId)).toEqual([a, b, c, d, y, x]);
    revertAgentChange(s, putBack);
    expect(state()).toEqual(was);
  });

  it("keeps the undo history of earlier changes when the put-back is reverted (saves)", () => {
    // B is re-keyed by c0's undo (X took its key), then the agent moves it after X (c1). c1 is undone with a put-back
    // that is reverted: B's move from c0's undo must survive, so once c1 is undone again c0 reads as undone already.
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [a, b] = s.addSaves(board.id, ["lib_00", "lib_01"]);
    const c0 = removeSavesWithChange(s, [b!.id]).change;
    const [x] = s.addSaves(board.id, ["lib_02"]);
    revertAgentChange(s, c0);
    const c1 = moveSaveWithChange(s, b!.id, x!.id, null).change;
    const ids = () => s.db.prepare("SELECT id FROM saves WHERE board_id=? ORDER BY ord, id").all(board.id).map((r) => String(r.id));
    expect(ids()).toEqual([a!.id, x!.id, b!.id]);
    const was = orderHistory(s);
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(ids()).toEqual([a!.id, b!.id, x!.id]);
    revertAgentChange(s, putBack);
    expect([ids(), orderHistory(s)]).toEqual([[a!.id, x!.id, b!.id], was]);
    revertAgentChange(s, c1);
    expect(checkAgentChangeRevert(s, c0).map((e) => e.code)).toEqual(["already_undone"]);
  });

  it("puts a pick back on a canvas deleted since the change it undid", () => {
    // The undo may remove a pick the change added on a canvas deleted since; its put-back must be able to add it again.
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const p = userItem(s, "P");
    const c1 = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: p }); }).change;
    s.deleteCanvas("cv1");
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(new PickStore(s).list("cv1")).toEqual([]);
    expect(checkAgentChangeRevert(s, putBack)).toEqual([]);
    revertAgentChange(s, putBack);
    expect(new PickStore(s).list("cv1").map((r) => r.itemId)).toEqual([p]);
  });

  it("puts back a canvas exactly as it was, a tie on ord from older data included", () => {
    // B and X share ord 1 (written before undo kept ords apart). Undoing A's removal renumbers the canvas; reverting
    // the put-back must give back B1 X1 as it was, not place the picks again.
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b, x] = ["A", "B", "X"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    s.db.prepare("UPDATE canvas_picks SET ord=1 WHERE item_id=?").run(x!);
    const c1 = updatePicksWithChange(s, "cv1", (p) => p.remove(a!)).change;
    const listed = () => new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]);
    const was = { listed: listed(), history: orderHistory(s) };
    expect(was.listed).toEqual([[b, 1], [x, 1]]);
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(listed()).toEqual([[a, 0], [b, 1], [x, 2]]);
    revertAgentChange(s, putBack);
    expect({ listed: listed(), history: orderHistory(s) }).toEqual(was);
  });

  it("keeps the undo history of a save the undo re-keyed when the put-back is reverted", () => {
    // A B, the agent removes B, X takes B's key; the undo puts B back and re-keys it below X, which it records.
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [a, b] = s.addSaves(board.id, ["lib_00", "lib_01"]);
    const c0 = removeSavesWithChange(s, [b!.id]).change;
    const [x] = s.addSaves(board.id, ["lib_02"]);
    const ids = () => s.db.prepare("SELECT id FROM saves WHERE board_id=? ORDER BY ord, id").all(board.id).map((r) => String(r.id));
    const was = { ids: ids(), history: orderHistory(s) };
    const { putBack } = revertAgentChangeWithPutBack(s, c0);
    expect(ids()).toEqual([a!.id, b!.id, x!.id]);
    expect(putBack.orderHistory!.map((h) => [h.entity, h.rowKey])).toEqual([["save", b!.id]]);
    revertAgentChange(s, putBack);
    expect({ ids: ids(), history: orderHistory(s) }).toEqual(was);
    revertAgentChange(s, c0);
    expect([ids(), checkAgentChangeRevert(s, c0).map((e) => e.code)]).toEqual([[a!.id, b!.id, x!.id], ["already_undone"]]);
  });

  it("keeps the undo history of a kit member the undo re-keyed when the put-back is reverted", () => {
    // A B C, the agent deletes C, X joins the kit on C's old key; the undo puts C back and re-keys it below X.
    const s = fixtureStore(), kit = userItem(s, "Kit"), [a, b, c] = ["A", "B", "C"].map((t) => userItem(s, t));
    for (const itemId of [a!, b!, c!]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
    const c1 = deleteItemWithChange(s, c!)!.change;
    const x = s.addMembership({ kitId: kit, itemId: userItem(s, "X"), part: null, role: "member" });
    const members = () => s.listMemberships(kit).map((m) => [m.itemId, m.order]);
    const was = { members: members(), history: orderHistory(s) };
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(members().map(([id]) => id)).toEqual([a, b, c, x.itemId]);
    expect(putBack.orderHistory!.map((h) => [h.entity, h.rowKey])).toContainEqual(["membership", `${kit}\u0000${c}\u0000`]);
    revertAgentChange(s, putBack);
    expect({ members: members(), history: orderHistory(s) }).toEqual(was);
    revertAgentChange(s, c1);
    expect(members().map(([id]) => id)).toEqual([a, b, c, x.itemId]);
  });

  it("puts back an item edit whose named item and listed board a person deleted since", () => {
    // The agent makes a recipe name item M and list board Y; a person then deletes both. The undo drops them from the
    // recipe; its put-back must still be able to write the recipe back as the agent left it.
    const s = fixtureStore(), y = s.createBoard({ title: "Y" }), m = userItem(s, "M");
    const recipe = s.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.recipe)));
    if (recipe.kind !== "recipe") throw new Error("expected a recipe");
    const [first, ...rest] = recipe.payload.steps;
    const { change } = updateItemWithChange(s, { ...recipe, boards: [y.id], payload: { ...recipe.payload, steps: [{ ...first!, refs: [{ itemId: m, part: null }] }, ...rest] } });
    s.deleteItem(m);
    s.deleteBoard(y.id);
    const { putBack } = revertAgentChangeWithPutBack(s, change);
    expect(s.getItem(recipe.id)!.boards).toEqual([]);
    expect([putBack.missingItems, putBack.missingBoards]).toEqual([[m], [y.id]]);
    expect(checkAgentChangeRevert(s, putBack)).toEqual([]);
    revertAgentChange(s, putBack);
    expect(s.getItem(recipe.id)!.boards).toEqual([y.id]);
  });
});
