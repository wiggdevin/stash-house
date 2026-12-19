import { describe, expect, it } from "vitest";
import { CreateItemInputSchema, DEFAULT_CHROME_CONFIG, emptyRowDiffSet, type CanvasChromeConfig, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  ChromeStore, ReceiptStore, UndoConflictError, buildUserItem, deleteSavedItemsWithChange, moveSaveWithChange, previewDeleteSaves, readChromeRow,
  removeSavesWithChange, revertAgentChange, setChromeWithChange,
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
});

describe("lazily created tables", () => {
  it("creates them again after a transaction that first made them rolled back", () => {
    const s = fixtureStore();
    expect(() => s.transaction(() => { s.ensureAgentFirstTables(); throw new Error("rolled back"); })).toThrow("rolled back");
    expect(s.db.prepare("SELECT name FROM sqlite_master WHERE name='agent_receipts'").get()).toBeUndefined();
    expect(new ReceiptStore(s).record({ runId: "r_1", scope: "library", summary: "x", changes: [] }).runId).toBe("r_1");
  });
});
