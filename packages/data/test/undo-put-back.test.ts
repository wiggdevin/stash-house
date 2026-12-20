import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, StoreAgentChangeSchema, emptyRowDiffSet, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, addSavesWithChange, buildUserItem, checkAgentChangeRevert, deleteBoardWithChange, deleteItemWithChange, isStoreChangeEmpty,
  mergeBoardsWithChange, moveSaveWithChange, putBackEvidenceProblem, readChangeRows, removeSavesWithChange, revertAgentChange, revertAgentChangeWithPutBack, setFavorite,
  updateItemWithChange, updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
/** Which row instance each save, kit member and pick is, and which order change placed it (row-instances.ts). */
const instances = (s: FixtureStore) => s.db.prepare("SELECT entity, row_key, identity, placed_by FROM agent_row_identities WHERE entity IN ('save','membership','pick') ORDER BY entity, row_key").all();
const instanceOf = (s: FixtureStore, entity: string, rowKey: string) => s.db.prepare("SELECT identity, placed_by FROM agent_row_identities WHERE entity=? AND row_key=?").get(entity, rowKey);

afterEach(() => { vi.useRealTimers(); });

describe("putting an undo back", () => {
  it("names only the picks its change named, not one the undo renumbered (Devin's review of 19e6b47, blocker 3)", () => {
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b, c] = ["A", "B", "C"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    const change = updatePicksWithChange(s, "cv1", (p) => { p.remove(b!); p.remove(c!); }).change;
    const x = userItem(s, "X");
    new PickStore(s).add("cv1", { itemId: x });
    const listed = () => new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]);
    // readChangeRows reads only the picks the change names.
    expect(Object.keys(readChangeRows(s, change)).sort()).toEqual(["boards", "chromes", "items", "memberships", "picks", "saves"]);
    expect(readChangeRows(s, change).picks).toEqual([null, null]); // B and C, both gone now
    const xWas = instanceOf(s, "pick", `cv1\u0000${x}\u0000`);
    const { counts, putBack } = revertAgentChangeWithPutBack(s, change);
    expect([counts.picks, listed()]).toEqual([2, [[a, 0], [b, 1], [c, 2], [x, 3]]]);
    // B and C go again. X, renumbered by the undo only to keep its place, is not the put-back's to move: the undo kept
    // its order change, and the put-back leaves it where it is.
    expect(putBack.rows.picks.map((d) => [d.before?.itemId ?? null, d.before?.ord ?? null, d.after?.itemId ?? null, d.after?.ord ?? null]))
      .toEqual([[null, null, b, 1], [null, null, c, 2]]);
    expect(putBack.rows.picks.map((d) => [typeof d.after?.identity, typeof d.after?.placedBy])).toEqual([["string", "string"], ["string", "string"]]);
    // Numbered right before the undo (after the change), with no stamp, media hold or record of the earlier format.
    expect(putBack.seq).toBeGreaterThan(change.seq!);
    expect([putBack.at, putBack.mediaHoldId, putBack.arrivals, putBack.orderHistory]).toEqual([undefined, undefined, undefined, undefined]);
    expect(instanceOf(s, "pick", `cv1\u0000${x}\u0000`)).toEqual(xWas);
    revertAgentChange(s, putBack);
    expect([listed(), instanceOf(s, "pick", `cv1\u0000${x}\u0000`)]).toEqual([[[a, 0], [x, 3]], xWas]);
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
    // The put-back names the save the merge made, as the merge left it, and the merge (so its revert stamps the target
    // board again); the board row itself is not one the merge named.
    expect([putBack.rows.boards, putBack.rows.saves.map((d) => [d.before?.boardId ?? null, d.after?.boardId ?? null]), putBack.merge]).toEqual([[], [[target.id, null]], change.merge]);
    expect(s.listSaves(target.id)).toEqual([]);
    vi.setSystemTime(new Date("2026-12-20T12:00:02.000Z"));
    revertAgentChange(s, putBack);
    expect([s.listSaves(target.id).map((r) => r.itemId), s.getBoard(target.id)!.updatedAt]).toEqual([["lib_00"], "2026-12-20T12:00:02.000Z"]);

    const picked = fixtureStore();
    picked.registerCanvas("cv1", "Canvas");
    const [, p2] = ["P1", "P2"].map((t) => { const id = userItem(picked, t); new PickStore(picked).add("cv1", { itemId: id }); return id; });
    const removal = updatePicksWithChange(picked, "cv1", (p) => p.remove(p2!)).change;
    new PickStore(picked).add("cv1", { itemId: p2! }); // put back by hand: the undo is refused
    const frozen = new PickStore(picked).list("cv1");
    expect(() => revertAgentChangeWithPutBack(picked, removal)).toThrow(UndoConflictError);
    expect(new PickStore(picked).list("cv1")).toEqual(frozen);
  });

  it("leaves the order and the instances of earlier changes as they were when the put-back is reverted (picks)", () => {
    // A B C D, remove A B, remove C D, add X Y, the agent reorders to Y X, undo C D. Undoing A B and reverting its
    // put-back must leave the canvas in its order, every pick the instance and order change it was, so the reorder
    // still undoes cleanly. The undo renumbers C D Y X to make room; the put-back does not name them, so they keep
    // those ords (and their order changes).
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const add = (t: string) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; };
    const [a, b, c, d] = ["A", "B", "C", "D"].map(add);
    const c1 = updatePicksWithChange(s, "cv1", (p) => { p.remove(a!); p.remove(b!); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.remove(d!); }).change;
    const [x, y] = ["X", "Y"].map(add);
    const c3 = updatePicksWithChange(s, "cv1", (p) => p.reorder([y!, x!].map((itemId) => ({ itemId })))).change;
    revertAgentChange(s, c2);
    const state = () => ({ listed: new PickStore(s).list("cv1").map((p) => p.itemId), instances: instances(s), reorder: checkAgentChangeRevert(s, c3) });
    const was = state();
    expect(new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord])).toEqual([[c, 0], [d, 1], [y, 2], [x, 3]]);
    expect(was.reorder).toEqual([]);
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(new PickStore(s).list("cv1").map((p) => p.itemId)).toEqual([a, b, c, d, y, x]);
    expect(putBack.rows.picks.map((d) => d.before?.itemId ?? d.after?.itemId)).toEqual([a, b]);
    revertAgentChange(s, putBack);
    expect(state()).toEqual(was);
    expect(new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord])).toEqual([[c, 2], [d, 3], [y, 4], [x, 5]]);
    // C and D were not on the canvas right before the reorder (their removal was undone after it), so nothing says
    // where X and Y sat among them: X and Y go back to their order then, first, and C and D follow, as rows added
    // since do.
    revertAgentChange(s, c3);
    expect(new PickStore(s).list("cv1").map((p) => p.itemId)).toEqual([x, y, c, d]);
  });

  it("leaves the instances of earlier changes as they were when the put-back is reverted (saves)", () => {
    // B is re-keyed by c0's undo (X took its key), then the agent moves it after X (c1). c1 is undone with a put-back
    // that is reverted: B is again the row c1 placed, so once c1 is undone again c0 reads as undone already.
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [a, b] = s.addSaves(board.id, ["lib_00", "lib_01"]);
    const c0 = removeSavesWithChange(s, [b!.id]).change;
    const [x] = s.addSaves(board.id, ["lib_02"]);
    revertAgentChange(s, c0);
    const c1 = moveSaveWithChange(s, b!.id, x!.id, null).change;
    const ids = () => s.db.prepare("SELECT id FROM saves WHERE board_id=? ORDER BY ord, id").all(board.id).map((r) => String(r.id));
    expect(ids()).toEqual([a!.id, x!.id, b!.id]);
    const was = instances(s);
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(ids()).toEqual([a!.id, b!.id, x!.id]);
    revertAgentChange(s, putBack);
    expect([ids(), instances(s)]).toEqual([[a!.id, x!.id, b!.id], was]);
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

  it("puts a canvas back in the order it listed, with no tie on ord left, a tie from older data included", () => {
    // B and X share ord 1 (written before undo kept ords apart). The agent's write numbers the canvas in the order it
    // lists first (B 1, X 2, X's move recorded), so neither the change nor its put-back ever holds a tie.
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b, x] = ["A", "B", "X"].map((t, i) => { vi.setSystemTime(new Date(Date.UTC(2026, 11, 20, 12, 0, i))); const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    s.db.prepare("UPDATE canvas_picks SET ord=1 WHERE item_id=?").run(x!);
    const c1 = updatePicksWithChange(s, "cv1", (p) => p.remove(a!)).change;
    const listed = () => new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]);
    expect(listed()).toEqual([[b, 1], [x, 2]]);
    expect(c1.rows.picks.map((d) => [d.before?.itemId, d.after?.itemId])).toEqual([[a, undefined]]);
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(listed()).toEqual([[a, 0], [b, 1], [x, 2]]);
    revertAgentChange(s, putBack);
    expect(listed()).toEqual([[b, 1], [x, 2]]);
  });

  it("puts back only the save its change named when the undo re-keyed it, and its revert leaves the board as it was", () => {
    // A B, the agent removes B, X takes B's key; the undo puts B back and re-keys it below X.
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [a, b] = s.addSaves(board.id, ["lib_00", "lib_01"]);
    const c0 = removeSavesWithChange(s, [b!.id]).change;
    const [x] = s.addSaves(board.id, ["lib_02"]);
    const ids = () => s.db.prepare("SELECT id FROM saves WHERE board_id=? ORDER BY ord, id").all(board.id).map((r) => String(r.id));
    const was = { ids: ids(), instances: instances(s) };
    const { putBack } = revertAgentChangeWithPutBack(s, c0);
    expect(ids()).toEqual([a!.id, b!.id, x!.id]);
    expect(putBack.rows.saves.map((d) => [d.before?.id ?? null, d.after?.id ?? null])).toEqual([[null, b!.id]]);
    revertAgentChange(s, putBack);
    expect({ ids: ids(), instances: instances(s) }).toEqual(was);
    revertAgentChange(s, c0);
    expect([ids(), checkAgentChangeRevert(s, c0).map((e) => e.code)]).toEqual([[a!.id, b!.id, x!.id], ["already_undone"]]);
  });

  it("puts back the kit member its change named when the undo re-keyed it, and its revert leaves the kit as it was", () => {
    // A B C, the agent deletes C, X joins the kit on C's old key; the undo puts C back and re-keys it below X.
    const s = fixtureStore(), kit = userItem(s, "Kit"), [a, b, c] = ["A", "B", "C"].map((t) => userItem(s, t));
    for (const itemId of [a!, b!, c!]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
    const c1 = deleteItemWithChange(s, c!)!.change;
    const x = s.addMembership({ kitId: kit, itemId: userItem(s, "X"), part: null, role: "member" });
    const members = () => s.listMemberships(kit).map((m) => [m.itemId, m.order]);
    const was = { members: members(), instances: instances(s) };
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(members().map(([id]) => id)).toEqual([a, b, c, x.itemId]);
    expect(putBack.rows.memberships.map((d) => [d.before?.itemId ?? null, d.after?.itemId ?? null])).toEqual([[null, c]]);
    revertAgentChange(s, putBack);
    expect({ members: members(), instances: instances(s) }).toEqual(was);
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

describe("a put-back applied after the undo", () => {
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)); };

  it("picks: A, the agent adds B, undo, a person adds X on B's old ord, then the put-back: A B X, and X's removal undoes in place", () => {
    at("2026-12-20T12:00:00.000Z");
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const add = (t: string) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; };
    const listed = () => new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]);
    const a = add("A"), b = userItem(s, "B");
    const c1 = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b }); }).change;
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    at("2026-12-20T12:00:01.000Z");
    const x = add("X");
    expect(listed()).toEqual([[a, 0], [x, 1]]);
    revertAgentChange(s, putBack);
    // B is back where it was, and X, which a person put on B's ord meanwhile, follows it on an ord of its own.
    expect(listed()).toEqual([[a, 0], [b, 1], [x, 2]]);
    revertAgentChange(s, updatePicksWithChange(s, "cv1", (w) => w.remove(x)).change);
    expect(listed()).toEqual([[a, 0], [b, 1], [x, 2]]);
  });

  it("picks: the picks the put-back renumbers keep their order change, so a later reorder of them still undoes", () => {
    // A, the agent adds B; undo; a person adds X and Y; the agent reorders them to A Y X. The put-back writes B back
    // on Y's ord, so Y and X move on, keeping the order change that placed them: the reorder still reads as the agent
    // left it.
    at("2026-12-20T12:00:00.000Z");
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const listed = () => new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord]);
    const [a, b, x, y] = ["A", "B", "X", "Y"].map((t) => userItem(s, t));
    new PickStore(s).add("cv1", { itemId: a! });
    at("2026-12-20T12:00:01.000Z");
    const c1 = updatePicksWithChange(s, "cv1", (w) => { w.add({ itemId: b! }); }).change;
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    at("2026-12-20T12:00:02.000Z");
    for (const id of [x!, y!]) new PickStore(s).add("cv1", { itemId: id });
    const cr = updatePicksWithChange(s, "cv1", (w) => w.reorder([{ itemId: a! }, { itemId: y! }, { itemId: x! }])).change;
    expect(listed()).toEqual([[a, 0], [y, 1], [x, 2]]);
    revertAgentChange(s, putBack);
    expect(listed()).toEqual([[a, 0], [b, 1], [y, 2], [x, 3]]);
    expect(checkAgentChangeRevert(s, cr)).toEqual([]);
    // X and Y go back to their order before the reorder, right after A, the one row there then. B was not on the canvas
    // then (its add was undone), so nothing says where it sat among them: it keeps its place after A and follows them.
    revertAgentChange(s, cr);
    expect(listed()).toEqual([[a, 0], [x, 1], [y, 2], [b, 3]]);
  });

  it("picks: a put-back of a reorder whose undo left the picks' ords as they were places them by their ords right before the undo (picks seed 555)", () => {
    // F G A B; the agent removes F and G (A2 B3), then reorders A B (A0 B1); a person adds C (C2). The reorder's undo
    // puts A and B back on 2 and 3 before C and numbers the canvas again: A0 B1 C2, the ords the reorder left, so its
    // put-back moves A and B back without changing their ords. Undoing the removal then puts F and G first and
    // renumbers A and B (F0 G1 A2 B3 C4). The put-back must place A and B by their ords right before its undo (0 and
    // 1, below C's 2), not by the ords they have now.
    at("2026-12-20T12:00:00.000Z");
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const add = (t: string) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; };
    const [f, g, a, b] = ["F", "G", "A", "B"].map(add);
    const listed = () => new PickStore(s).list("cv1").map((p) => p.itemId);
    const c0 = updatePicksWithChange(s, "cv1", (w) => { w.remove(f!); w.remove(g!); }).change;
    const c1 = updatePicksWithChange(s, "cv1", (w) => w.reorder([{ itemId: a! }, { itemId: b! }])).change;
    const c = add("C");
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    expect(putBack.rows.picks.map((d) => [d.before!.itemId, d.before!.ord, d.after!.ord, d.before!.placedBy !== d.after!.placedBy])).toEqual([[a, 0, 0, true], [b, 1, 1, true]]);
    revertAgentChange(s, c0);
    expect(new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord])).toEqual([[f, 0], [g, 1], [a, 2], [b, 3], [c, 4]]);
    revertAgentChange(s, putBack);
    // A and B go back first, as the reorder put them; F and G were not on the canvas then, and follow.
    expect(listed()).toEqual([a, b, f, g, c]);
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
  });

  it("saves: A, the agent adds B, undo, a person adds X on B's old key, then the put-back: A B X on distinct keys", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [a] = s.addSaves(board.id, ["lib_00"]);
    const { saves: [b], change: c1 } = addSavesWithChange(s, board.id, ["lib_01"]);
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    const [x] = s.addSaves(board.id, ["lib_02"]);
    expect(x!.order).toBe(b!.order);
    const boardOf = () => {
      const rows = s.db.prepare("SELECT id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(board.id).map((r) => ({ id: String(r.id), ord: String(r.ord) }));
      return { ids: rows.map((r) => r.id), distinct: new Set(rows.map((r) => r.ord)).size === rows.length };
    };
    revertAgentChange(s, putBack);
    expect(boardOf()).toEqual({ ids: [a!.id, b!.id, x!.id], distinct: true });
    expect(s.listSaves(board.id).find((r) => r.id === x!.id)!.order).toBe(x!.order); // the person's save keeps its key
    revertAgentChange(s, removeSavesWithChange(s, [x!.id]).change);
    expect(boardOf()).toEqual({ ids: [a!.id, b!.id, x!.id], distinct: true });
  });

  it("saves: the save the put-back moves keeps its history, so the agent's earlier move of it still undoes", () => {
    // A B C, the agent moves B to the end (A C B); undo (A B C); a person adds X, which takes B's moved key. The
    // put-back writes B back onto that key, so B moves before X: the move is recorded, and the agent's move still
    // reads as it left it.
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [a, b, c] = s.addSaves(board.id, ["lib_00", "lib_01", "lib_02"]);
    const ids = () => s.db.prepare("SELECT id FROM saves WHERE board_id=? ORDER BY ord, id").all(board.id).map((r) => String(r.id));
    const c1 = moveSaveWithChange(s, b!.id, c!.id, null).change;
    const moved = s.listSaves(board.id).find((r) => r.id === b!.id)!.order;
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    const [x] = s.addSaves(board.id, ["lib_03"]);
    expect(x!.order).toBe(moved);
    revertAgentChange(s, putBack);
    expect(ids()).toEqual([a!.id, c!.id, b!.id, x!.id]);
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    expect(ids()).toEqual([a!.id, b!.id, c!.id, x!.id]);
  });

  it("members: a kit member a put-back writes back onto a key a person's member took since goes right before it", () => {
    // Agent changes only remove kit members, so this change, which added M, is built by hand from one that removed it.
    const s = fixtureStore(), kit = userItem(s, "Kit"), [a, m] = ["A", "M"].map((t) => userItem(s, t));
    for (const itemId of [a!, m!]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
    const removed = deleteItemWithChange(s, m!)!.change;
    revertAgentChange(s, removed);
    const member = removed.rows.memberships[0]!.before!;
    const added = StoreAgentChangeSchema.parse({ ...removed, rows: { ...emptyRowDiffSet(), memberships: [{ before: null, after: member }] } });
    const { putBack } = revertAgentChangeWithPutBack(s, added);
    const x = s.addMembership({ kitId: kit, itemId: userItem(s, "X"), part: null, role: "member" });
    expect(x.order).toBe(member.order);
    revertAgentChange(s, putBack);
    const members = s.listMemberships(kit);
    expect(members.map((r) => r.itemId)).toEqual([a, m, x.itemId]);
    expect(new Set(members.map((r) => r.order)).size).toBe(3);
    expect(members.find((r) => r.itemId === x.itemId)!.order).toBe(x.order);
    // M is the row instance the put-back recorded, still placed by the order change it recorded: moving it off X's key
    // only kept its place.
    const was = putBack.rows.memberships[0]!.before!;
    expect(instanceOf(s, "membership", `${kit}\u0000${m}\u0000`)).toEqual({ identity: was.identity, placed_by: was.placedBy });
  });

  it("is not refused for dependents that were there already when the undo ran, but is for ones added since", () => {
    // A favorite of an item the agent deleted, and an item listing a board the agent deleted, were there all along.
    const s = fixtureStore(), fav = userItem(s, "Fav");
    setFavorite(s, fav, true);
    const { change: removedItem } = deleteItemWithChange(s, fav)!;
    const { putBack: itemBack } = revertAgentChangeWithPutBack(s, removedItem);
    expect(checkAgentChangeRevert(s, itemBack)).toEqual([]);
    revertAgentChange(s, itemBack);
    expect(s.getItem(fav)).toBeNull();

    const board = s.createBoard({ title: "Listed" }), lister = s.getItem(userItem(s, "Lister"))!;
    s.putItem({ ...lister, boards: [board.id] });
    const { change: removedBoard } = deleteBoardWithChange(s, board.id)!;
    const { putBack: boardBack } = revertAgentChangeWithPutBack(s, removedBoard);
    expect(checkAgentChangeRevert(s, boardBack)).toEqual([]);
    revertAgentChange(s, boardBack);
    expect(s.getBoard(board.id)).toBeNull();

    // A dependent added after the undo still stops the put-back, and only it is named.
    const again = userItem(s, "Again");
    setFavorite(s, again, true);
    const { putBack: againBack } = revertAgentChangeWithPutBack(s, deleteItemWithChange(s, again)!.change);
    const recipe = s.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.recipe)));
    if (recipe.kind !== "recipe") throw new Error("expected a recipe");
    const [first, ...rest] = recipe.payload.steps;
    s.putItem({ ...recipe, payload: { ...recipe.payload, steps: [{ ...first!, refs: [{ itemId: again, part: null }] }, ...rest] } });
    expect(checkAgentChangeRevert(s, againBack).map((c) => c.message)).toEqual([`item ${again} is used by item ${recipe.id} since this change`]);
  });

  it("is not empty when it only gives back which order change placed a row", () => {
    // A0 B1, remove A, the agent moves B to 0, undo A's removal (B is renumbered to 1, still placed by the move), then
    // undo the move: B keeps ord 1 but is placed by the order before the move again, which the put-back must give back.
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const [a, b] = ["A", "B"].map((t) => { const id = userItem(s, t); new PickStore(s).add("cv1", { itemId: id }); return id; });
    const c1 = updatePicksWithChange(s, "cv1", (w) => w.remove(a!)).change;
    const c2 = updatePicksWithChange(s, "cv1", (w) => w.reorder([{ itemId: b! }])).change;
    revertAgentChange(s, c1);
    expect(new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord])).toEqual([[a, 0], [b, 1]]);
    const was = instances(s);
    const { putBack } = revertAgentChangeWithPutBack(s, c2);
    const [d] = putBack.rows.picks;
    expect([putBack.rows.picks.length, d!.before!.ord, d!.after!.ord, d!.before!.placedBy === c2.rows.picks[0]!.after!.placedBy, d!.after!.placedBy === c2.rows.picks[0]!.before!.placedBy])
      .toEqual([1, 1, 1, true, true]);
    expect(isStoreChangeEmpty(putBack)).toBe(false);
    revertAgentChange(s, putBack);
    expect([instances(s), checkAgentChangeRevert(s, c2)]).toEqual([was, []]);
  });

  it("refuses, writing nothing, a put-back stored as earlier heads stored them (rows without identities or order changes, or with an order history)", () => {
    // As in "leaves the instances of earlier changes as they were (saves)", with the put-back as ae34573 to 19e6b47
    // stored it.
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [, b] = s.addSaves(board.id, ["lib_00", "lib_01"]);
    const c0 = removeSavesWithChange(s, [b!.id]).change;
    const [x] = s.addSaves(board.id, ["lib_02"]);
    revertAgentChange(s, c0);
    const c1 = moveSaveWithChange(s, b!.id, x!.id, null).change;
    const { putBack } = revertAgentChangeWithPutBack(s, c1);
    const strip = <T extends object>(r: T | null) => { if (!r) return r; const { identity: _i, placedBy: _p, ...rest } = r as T & { identity?: string; placedBy?: string }; return rest; };
    const noIdentities = { ...putBack, rows: { ...putBack.rows, saves: putBack.rows.saves.map((d) => ({ before: strip(d.before), after: strip(d.after) })) } };
    const withHistory = { ...putBack, orderHistory: [] };
    const all = () => ({ saves: s.db.prepare("SELECT * FROM saves ORDER BY id").all(), instances: instances(s), positions: s.db.prepare("SELECT * FROM agent_row_positions ORDER BY entity, row_key, seq").all() });
    const was = all();
    const refused = (c: StoreAgentChange) => { try { revertAgentChange(s, c); return []; } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; } };
    const noSeq = { ...putBack, seq: undefined };
    for (const [stored, entity] of [[noIdentities, "save"], [withHistory, "change"], [noSeq, "save"]] as const) {
      const conflicts = refused(StoreAgentChangeSchema.parse(stored));
      expect(conflicts.map((x) => [x.entity, x.code])).toEqual([[entity, "unsupported"]]);
      // putBackEvidenceProblem names, from the record alone, what the undo refuses it for.
      expect(putBackEvidenceProblem(stored)).toBe(conflicts[0]!.message);
    }
    expect(putBackEvidenceProblem(noIdentities)).toMatch(/before rows carried identities/);
    expect(putBackEvidenceProblem(withHistory)).toMatch(/with an order history/);
    expect(putBackEvidenceProblem(noSeq)).toMatch(/order change that placed them/);
    expect([putBackEvidenceProblem({ ...putBack, v: 99 }), putBackEvidenceProblem(putBack)]).toEqual(["it is not a change record this version can read", null]);
    expect(all()).toEqual(was);
    expect(checkAgentChangeRevert(s, putBack)).toEqual([]);
  });
});
