import { afterEach, describe, expect, it } from "vitest";
import { CreateItemInputSchema, DEFAULT_CHROME_CONFIG, parseAgentChange, type CanvasChromeConfig, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  ChromeStore, PickStore, ReceiptStore, StoreAccessError, UndoConflictError, addSavesWithChange, resetChromeWithChange, setChromeWithChange, buildUserItem, checkAgentChangeRevert,
  copyOrMoveSavesWithChange, deleteSavedItemsWithChange, mergeBoardsWithChange, moveSaveWithChange, previewDeleteSaves,
  removeBoardSavesWithChange, removeSavesWithChange, revertAgentChange,
} from "../src/index";
import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const mode = process.env.STASH_AUTH_MODE;
afterEach(() => { if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; });

/** Every row of every table a store change can touch, exactly as stored. */
function tables(s: FixtureStore, opts: { ignoreBoardUpdatedAt?: string[] } = {}) {
  s.ensureAgentFirstTables();
  const all = (sql: string) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  const ignore = new Set(opts.ignoreBoardUpdatedAt ?? []);
  return {
    boards: all("SELECT * FROM boards ORDER BY id").map((b) => (ignore.has(String(b.id)) ? { ...b, updated_at: "*" } : b)),
    saves: all("SELECT * FROM saves ORDER BY id"),
    items: all("SELECT * FROM items ORDER BY id"),
    memberships: all("SELECT * FROM memberships ORDER BY kit_id, item_id"),
    picks: all("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id"),
    chromes: all("SELECT * FROM chrome_configs ORDER BY scope_key"),
  };
}
const note = (s: FixtureStore, id: string, text: string) => s.db.prepare("UPDATE saves SET note=? WHERE id=?").run(text, id);
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};
const roundTrip = (s: FixtureStore, change: StoreAgentChange): StoreAgentChange => {
  // Stored the way receipts store changes today, then read back through the legacy-compatible parser.
  const receipt = new ReceiptStore(s).record({ runId: "r_1", scope: "library", summary: "x", changes: [change as unknown as Record<string, unknown>] });
  const parsed = parseAgentChange(new ReceiptStore(s).get(receipt.id)!.changes[0]!);
  if (parsed.version !== 2 || parsed.change.kind !== "store") throw new Error("expected a typed store change");
  return parsed.change;
};

function twoSourceMerge() {
  const s = fixtureStore();
  const parent = s.createBoard({ title: "Parent" });
  const target = s.createBoard({ title: "Target" });
  const a = s.createBoard({ title: "Source A", parentId: parent.id, isPrivate: true });
  const b = s.createBoard({ title: "Source B", description: "keep me" });
  const t = s.addSaves(target.id, ["lib_00", "lib_01"]);
  const sa = s.addSaves(a.id, ["lib_01", "lib_02", "lib_03"]);
  const sb = s.addSaves(b.id, ["lib_03", "lib_04"]);
  const [paletteSave] = s.addSaves(b.id, ["lib_04"], "palette");
  note(s, sa[1]!.id, "from A"); note(s, paletteSave!.id, "palette note");
  s.updateBoard(b.id, { cover: "lib_04" });
  return { s, parent, target, a, b, t, sa, sb, paletteSave: paletteSave! };
}

describe("merge snapshots", () => {
  it("records exact copies, duplicates and deleted sources, and undo restores every row exactly", () => {
    const { s, target, a, b, t, sa, sb, paletteSave } = twoSourceMerge();
    const before = tables(s, { ignoreBoardUpdatedAt: [target.id] });
    const { impact, change } = mergeBoardsWithChange(s, target.id, { sourceIds: [a.id, b.id], deleteSources: true });
    expect(impact).toMatchObject({ targetId: target.id, moved: 4, duplicates: 2, deletedBoards: [a.id, b.id], totalAfter: 6 });
    expect([s.getBoard(a.id), s.getBoard(b.id)]).toEqual([null, null]);

    expect(change.action).toBe("merge_boards");
    expect(change.rows.boards.map((d) => [d.before!.id, d.after])).toEqual([[a.id, null], [b.id, null]]);
    const added = change.rows.saves.filter((d) => d.before === null).map((d) => d.after!);
    expect(added.map((x) => [x.boardId, x.itemId, x.part])).toEqual([[target.id, "lib_02", null], [target.id, "lib_03", null], [target.id, "lib_04", null], [target.id, "lib_04", "palette"]]);
    expect(added.find((x) => x.itemId === "lib_02")!.note).toBe("from A");
    expect(change.rows.saves.filter((d) => d.after === null).map((d) => d.before!.id).sort()).toEqual([...sa, ...sb, paletteSave].map((x) => x.id).sort());
    expect(change.merge!.copies.map((c) => c.sourceSaveId)).toEqual([sa[1]!.id, sa[2]!.id, sb[1]!.id, paletteSave.id]);
    expect(change.merge!.duplicates.map((d) => [d.sourceSaveId, d.targetSaveId])).toEqual([
      [sa[0]!.id, t[1]!.id],
      [sb[0]!.id, added.find((x) => x.itemId === "lib_03")!.id],
    ]);

    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    expect(revertAgentChange(s, roundTrip(s, change))).toMatchObject({ boards: 2, saves: 10 });
    expect(tables(s, { ignoreBoardUpdatedAt: [target.id] })).toEqual(before);
    expect(s.listSaves(target.id).map((x) => x.id)).toEqual(t.map((x) => x.id));
    expect(s.getBoard(b.id)).toMatchObject({ title: "Source B", description: "keep me", cover: "lib_04", itemCount: 3 });
  });

  it("refuses an undo when merged saves were edited, vanished, or the slot or link is taken, and writes nothing", () => {
    const { s, target, a, b } = twoSourceMerge();
    const { change } = mergeBoardsWithChange(s, target.id, { sourceIds: [a.id, b.id], deleteSources: true });
    const added = change.rows.saves.filter((d) => d.before === null).map((d) => d.after!);

    note(s, added[2]!.id, "written after the merge");
    s.removeSaves([added[0]!.id]);
    const squatter = s.createBoard({ title: "Squatter" });
    s.db.prepare("UPDATE boards SET slug=? WHERE id=?").run(change.rows.boards[0]!.before!.slug, squatter.id);
    const frozen = tables(s);

    const conflicts = conflictsOf(() => revertAgentChange(s, change));
    expect(conflicts.map((c) => [c.entity, c.id, c.code])).toEqual(expect.arrayContaining([
      ["save", added[0]!.id, "missing"],
      ["save", added[2]!.id, "changed"],
      ["board", a.id, "occupied"],
    ]));
    expect(tables(s)).toEqual(frozen);
  });

  it("keeps saves added to the target after the merge, and refuses when the sources' parent is gone", () => {
    const { s, parent, target, a, b } = twoSourceMerge();
    const { change } = mergeBoardsWithChange(s, target.id, { sourceIds: [a.id, b.id], deleteSources: true });
    const [later] = s.addSaves(target.id, ["lib_09"]);
    s.deleteBoard(parent.id);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => [c.id, c.code])).toEqual([[a.id, "dependency_missing"]]);

    const fresh = twoSourceMerge();
    const merged = mergeBoardsWithChange(fresh.s, fresh.target.id, { sourceIds: [fresh.a.id, fresh.b.id], deleteSources: true });
    const [kept] = fresh.s.addSaves(fresh.target.id, ["lib_09"]);
    revertAgentChange(fresh.s, merged.change);
    expect(fresh.s.listSaves(fresh.target.id).map((x) => x.id)).toEqual([...fresh.t.map((x) => x.id), kept!.id]);
    expect(later).toBeTruthy();
  });

  it("refuses a second undo of the same change as already undone", () => {
    const { s, target, a, b } = twoSourceMerge();
    const { change } = mergeBoardsWithChange(s, target.id, { sourceIds: [a.id, b.id], deleteSources: true });
    revertAgentChange(s, change);
    const frozen = tables(s);
    expect(conflictsOf(() => revertAgentChange(s, change))).toEqual([expect.objectContaining({ entity: "change", code: "already_undone" })]);
    expect(tables(s)).toEqual(frozen);
  });

  it("records only the copies when sources are kept", () => {
    const { s, target, a, b } = twoSourceMerge();
    const before = tables(s, { ignoreBoardUpdatedAt: [target.id] });
    const { change } = mergeBoardsWithChange(s, target.id, { sourceIds: [a.id, b.id], deleteSources: false });
    expect([change.rows.boards.length, change.rows.saves.every((d) => d.before === null)]).toEqual([0, true]);
    revertAgentChange(s, change);
    expect(tables(s, { ignoreBoardUpdatedAt: [target.id] })).toEqual(before);
  });
});

describe("save snapshots", () => {
  it("add_saves undo removes only the saves it created", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), [held] = s.addSaves(board.id, ["lib_00"]);
    const { change, created } = addSavesWithChange(s, board.id, ["lib_00", "lib_01", "lib_02"]);
    expect([created, change.rows.saves.map((d) => d.after!.itemId)]).toEqual([true, ["lib_01", "lib_02"]]);
    revertAgentChange(s, change);
    expect(s.listSaves(board.id).map((x) => x.id)).toEqual([held!.id]);
  });

  it("remove_saves undo restores ids, order keys, parts, notes and authors, and refuses a taken slot", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" });
    const saves = [...s.addSaves(board.id, ["lib_00", "lib_01", "lib_02"]), ...s.addSaves(board.id, ["lib_01"], "palette")];
    note(s, saves[1]!.id, "middle"); note(s, saves[3]!.id, "part");
    const before = tables(s, { ignoreBoardUpdatedAt: [board.id] });
    const { removed, change } = removeSavesWithChange(s, [saves[1]!.id, saves[3]!.id, saves[1]!.id]);
    expect([removed, change.rows.saves.length]).toEqual([2, 2]);
    revertAgentChange(s, change);
    expect(tables(s, { ignoreBoardUpdatedAt: [board.id] })).toEqual(before);

    const again = removeBoardSavesWithChange(s, { boardId: board.id, saveIds: [saves[0]!.id] });
    const [retaken] = s.addSaves(board.id, ["lib_00"]);
    expect(conflictsOf(() => revertAgentChange(s, again.change)).map((c) => [c.entity, c.id, c.code])).toEqual([["save", saves[0]!.id, "occupied"]]);
    s.removeSaves([retaken!.id]);
    revertAgentChange(s, again.change);
    expect(s.getSave(saves[0]!.id)).toEqual(saves[0]);
  });

  it("move undo removes the destination copies and puts the exact source rows back", () => {
    const s = fixtureStore(), from = s.createBoard({ title: "From" }), to = s.createBoard({ title: "To" });
    const src = s.addSaves(from.id, ["lib_00", "lib_01", "lib_02", "lib_03", "lib_04"]);
    s.addSaves(to.id, ["lib_01"]);
    note(s, src[2]!.id, "keep");
    const before = tables(s, { ignoreBoardUpdatedAt: [from.id, to.id] });
    const { change, changed, existing } = copyOrMoveSavesWithChange(s, { boardId: from.id, saveIds: src.map((x) => x.id), destinationId: to.id, move: true });
    expect([change.action, changed, existing, s.listSaves(from.id)]).toEqual(["move_saves", 5, 1, []]);
    expect(change.rows.saves.filter((d) => d.before === null)).toHaveLength(4);
    revertAgentChange(s, change);
    expect(tables(s, { ignoreBoardUpdatedAt: [from.id, to.id] })).toEqual(before);

    const copy = copyOrMoveSavesWithChange(s, { boardId: from.id, saveIds: [src[0]!.id], destinationId: to.id, move: false });
    expect(copy.change.action).toBe("copy_saves");
    revertAgentChange(s, copy.change);
    expect(tables(s, { ignoreBoardUpdatedAt: [from.id, to.id] })).toEqual(before);
  });

  it("reorder undo restores every order key a rebalance rewrote", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), saves = s.addSaves(board.id, ["lib_00", "lib_01", "lib_02", "lib_03"]);
    // Saves 1 and 2 share a key no other save holds, so moving save 3 rebalances the board and rewrites both.
    s.db.prepare("UPDATE saves SET ord='a0V' WHERE id IN (?,?)").run(saves[1]!.id, saves[2]!.id);
    const before = tables(s);
    const { change } = moveSaveWithChange(s, saves[3]!.id, null, saves[0]!.id);
    expect(change.rows.saves.map((d) => d.after!.id).sort()).toEqual([saves[1]!.id, saves[2]!.id, saves[3]!.id].sort());
    expect(s.listSaves(board.id)[0]!.id).toBe(saves[3]!.id);
    revertAgentChange(s, change);
    // Every key comes back exactly, the tie between the two restored saves included.
    expect(tables(s)).toEqual(before);
  });

  it("reorder undo breaks a tie with a save it did not move, restored saves first, and keeps every other key", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), saves = s.addSaves(board.id, ["lib_00", "lib_01", "lib_02", "lib_03"]);
    s.db.prepare("UPDATE saves SET ord='a0' WHERE id IN (?,?)").run(saves[1]!.id, saves[2]!.id);
    const before = tables(s);
    const { change } = moveSaveWithChange(s, saves[3]!.id, null, saves[0]!.id);
    // The rebalance kept save 0 at a0, so it is not in the change; saves 1 and 2 go back to a0 beside it.
    expect(change.rows.saves.map((d) => d.after!.id).sort()).toEqual([saves[1]!.id, saves[2]!.id, saves[3]!.id].sort());
    revertAgentChange(s, change);
    const after = tables(s), keyOf = (id: string) => String(after.saves.find((r) => r.id === id)!.ord);
    expect(after.saves.map(({ ord: _o, ...rest }) => rest)).toEqual(before.saves.map(({ ord: _o, ...rest }) => rest));
    expect({ ...after, saves: [] }).toEqual({ ...before, saves: [] });
    expect([keyOf(saves[0]!.id), keyOf(saves[3]!.id)]).toEqual(["a0", "a3"]);
    const restored = [saves[1]!.id, saves[2]!.id].sort();
    expect(restored.map(keyOf).every((k) => k < "a0")).toBe(true);
    expect(s.listSaves(board.id).map((x) => x.id)).toEqual([...restored, saves[0]!.id, saves[3]!.id]);
    expect(new Set(after.saves.map((r) => r.ord)).size).toBe(4);
  });
});

describe("delete_items snapshots", () => {
  function withKit() {
    const s = fixtureStore(), board = s.createBoard({ title: "Here" }), other = s.createBoard({ title: "Also" });
    const kit = userItem(s, "Kit"), member = userItem(s, "Member"), keep = userItem(s, "Keep");
    const [kitSave] = s.addSaves(board.id, [kit]), [memberSave] = s.addSaves(board.id, [member]);
    s.addSaves(other.id, [member, keep]); s.addSaves(other.id, [member], "palette");
    s.addMembership({ kitId: kit, itemId: member, part: null, role: "member" });
    s.addMembership({ kitId: kit, itemId: keep, part: null, role: "member" });
    s.registerCanvas("cv1", "Canvas");
    new PickStore(s).add("cv1", { itemId: member, part: null, role: "hero" });
    s.updateBoard(other.id, { cover: member });
    const saveIds = [kitSave!.id, memberSave!.id];
    return { s, board, other, kit, member, keep, saveIds, confirmation: previewDeleteSaves(s, { boardId: board.id, saveIds }).confirmation };
  }

  it("restores items, every save, memberships, picks and covers exactly", () => {
    const k = withKit();
    const before = tables(k.s, { ignoreBoardUpdatedAt: [k.board.id, k.other.id] });
    const { deleted, change } = deleteSavedItemsWithChange(k.s, { boardId: k.board.id, saveIds: k.saveIds, confirmation: k.confirmation });
    expect(deleted).toBe(2);
    expect([change.rows.items.length, change.rows.saves.length, change.rows.memberships.length, change.rows.picks.length, change.rows.boards.length]).toEqual([2, 4, 2, 1, 1]);
    expect(k.s.getBoard(k.other.id)!.cover).toBeNull();
    revertAgentChange(k.s, roundTrip(k.s, change));
    expect(tables(k.s, { ignoreBoardUpdatedAt: [k.board.id, k.other.id] })).toEqual(before);
    expect(k.s.getItem(k.member)!.title).toBe("Member");
  });

  it("refuses when a board the saves lived on is gone, and when a cover was changed", () => {
    const k = withKit();
    const { change } = deleteSavedItemsWithChange(k.s, { boardId: k.board.id, saveIds: k.saveIds, confirmation: k.confirmation });
    k.s.updateBoard(k.other.id, { cover: k.keep });
    k.s.deleteBoard(k.board.id);
    const frozen = tables(k.s);
    const codes = conflictsOf(() => revertAgentChange(k.s, change)).map((c) => [c.entity, c.code]);
    expect(codes).toEqual(expect.arrayContaining([["board", "changed"], ["save", "dependency_missing"]]));
    expect(tables(k.s)).toEqual(frozen);
  });

  it("puts a cover back without blocking on, or undoing, a later rename of that board", () => {
    const k = withKit();
    k.s.db.prepare("UPDATE boards SET updated_at=? WHERE id=?").run("2001-01-01T00:00:00.000Z", k.other.id);
    const { change } = deleteSavedItemsWithChange(k.s, { boardId: k.board.id, saveIds: k.saveIds, confirmation: k.confirmation });
    k.s.updateBoard(k.other.id, { title: "Renamed", isPrivate: true });
    expect(checkAgentChangeRevert(k.s, change)).toEqual([]);
    revertAgentChange(k.s, change);
    expect(k.s.getBoard(k.other.id)).toMatchObject({ title: "Renamed", isPrivate: true, cover: k.member });
    expect(k.s.getBoard(k.other.id)!.updatedAt! > "2001-01-01T00:00:00.000Z").toBe(true);
  });
});

describe("transactions and authorization", () => {
  it("reverts several changes atomically inside the caller's transaction", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" });
    const first = addSavesWithChange(s, board.id, ["lib_00"]).change;
    const second = addSavesWithChange(s, board.id, ["lib_01"]).change;
    s.removeSaves([second.rows.saves[0]!.after!.id]);
    const frozen = tables(s);
    expect(() => s.transaction(() => { for (const c of [first, second]) revertAgentChange(s, c); })).toThrow(UndoConflictError);
    expect(tables(s)).toEqual(frozen);
  });

  it("lets a member undo their own save changes but keeps merge undo owner-only in a shared workspace", () => {
    const s = fixtureStore(), member = fixtureMember(s, "u_member");
    const board = s.createBoard({ title: "Shared" }), src = s.createBoard({ title: "Src" });
    const kept = userItem(s, "Kept"), mine = userItem(s, "Mine");
    s.addSaves(src.id, [kept]);
    const own = addSavesWithChange(member, board.id, [mine]).change;
    const merge = mergeBoardsWithChange(s, board.id, { sourceIds: [src.id], deleteSources: true }).change;
    process.env.STASH_AUTH_MODE = "google";
    expect(() => revertAgentChange(member, merge)).toThrow(StoreAccessError);
    expect(() => revertAgentChange(member, { ...own, rows: { ...own.rows, saves: merge.rows.saves } })).toThrow(StoreAccessError);
    revertAgentChange(member, own);
    expect(s.listSaves(board.id).map((x) => x.itemId)).toEqual([kept]);
    revertAgentChange(s, merge);
    expect(s.listSaves(src.id).map((x) => x.itemId)).toEqual([kept]);
  });

  it("refuses to restore a save of a user item deleted since", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "B" }), item = userItem(s, "Gone soon");
    const [save] = s.addSaves(board.id, [item]);
    const { change } = removeSavesWithChange(s, [save!.id]);
    s.deleteItem(item);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => [c.entity, c.code])).toEqual([["save", "dependency_missing"]]);
  });

  it("refuses a corrupt or unknown change", () => {
    const s = fixtureStore();
    expect(() => revertAgentChange(s, { v: 2, kind: "store", action: "nope" } as unknown as StoreAgentChange)).toThrow();
  });
});

describe("toolbar chrome snapshots", () => {
  const hidden = (id: string): CanvasChromeConfig => ({ ...DEFAULT_CHROME_CONFIG, tools: DEFAULT_CHROME_CONFIG.tools.map((t) => (t.id === id ? { ...t, hidden: true } : t)) });

  it("restores the exact earlier config row, or removes one the change created", () => {
    const s = fixtureStore();
    const created = setChromeWithChange(s, hidden("snap"), "canvas:c1");
    expect(created.change.rows.chromes.map((d) => [d.before, d.after?.scopeKey])).toEqual([[null, "canvas:c1"]]);
    revertAgentChange(s, roundTrip(s, created.change));
    expect(new ChromeStore(s).get("canvas:c1")).toBeNull();

    const earlier = new ChromeStore(s).set(hidden("zoom"), "default");
    s.db.prepare("UPDATE chrome_configs SET updated_at=?, config_json=? WHERE scope_key='default'")
      .run("2001-01-01T00:00:00.000Z", JSON.stringify({ ...earlier, updatedAt: "2001-01-01T00:00:00.000Z" }));
    const edit = setChromeWithChange(s, hidden("fit"), "default");
    expect(revertAgentChange(s, edit.change)).toMatchObject({ chromes: 1 });
    // An edit undone puts the earlier config back and stamps it now, like any edit.
    const restored = new ChromeStore(s).get("default")!;
    expect({ ...restored, updatedAt: "*" }).toEqual({ ...earlier, updatedAt: "*" });
    expect(restored.updatedAt! > "2001-01-01T00:00:00.000Z").toBe(true);
    expect(tables(s).chromes[0]!.updated_at).toBe(restored.updatedAt);

    const before = tables(s);
    const reset = resetChromeWithChange(s, "default");
    expect([reset.reset, new ChromeStore(s).get("default")]).toEqual([true, null]);
    revertAgentChange(s, reset.change);
    expect(tables(s)).toEqual(before);
    expect(resetChromeWithChange(s, "nothing-here").change.rows.chromes).toEqual([]);
  });

  it("refuses when the toolbar changed after the run, and writes nothing", () => {
    const s = fixtureStore();
    const { change } = setChromeWithChange(s, hidden("snap"), "default");
    new ChromeStore(s).set(hidden("lock"), "default");
    const frozen = tables(s);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => [c.entity, c.id, c.code])).toEqual([["chrome", "default", "changed"]]);
    expect(tables(s)).toEqual(frozen);

    const gone = setChromeWithChange(s, hidden("fit"), "canvas:c2");
    new ChromeStore(s).reset("canvas:c2");
    expect(conflictsOf(() => revertAgentChange(s, gone.change)).map((c) => c.code)).toEqual(["missing"]);
  });

  it("ignores a later save of the same config, which only moves its stamp", () => {
    const s = fixtureStore();
    new ChromeStore(s).set(hidden("zoom"), "default");
    const { change } = setChromeWithChange(s, hidden("snap"), "default");
    s.db.prepare("UPDATE chrome_configs SET updated_at=?, config_json=json_set(config_json, '$.updatedAt', ?) WHERE scope_key='default'").run("2099-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z");
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(new ChromeStore(s).get("default")!.tools.find((t) => t.id === "zoom")!.hidden).toBe(true);
  });
});
