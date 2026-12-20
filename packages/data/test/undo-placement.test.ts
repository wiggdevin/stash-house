import { generateKeyBetween } from "fractional-indexing";
import { describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, DEFAULT_CHROME_CONFIG, emptyRowDiffSet, type CanvasChromeConfig, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  ChromeStore, ReceiptStore, UndoConflictError, addSavesWithChange, buildUserItem, checkAgentChangeRevert, deleteItemWithChange, deleteSavedItemsWithChange, moveSaveWithChange, previewDeleteSaves,
  readChromeRow, readItemMembershipRows, removeSavesWithChange, revertAgentChange, setChromeWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

const hidden = (id: string): CanvasChromeConfig => ({ ...DEFAULT_CHROME_CONFIG, tools: DEFAULT_CHROME_CONFIG.tools.map((t) => (t.id === id ? { ...t, hidden: true } : t)) });
/** Waits for the clock's next millisecond, so rows saved now are saved after the change just made (its `at`). */
const nextMillisecond = () => { const t = Date.now(); while (Date.now() <= t) { /* under a millisecond */ } };
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};
/** A board's saves as the board shows them: ids in order, and their keys. */
const board = (s: FixtureStore, id: string) => {
  const rows = s.db.prepare("SELECT id, ord FROM saves WHERE board_id=? ORDER BY ord, id").all(id).map((r) => ({ id: String(r.id), ord: String(r.ord) }));
  return { ids: rows.map((r) => r.id), keys: rows.map((r) => r.ord), distinct: new Set(rows.map((r) => r.ord)).size === rows.length };
};
const keyOf = (s: FixtureStore, saveId: string) => String(s.db.prepare("SELECT ord FROM saves WHERE id=?").get(saveId)!.ord);

describe("toolbar chrome undo", () => {
  it("records no row for a save of the config it already holds, so its undo cannot overwrite a later edit", () => {
    const s = fixtureStore();
    new ChromeStore(s).set(hidden("snap"), "default");
    const same = setChromeWithChange(s, hidden("snap"), "default");
    expect(same.change.rows.chromes).toEqual([]);
    new ChromeStore(s).set(hidden("lock"), "default");
    revertAgentChange(s, same.change);
    expect(new ChromeStore(s).get("default")!.tools.find((t) => t.id === "lock")!.hidden).toBe(true);
  });

  it("leaves a later edit alone when undoing a stored stamp-only change", () => {
    const s = fixtureStore();
    new ChromeStore(s).set(hidden("snap"), "default");
    const before = readChromeRow(s, "default")!, stamp = "2030-01-01T00:00:00.000Z";
    // What an older build recorded for a save of the same config: only the stamps moved.
    const after = { ...before, configJson: JSON.stringify({ ...JSON.parse(before.configJson), updatedAt: stamp }), updatedAt: stamp };
    const stale: StoreAgentChange = { v: 2, kind: "store", action: "update_chrome", rows: { ...emptyRowDiffSet(), chromes: [{ before, after }] } };
    new ChromeStore(s).set(hidden("lock"), "default");
    const later = readChromeRow(s, "default");
    expect(revertAgentChange(s, stale)).toMatchObject({ chromes: 1 });
    expect(readChromeRow(s, "default")).toEqual(later);
  });

  it("refuses a stored stamp-only change after the toolbar was reset, writing nothing", () => {
    const s = fixtureStore();
    new ChromeStore(s).set(hidden("snap"), "default");
    const before = readChromeRow(s, "default")!, stamp = "2030-01-01T00:00:00.000Z";
    const after = { ...before, configJson: JSON.stringify({ ...JSON.parse(before.configJson), updatedAt: stamp }), updatedAt: stamp };
    const stale: StoreAgentChange = { v: 2, kind: "store", action: "update_chrome", rows: { ...emptyRowDiffSet(), chromes: [{ before, after }] } };
    expect(new ChromeStore(s).reset("default")).toBe(true);
    // An edit that changed no field still names its row: one gone since is a conflict, and nothing comes back
    // (Devin's review of 19e6b47: an empty field diff still checks the instance exists).
    expect(conflictsOf(() => revertAgentChange(s, stale)).map((k) => k.code)).toEqual(["missing"]);
    expect(readChromeRow(s, "default")).toBeNull();
  });
});

describe("order keys an undo writes back", () => {
  it("puts a reordered save back before a save added since, without sharing its key or moving it", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [x, y, z] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const { change } = moveSaveWithChange(s, z!.id, null, x!.id);
    expect(change.rows.saves).toHaveLength(1);
    nextMillisecond();
    const [late] = s.addSaves(b.id, ["lib_03"]);
    expect(keyOf(s, late!.id)).toBe(change.rows.saves[0]!.before!.order); // the new save took the moved save's old key
    const lateKey = keyOf(s, late!.id), keep = [keyOf(s, x!.id), keyOf(s, y!.id)];
    revertAgentChange(s, change);
    expect(board(s, b.id)).toMatchObject({ ids: [x!.id, y!.id, z!.id, late!.id], distinct: true });
    expect([keyOf(s, x!.id), keyOf(s, y!.id), keyOf(s, late!.id)]).toEqual([...keep, lateKey]);
  });

  it("puts removed saves back together before the saves added since, and a repeat undo says it is done", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, r1, r2] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const { change } = removeSavesWithChange(s, [r1!.id, r2!.id]);
    nextMillisecond();
    const [n1, n2] = s.addSaves(b.id, ["lib_03", "lib_04"]);
    // Keys are generated the same way, so the new saves hold exactly the removed saves' keys.
    expect([keyOf(s, n1!.id), keyOf(s, n2!.id)]).toEqual([r1!.order, r2!.order]);
    revertAgentChange(s, change);
    expect(board(s, b.id)).toMatchObject({ ids: [a!.id, r1!.id, r2!.id, n1!.id, n2!.id], distinct: true });
    expect([keyOf(s, a!.id), keyOf(s, n1!.id), keyOf(s, n2!.id)]).toEqual([a!.order, r1!.order, r2!.order]);
    // The put-back rows moved keys to make room; they are still this change's rows, so it reads as undone.
    const frozen = board(s, b.id);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => c.code)).toEqual(["already_undone"]);
    expect(board(s, b.id)).toEqual(frozen);
  });

  it("without a commit time, still never leaves a put-back save tied with another", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, r] = s.addSaves(b.id, ["lib_00", "lib_01"]);
    const { at: _at, ...legacy } = removeSavesWithChange(s, [r!.id]).change;
    const [n] = s.addSaves(b.id, ["lib_02"]);
    revertAgentChange(s, legacy);
    expect(board(s, b.id)).toMatchObject({ ids: [a!.id, r!.id, n!.id], distinct: true });
    expect(keyOf(s, n!.id)).toBe(r!.order);
  });

  it("puts a kit member back in its place when a member added since took its key", () => {
    const s = fixtureStore(), here = s.createBoard({ title: "Here" });
    const kit = userItem(s, "Kit"), first = userItem(s, "First"), gone = userItem(s, "Gone");
    s.addMembership({ kitId: kit, itemId: first, part: null, role: "member" });
    s.addMembership({ kitId: kit, itemId: gone, part: null, role: "member" });
    const [save] = s.addSaves(here.id, [gone]);
    const { confirmation } = previewDeleteSaves(s, { boardId: here.id, saveIds: [save!.id] });
    const { change } = deleteSavedItemsWithChange(s, { boardId: here.id, saveIds: [save!.id], confirmation });
    const goneKey = change.rows.memberships.find((m) => m.before?.itemId === gone)!.before!.order;
    const added = s.addMembership({ kitId: kit, itemId: userItem(s, "Added"), part: null, role: "member" });
    expect(added.order).toBe(goneKey);
    revertAgentChange(s, change);
    const members = s.listMemberships(kit);
    expect(members.map((m) => m.itemId)).toEqual([first, gone, added.itemId]);
    expect(new Set(members.map((m) => m.order)).size).toBe(3);
    expect(members[2]!.order).toBe(added.order);
  });

  it("puts two kit members back together, before a member added since that took the first one's key", () => {
    const s = fixtureStore(), here = s.createBoard({ title: "Here" });
    const kit = userItem(s, "Kit"), first = userItem(s, "First"), g1 = userItem(s, "Gone 1"), g2 = userItem(s, "Gone 2");
    const firstKey = [first, g1, g2].map((itemId) => s.addMembership({ kitId: kit, itemId, part: null, role: "member" }).order)[0];
    const saves = s.addSaves(here.id, [g1, g2]), saveIds = saves.map((x) => x.id);
    const { confirmation } = previewDeleteSaves(s, { boardId: here.id, saveIds });
    const { change } = deleteSavedItemsWithChange(s, { boardId: here.id, saveIds, confirmation });
    const g1Key = change.rows.memberships.find((m) => m.before?.itemId === g1)!.before!.order;
    const added = s.addMembership({ kitId: kit, itemId: userItem(s, "Added"), part: null, role: "member" });
    expect(added.order).toBe(g1Key);
    revertAgentChange(s, change);
    const members = s.listMemberships(kit);
    expect(members.map((m) => m.itemId)).toEqual([first, g1, g2, added.itemId]);
    expect(new Set(members.map((m) => m.order)).size).toBe(4);
    expect([members[0]!.order, members[3]!.order]).toEqual([firstKey, added.order]);
  });

  it("puts a save that was moved in from another board after the save undo brings back on the same key", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), other = s.createBoard({ title: "Other" });
    const [a, r] = s.addSaves(b.id, ["lib_00", "lib_01"]), [m] = s.addSaves(other.id, ["lib_02"]);
    const { change } = removeSavesWithChange(s, [r!.id]);
    nextMillisecond();
    // Moved here later onto the removed save's key; a moved save keeps the time it was first saved, before the change.
    s.db.prepare("UPDATE saves SET board_id=?, ord=? WHERE id=?").run(b.id, r!.order, m!.id);
    expect(String(s.db.prepare("SELECT saved_at FROM saves WHERE id=?").get(m!.id)!.saved_at) <= change.at!).toBe(true);
    revertAgentChange(s, change);
    expect(board(s, b.id)).toMatchObject({ ids: [a!.id, r!.id, m!.id], distinct: true });
    expect([keyOf(s, a!.id), keyOf(s, m!.id)]).toEqual([a!.order, r!.order]);
  });

  it("puts a reordered save back before a save moved onto the key it left, sharing no key", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c, y] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03"]);
    const { change } = moveSaveWithChange(s, x!.id, c!.id, y!.id);
    s.moveSave(y!.id, a!.id, c!.id);
    expect(keyOf(s, y!.id)).toBe(x!.order); // the key x left
    revertAgentChange(s, change);
    expect(board(s, b.id)).toMatchObject({ ids: [a!.id, x!.id, y!.id, c!.id], distinct: true });
    expect([keyOf(s, a!.id), keyOf(s, y!.id), keyOf(s, c!.id)]).toEqual([a!.order, x!.order, c!.order]);
  });
});

describe("undo after an earlier undo re-keyed a row", () => {
  it("undoes two reorders of one save newest first when the later undo had to re-key it off an older save", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = moveSaveWithChange(s, x!.id, c!.id, null).change; // x to the end
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change; // x to the front
    s.moveSave(a!.id, c!.id, null); // a person moves a to the end, onto the key x had after c1
    expect(keyOf(s, a!.id)).toBe(c1.rows.saves[0]!.after!.order);
    revertAgentChange(s, c2);
    expect(keyOf(s, x!.id)).not.toBe(keyOf(s, a!.id)); // re-keyed off a
    // A repeat of the same undo reads the re-keyed save as where it put it: done already, not changed since.
    expect(conflictsOf(() => revertAgentChange(s, c2)).map((k) => k.code)).toEqual(["already_undone"]);
    // c1 still reads x as the row it moved: the re-key kept the order change that placed it.
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    // x goes back after a, the save below it before c1, wherever the person moved a since (C A X: a is last now).
    expect(board(s, b.id)).toMatchObject({ ids: [c!.id, a!.id, x!.id], distinct: true });
    expect(conflictsOf(() => revertAgentChange(s, c1)).map((k) => k.code)).toEqual(["already_undone"]);
  });

  it("undoes a remove and an earlier reorder of the same save in one go after the remove's undo re-keyed it", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = moveSaveWithChange(s, x!.id, c!.id, null).change;
    const c2 = removeSavesWithChange(s, [x!.id]).change;
    s.moveSave(a!.id, c!.id, null);
    s.transaction(() => { revertAgentChange(s, c2); revertAgentChange(s, c1); });
    // x goes back after a, the save below it before c1, wherever the person moved a since.
    expect(board(s, b.id)).toMatchObject({ ids: [c!.id, a!.id, x!.id], distinct: true });
    // c1's undo placed x anew (its order change from before c1), so c2's undo no longer reads as done: x is there, by
    // another order change than the one c2 removed.
    expect([conflictsOf(() => revertAgentChange(s, c2)), conflictsOf(() => revertAgentChange(s, c1))].map((cs) => cs.map((k) => k.code))).toEqual([["occupied"], ["already_undone"]]);
  });

  it("follows a save through two undo re-keys, with another change moved and undone in between", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c, d] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03"]);
    const c1 = moveSaveWithChange(s, x!.id, d!.id, null).change; // x to the end
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change; // x to the front
    s.moveSave(a!.id, d!.id, null); // onto the key x had after c1
    revertAgentChange(s, c2); // x re-keyed off a, after it
    const between = keyOf(s, x!.id);
    expect([board(s, b.id).ids, between !== c1.rows.saves[0]!.after!.order]).toEqual([[c!.id, d!.id, a!.id, x!.id], true]);
    const c3 = moveSaveWithChange(s, x!.id, null, c!.id).change; // the agent moves x again
    s.moveSave(c!.id, a!.id, null); // a person puts c where x was
    expect(keyOf(s, c!.id)).toBe(between);
    revertAgentChange(s, c3); // x re-keyed a second time, off c
    expect([keyOf(s, x!.id) !== between, board(s, b.id).distinct]).toEqual([true, true]);
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    // x goes back after a, the save below it before c1 (d and a moved since; c sat above it).
    expect(board(s, b.id)).toMatchObject({ ids: [d!.id, a!.id, x!.id, c!.id], distinct: true });
    expect(conflictsOf(() => revertAgentChange(s, c1)).map((k) => k.code)).toEqual(["already_undone"]);
  });

  it("does not follow a key move made before a later change, even when a person puts the save back on that key", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = moveSaveWithChange(s, x!.id, c!.id, null).change;
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change;
    s.moveSave(a!.id, c!.id, null);
    revertAgentChange(s, c2); // x re-keyed off a: the move is recorded from c1's key to x's new key
    const moved = keyOf(s, x!.id), old = c1.rows.saves[0]!.after!.order;
    s.moveSave(x!.id, null, c!.id); s.moveSave(a!.id, x!.id, c!.id);
    const c3 = moveSaveWithChange(s, x!.id, c!.id, null).change; // a new agent move, onto that old key
    expect([keyOf(s, x!.id), c3.seq! > c2.seq!]).toEqual([old, true]);
    // A person's write puts x back on the exact key the undo had moved it to.
    s.db.prepare("UPDATE saves SET ord=? WHERE id=?").run(moved, x!.id);
    expect([board(s, b.id).ids, keyOf(s, x!.id)]).toEqual([[a!.id, c!.id, x!.id], moved]);
    const frozen = board(s, b.id);
    expect(conflictsOf(() => revertAgentChange(s, c3)).map((k) => k.code)).toEqual(["changed"]);
    expect(board(s, b.id)).toEqual(frozen);
  });

  it("does not follow an older undo's key move when a person's one move lands on its key", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" });
    const [p, q, w, z, x] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02", "lib_03", "lib_04"]);
    const cU = moveSaveWithChange(s, x!.id, null, p!.id).change;
    s.removeSaves([z!.id]); nextMillisecond();
    const [n1, n2] = s.addSaves(b.id, ["lib_05", "lib_06"]); s.removeSaves([n1!.id]);
    revertAgentChange(s, cU); // re-keys x and records the move
    s.moveSave(q!.id, x!.id, n2!.id); s.removeSaves([n2!.id]); s.moveSave(x!.id, null, p!.id);
    const c = moveSaveWithChange(s, x!.id, q!.id, null).change;
    s.moveSave(x!.id, w!.id, q!.id); // one move by a person, onto the key the old undo moved x to
    const frozen = board(s, b.id);
    expect(checkAgentChangeRevert(s, c).map((k) => k.code)).toEqual(["changed"]);
    expect(conflictsOf(() => revertAgentChange(s, c)).map((k) => k.code)).toEqual(["changed"]);
    expect(board(s, b.id)).toEqual(frozen);
  });

  it("numbers changes in order even within one millisecond, and a change without a number follows no key move", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = moveSaveWithChange(s, x!.id, c!.id, null).change;
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change;
    expect(c2.seq).toBe(c1.seq! + 1);
    s.moveSave(a!.id, c!.id, null);
    revertAgentChange(s, c2);
    const { seq: _seq, ...unnumbered } = c1;
    // Without its number a change cannot say where the rows it moved go back: refused, not guessed.
    expect(conflictsOf(() => revertAgentChange(s, unnumbered)).map((k) => k.code)).toEqual(["unsupported"]);
    revertAgentChange(s, c1);
    expect(board(s, b.id).ids).toEqual([c!.id, a!.id, x!.id]);
  });

  it("does not read a save a person moved after the re-key as untouched", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, x, c] = s.addSaves(b.id, ["lib_00", "lib_01", "lib_02"]);
    const c1 = moveSaveWithChange(s, x!.id, c!.id, null).change;
    const c2 = moveSaveWithChange(s, x!.id, null, a!.id).change;
    s.moveSave(a!.id, c!.id, null);
    revertAgentChange(s, c2);
    expect(board(s, b.id).ids).toEqual([c!.id, a!.id, x!.id]);
    s.moveSave(x!.id, c!.id, a!.id); // a person moves it between c and a
    const frozen = board(s, b.id);
    expect(conflictsOf(() => revertAgentChange(s, c1)).map((k) => k.code)).toEqual(["changed"]);
    expect(board(s, b.id)).toEqual(frozen);
  });

  it("keeps restored kit members together when the kit's last members were removed before a member was added", () => {
    const s = fixtureStore(), here = s.createBoard({ title: "Here" });
    const kit = userItem(s, "Kit"), o = userItem(s, "O"), r1 = userItem(s, "R1"), r2 = userItem(s, "R2"), t = userItem(s, "T");
    const tailKey = [o, r1, r2, t].map((itemId) => s.addMembership({ kitId: kit, itemId, part: null, role: "member" }).order)[3]!;
    const saveIds = s.addSaves(here.id, [r1, r2]).map((x) => x.id);
    const { confirmation } = previewDeleteSaves(s, { boardId: here.id, saveIds });
    const { change } = deleteSavedItemsWithChange(s, { boardId: here.id, saveIds, confirmation });
    s.deleteItem(t); // the kit's last member when the change committed is gone, so the next member lands below it
    const n = s.addMembership({ kitId: kit, itemId: userItem(s, "N"), part: null, role: "member" });
    expect(n.order <= tailKey).toBe(true);
    revertAgentChange(s, change);
    const members = s.listMemberships(kit);
    expect(members.map((m) => m.itemId)).toEqual([o, r1, r2, n.itemId]);
    expect(new Set(members.map((m) => m.order)).size).toBe(4);
  });

  it("keeps a kit member's place when its key was added again and removed before its undo", () => {
    const s = fixtureStore(), kit = userItem(s, "Kit"), first = userItem(s, "First"), a = userItem(s, "A"), b = userItem(s, "B");
    for (const itemId of [first, a, b]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
    const c1 = deleteItemWithChange(s, b)!.change;
    const aItem = s.getItem(a)!, c2 = deleteItemWithChange(s, a)!.change;
    expect(c2.arrivals).toBeUndefined();
    expect(c2.rows.memberships.map((d) => [d.before!.itemId, typeof d.before!.identity, typeof d.before!.placedBy])).toEqual([[a, "string", "string"]]);
    // A person puts A back, adds it to the kit again and deletes it again: that was another member on A's key.
    s.putItem(aItem);
    s.addMembership({ kitId: kit, itemId: a, part: null, role: "member" });
    s.deleteItem(a);
    revertAgentChange(s, c2);
    revertAgentChange(s, c1);
    expect(s.listMemberships(kit).map((m) => m.itemId)).toEqual([first, a, b]);
  });

  it("keeps a re-keyed kit member's undo history through its key being used again, once the member is put back", () => {
    const s = fixtureStore(), kit = userItem(s, "Kit"), f = userItem(s, "F"), a = userItem(s, "A"), b = userItem(s, "B");
    for (const itemId of [f, a, b]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
    const key = (itemId: string) => s.listMemberships(kit).find((m) => m.itemId === itemId)?.order ?? null;
    // m1: an order edit of member A, to after B (no wrapper records one yet; undo takes it like any row edit). It
    // takes its number before it writes, as every change does, and records A with its identity and order change.
    const m1 = s.transaction((): StoreAgentChange => {
      s.ensureAgentFirstTables();
      const read = () => readItemMembershipRows(s, a).find((m) => m.kitId === kit)!;
      const seq = Number(s.db.prepare("INSERT INTO agent_change_seq (workspace_id, n) VALUES (?, 1) ON CONFLICT(workspace_id) DO UPDATE SET n = n + 1 RETURNING n").get(s.scope.workspaceId)!.n);
      const before = read();
      s.db.prepare("UPDATE memberships SET ord=? WHERE kit_id=? AND item_id=?").run(generateKeyBetween(key(b), null), kit, a);
      return { v: 2, kind: "store", action: "update_item", rows: { ...emptyRowDiffSet(), memberships: [{ before, after: read() }] }, seq };
    });
    expect(m1.rows.memberships[0]!.after!.placedBy).not.toBe(m1.rows.memberships[0]!.before!.placedBy);
    const aItem = s.getItem(a)!, c2 = deleteItemWithChange(s, a)!.change;
    s.addMembership({ kitId: kit, itemId: userItem(s, "N"), part: null, role: "member" }); // takes A's key
    revertAgentChange(s, c2); // A back, re-keyed before N
    expect(checkAgentChangeRevert(s, m1)).toEqual([]);
    const c3 = deleteItemWithChange(s, a)!.change;
    // A person puts A back, adds it to the kit again (the same key) and deletes it again.
    s.putItem(aItem);
    s.addMembership({ kitId: kit, itemId: a, part: null, role: "member" });
    s.deleteItem(a);
    revertAgentChange(s, c3);
    expect(checkAgentChangeRevert(s, m1)).toEqual([]);
    revertAgentChange(s, m1);
    expect(s.listMemberships(kit).map((m) => m.itemId).slice(0, 3)).toEqual([f, a, b]);
  });

  it("keeps restored kit members together when members added since filled a gap below them", () => {
    const s = fixtureStore(), here = s.createBoard({ title: "Here" });
    const kit = userItem(s, "Kit"), o = userItem(s, "O"), r1 = userItem(s, "R1"), r2 = userItem(s, "R2"), r3 = userItem(s, "R3");
    for (const itemId of [o, r1, r2, r3]) s.addMembership({ kitId: kit, itemId, part: null, role: "member" });
    s.deleteItem(r1); // removed outside any change, leaving a gap
    const saveIds = s.addSaves(here.id, [r2, r3]).map((x) => x.id);
    const { confirmation } = previewDeleteSaves(s, { boardId: here.id, saveIds });
    const { change } = deleteSavedItemsWithChange(s, { boardId: here.id, saveIds, confirmation });
    expect(s.listMemberships(kit).map((m) => m.itemId)).toEqual([o]); // only O is left below the members the change removed
    const added = ["N1", "N2", "N3"].map((t) => s.addMembership({ kitId: kit, itemId: userItem(s, t), part: null, role: "member" }));
    revertAgentChange(s, change);
    const members = s.listMemberships(kit);
    expect(members.map((m) => m.itemId)).toEqual([o, r2, r3, ...added.map((m) => m.itemId)]);
    expect(new Set(members.map((m) => m.order)).size).toBe(6);
    expect(members.slice(3).map((m) => m.order)).toEqual(added.map((m) => m.order));
  });
});

describe("undoing an add after the save moved", () => {
  it("removes a save the agent added and then moved, undone newest first past a save added since", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a, c] = s.addSaves(b.id, ["lib_00", "lib_01"]);
    const start = board(s, b.id);
    const { change: add, saves: [x] } = addSavesWithChange(s, b.id, ["lib_02"]);
    const { change: move } = moveSaveWithChange(s, x!.id, null, a!.id);
    nextMillisecond();
    const [late] = s.addSaves(b.id, ["lib_03"]);
    expect(keyOf(s, late!.id)).toBe(x!.order); // the key the added save had before it moved
    // Undoing the move re-keys the save off the later one; the add's undo still finds it as its own.
    s.transaction(() => { revertAgentChange(s, move); revertAgentChange(s, add); });
    expect(board(s, b.id)).toEqual({ ids: [...start.ids, late!.id], keys: [...start.keys, x!.order], distinct: true });
    expect(s.getSave(x!.id)).toBeNull();
    expect([a!.id, c!.id].map((id) => keyOf(s, id))).toEqual(start.keys);
  });

  it("removes a save the agent added after someone else moved it", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), [a] = s.addSaves(b.id, ["lib_00", "lib_01"]);
    const { change, saves: [x] } = addSavesWithChange(s, b.id, ["lib_02"]);
    s.moveSave(x!.id, null, a!.id);
    revertAgentChange(s, change);
    expect(s.getSave(x!.id)).toBeNull();
    // An edit of the save is still a conflict: the add's undo would throw it away.
    const again = addSavesWithChange(s, b.id, ["lib_02"]);
    s.db.prepare("UPDATE saves SET note='mine' WHERE id=?").run(again.saves[0]!.id);
    expect(conflictsOf(() => revertAgentChange(s, again.change)).map((c) => c.code)).toEqual(["changed"]);
  });
});

describe("lazily created tables", () => {
  it("creates them again after a transaction that first made them rolled back", () => {
    const s = fixtureStore();
    expect(() => s.transaction(() => { s.ensureAgentFirstTables(); throw new Error("rolled back"); })).toThrow("rolled back");
    expect(s.db.prepare("SELECT name FROM sqlite_master WHERE name='agent_receipts'").get()).toBeUndefined();
    expect(new ReceiptStore(s).record({ runId: "r_1", scope: "library", summary: "x", changes: [] }).runId).toBe("r_1");
  });

  it("counts tables made in a transaction that committed as ready, without running their DDL again", () => {
    const s = fixtureStore();
    s.transaction(() => { s.ensureAgentFirstTables(); s.ensureAssistantTables(); });
    const exec = vi.spyOn(s.db, "exec");
    s.ensureAgentFirstTables(); s.ensureAssistantTables();
    expect(exec).not.toHaveBeenCalled();
  });

  it("makes them again after SQLite rolled the transaction that made them back on its own", () => {
    const s = fixtureStore(), has = () => s.db.prepare("SELECT name FROM sqlite_master WHERE name='agent_receipts'").get() !== undefined;
    const pages = Number(s.db.prepare("PRAGMA page_count").get()!.page_count);
    s.db.exec(`PRAGMA max_page_count=${pages + 40}`); // the disk fills up mid-transaction
    expect(() => s.transaction(() => { s.ensureAgentFirstTables(); new ReceiptStore(s).trashEntity("item", "u_x", { big: "x".repeat(2_000_000) }); })).toThrow("database or disk is full");
    expect([s.db.isTransaction, has()]).toEqual([false, false]);
    s.db.exec("PRAGMA max_page_count=1073741823");
    s.transaction(() => undefined);
    expect(new ReceiptStore(s).list()).toEqual([]);
    expect(has()).toBe(true);
  });

  it("makes them again in the outer transaction after the savepoint that made them rolled back", () => {
    const s = fixtureStore(), has = () => s.db.prepare("SELECT name FROM sqlite_master WHERE name='agent_receipts'").get() !== undefined;
    const receipt = s.transaction(() => {
      expect(() => s.transaction(() => { s.ensureAgentFirstTables(); throw new Error("inner"); })).toThrow("inner");
      expect(has()).toBe(false);
      return new ReceiptStore(s).record({ runId: "r_2", scope: "library", summary: "x", changes: [] });
    });
    expect([has(), new ReceiptStore(s).get(receipt.id)?.runId]).toEqual([true, "r_2"]);
  });
});
