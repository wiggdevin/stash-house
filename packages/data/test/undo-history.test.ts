import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  UndoConflictError, buildUserItem, checkAgentChangeRevert, copyOrMoveSaves, deleteSavedItemsWithChange, moveSaveWithChange, previewDeleteSaves,
  removeSavesWithChange, revertAgentChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

afterEach(() => { vi.useRealTimers(); });

const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};
/** A board's saves as the board shows them: ids in order, and whether every key is its own. */
const board = (s: FixtureStore, id: string) => {
  const rows = s.db.prepare("SELECT id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(id).map((r) => ({ id: String(r.id), ord: String(r.ord) }));
  return { ids: rows.map((r) => r.id), keys: rows.map((r) => r.ord), distinct: new Set(rows.map((r) => r.ord)).size === rows.length };
};
const keyOf = (s: FixtureStore, saveId: string) => String(s.db.prepare("SELECT ord FROM saves WHERE id=?").get(saveId)!.ord);

describe("an earlier undo's re-key is followed only through an unbroken history", () => {
  it("does not read a save as untouched when a person's reorders put it back on a key an undo once moved it to", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" });
    const [a, x, c, e, f, d] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03", "lib_04", "lib_05"]);
    const c1 = moveSaveWithChange(s, x!.id, d!.id, null).change; // the agent moves x to the end
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change; // then to the front
    s.moveSave(a!.id, d!.id, null); // a person moves a to the end, onto x's key after c1
    revertAgentChange(s, c2); // x goes back to that key and is re-keyed off a, after it (a sat below x before c2)
    const first = keyOf(s, x!.id);
    expect([first !== c1.rows.saves[0]!.after!.order, checkAgentChangeRevert(s, c1)]).toEqual([true, []]);
    const c4 = moveSaveWithChange(s, x!.id, null, c!.id).change; // the agent moves x to the front again
    revertAgentChange(s, c4); // x back on that key
    expect([keyOf(s, x!.id), checkAgentChangeRevert(s, c1)]).toEqual([first, []]);
    // A person's own reorders: x to the front, then back after a, which lands it on the very key it had.
    s.moveSave(x!.id, null, c!.id); s.moveSave(e!.id, null, x!.id); s.moveSave(x!.id, a!.id, null);
    expect([keyOf(s, x!.id), board(s, b.id).ids]).toEqual([first, [e!.id, c!.id, f!.id, d!.id, a!.id, x!.id]]);
    const frozen = board(s, b.id);
    expect(checkAgentChangeRevert(s, c1).map((k) => [k.entity, k.id, k.code])).toEqual([["save", x!.id, "changed"]]);
    expect(conflictsOf(() => revertAgentChange(s, c1)).map((k) => k.code)).toEqual(["changed"]);
    expect(board(s, b.id)).toEqual(frozen);
  });

  it("does not read a save as untouched when a later agent move put it on a key an earlier undo moved it to", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" });
    const [a, x, c, e, f, d] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03", "lib_04", "lib_05"]);
    const c1 = moveSaveWithChange(s, x!.id, d!.id, null).change;
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change;
    s.moveSave(a!.id, d!.id, null);
    revertAgentChange(s, c2); // x re-keyed off a, after it
    const first = keyOf(s, x!.id);
    const c4 = moveSaveWithChange(s, x!.id, null, c!.id).change;
    revertAgentChange(s, c4);
    const c5 = moveSaveWithChange(s, x!.id, null, c!.id).change; // the agent moves x to the front,
    const c6 = moveSaveWithChange(s, x!.id, a!.id, null).change; // then back after a: on the key the first undo gave it
    expect(keyOf(s, x!.id)).toBe(first);
    const frozen = board(s, b.id);
    expect(checkAgentChangeRevert(s, c1).map((k) => [k.entity, k.id, k.code])).toEqual([["save", x!.id, "changed"]]);
    expect(board(s, b.id)).toEqual(frozen);
    // Undone newest first, x is placed by c1's order change again, and c1 undoes: x goes back after a, the save below
    // it before c1, wherever the person moved a since.
    revertAgentChange(s, c6);
    revertAgentChange(s, c5);
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    expect(board(s, b.id)).toMatchObject({ ids: [c!.id, e!.id, f!.id, d!.id, a!.id, x!.id], distinct: true });
  });

  it("drops a save's re-key history when a person reorders it, even back onto the re-keyed key", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = moveSaveWithChange(s, x!.id, c!.id, null).change;
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change;
    s.moveSave(a!.id, c!.id, null);
    revertAgentChange(s, c2); // x re-keyed off a: c, a, x
    const rekeyed = keyOf(s, x!.id);
    s.moveSave(x!.id, null, c!.id); s.moveSave(x!.id, a!.id, null); // a person moves x away and back after the same row
    expect(keyOf(s, x!.id)).toBe(rekeyed);
    const frozen = board(s, b.id);
    expect(conflictsOf(() => revertAgentChange(s, c1)).map((k) => k.code)).toEqual(["changed"]);
    expect(board(s, b.id)).toEqual(frozen);
  });

  it("follows the history again once every later agent move is undone, one of those undos having re-keyed", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" });
    const [a, x, c, d, e] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03", "lib_04"]);
    const c1 = moveSaveWithChange(s, x!.id, e!.id, null).change; // the agent moves x to the end: a c d e x
    const k1 = keyOf(s, x!.id);
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change; // then to the front: x a c d e
    s.moveSave(a!.id, e!.id, null); // a person moves a to the end, onto x's key after c1
    expect(keyOf(s, a!.id)).toBe(k1);
    revertAgentChange(s, c2); // x back on k1, re-keyed beside a
    const k1r = keyOf(s, x!.id);
    expect(k1r).not.toBe(k1);
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    const c4 = moveSaveWithChange(s, x!.id, null, c!.id).change; // x c d e a
    const k4 = keyOf(s, x!.id);
    const c5 = moveSaveWithChange(s, x!.id, d!.id, e!.id).change; // c d x e a
    s.moveSave(a!.id, null, c!.id); // the person moves a to the front, onto x's key after c4
    expect(keyOf(s, a!.id)).toBe(k4);
    revertAgentChange(s, c5); // x back on k4, re-keyed beside a: a newer move
    revertAgentChange(s, c4); // x back on k1r, where c4 took it from
    expect(keyOf(s, x!.id)).toBe(k1r);
    // Every agent move after c1 is undone and x sits where the undo of c2 left it: c1 still undoes.
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    // x goes back after a, the save below it before c1: the board's first order.
    expect(board(s, b.id)).toMatchObject({ ids: [a!.id, x!.id, c!.id, d!.id, e!.id], distinct: true });
  });

  it("still follows the history through an agent move that was undone in between", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c, d] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03"]);
    const c1 = moveSaveWithChange(s, x!.id, d!.id, null).change; // x to the end
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change; // x to the front
    s.moveSave(a!.id, d!.id, null);
    revertAgentChange(s, c2); // x re-keyed off a: c, d, a, x
    expect(board(s, b.id).ids).toEqual([c!.id, d!.id, a!.id, x!.id]);
    const c3 = moveSaveWithChange(s, x!.id, c!.id, d!.id).change; // the agent moves it again, between c and d
    expect(checkAgentChangeRevert(s, c1).map((k) => k.code)).toEqual(["changed"]); // c3 has it now
    revertAgentChange(s, c3);
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    // x goes back after a, the save below it before c1, wherever the person moved a since.
    expect(board(s, b.id)).toMatchObject({ ids: [c!.id, d!.id, a!.id, x!.id], distinct: true });
  });
});

describe("rows added since are told apart by when they arrived, not by their time or key", () => {
  it("keeps restored kit members together when a gap below them and the kit's tail were filled since", () => {
    const s = fixtureStore(), here = s.createBoard({ title: "Here" });
    const kit = userItem(s, "Kit"), [o, gap, r1, r2, t] = ["O", "Gap", "R1", "R2", "T"].map((title) => userItem(s, title));
    for (const itemId of [o!, gap!, r1!, r2!, t!]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
    s.deleteItem(gap!); // a gap below the members the change removes
    const saveIds = s.addSaves(here.id, [r1!, r2!]).map((x) => x.id);
    const { confirmation } = previewDeleteSaves(s, { boardId: here.id, saveIds });
    const { change } = deleteSavedItemsWithChange(s, { boardId: here.id, saveIds, confirmation });
    s.deleteItem(t!); // and the kit's last member goes too
    const [n1, n2] = ["N1", "N2"].map((title) => s.addMembership({ kitId: kit, itemId: userItem(s, title), part: null, role: "member" }));
    revertAgentChange(s, change);
    const members = s.listMemberships(kit);
    expect(members.map((m) => m.itemId)).toEqual([o, r1, r2, n1!.itemId, n2!.itemId]);
    expect(new Set(members.map((m) => m.order)).size).toBe(5);
    expect(members.slice(3).map((m) => m.order)).toEqual([n1!.order, n2!.order]);
  });

  it("keeps restored saves together before saves moved in from another board since, which keep their older save time", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), other = s.createBoard({ title: "Other" });
    const [a, r1, r2] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    s.addSaves(other.id, ["lib_03", "lib_04"]); // saved before the change
    const { change } = removeSavesWithChange(s, [r1!.id, r2!.id]);
    copyOrMoveSaves(s, { boardId: other.id, saveIds: s.listSaves(other.id).map((x) => x.id), destinationId: b.id, move: true });
    const moved = s.listSaves(b.id).filter((x) => x.id !== a!.id);
    expect(moved.every((x) => x.savedAt <= change.at!)).toBe(true);
    revertAgentChange(s, change);
    expect(board(s, b.id)).toMatchObject({ ids: [a!.id, r1!.id, r2!.id, ...moved.map((x) => x.id)], distinct: true });
    expect(moved.map((x) => keyOf(s, x.id))).toEqual(moved.map((x) => x.order));
  });

  it("keeps restored saves together before saves added since in the change's own millisecond", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z"));
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, r1, r2] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const { change } = removeSavesWithChange(s, [r1!.id, r2!.id]);
    const [n1, n2] = s.addSaves(b.id, ["lib_03", "lib_04"]);
    expect([n1!.savedAt, n2!.savedAt]).toEqual([change.at, change.at]);
    revertAgentChange(s, change);
    expect(board(s, b.id)).toMatchObject({ ids: [a!.id, r1!.id, r2!.id, n1!.id, n2!.id], distinct: true });
    expect([keyOf(s, n1!.id), keyOf(s, n2!.id)]).toEqual([n1!.order, n2!.order]);
  });
});
