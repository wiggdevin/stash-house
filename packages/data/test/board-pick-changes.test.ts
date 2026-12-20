import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema, type ComponentArtifact, type StoreAgentChange } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  ComponentStore, PickStore, Store, StoreAccessError, UndoConflictError, buildUserItem, checkAgentChangeRevert, createBoardWithChange, deleteItemWithChange,
  duplicateBoardWithChange, readBoardRow, readCanvasPickRows, readChangeRows, readItemRow, reorderBoardsWithChange, revertAgentChange, updateBoardWithChange,
  updateItemWithChange, updatePicksWithChange,
} from "../src/index";
import { fixtureMember, fixtureStore, type FixtureStore } from "./fixture-store";

const mode = process.env.STASH_AUTH_MODE;
afterEach(() => { vi.useRealTimers(); if (mode === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = mode; });

/** Every row of every table these undos can touch, exactly as stored. */
function tables(s: FixtureStore) {
  s.ensureAgentFirstTables();
  const all = (sql: string) => s.db.prepare(sql).all().map((r) => ({ ...r }));
  return {
    boards: all("SELECT * FROM boards ORDER BY id"), saves: all("SELECT * FROM saves ORDER BY id"), items: all("SELECT * FROM items ORDER BY id"),
    picks: all("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id, part"),
  };
}
/** The tables without the boards' edit stamps, which an undo of an edit sets to now. */
const content = (s: FixtureStore) => { const t = tables(s); return { ...t, boards: t.boards.map((b) => ({ ...b, updated_at: "*" })) }; };
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const conflictsOf = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts; throw e; }
  throw new Error("expected an undo conflict");
};
const codes = (cs: readonly { entity: string; id: string; code: string }[]) => cs.map((c) => [c.entity, c.id, c.code]);
/** Undo is refused with exactly these conflicts, by the dry run too, and writes nothing. */
function refused(s: FixtureStore, change: StoreAgentChange, expected: string[][]) {
  const frozen = tables(s);
  expect(codes(checkAgentChangeRevert(s, change))).toEqual(expected);
  expect(codes(conflictsOf(() => revertAgentChange(s, change)))).toEqual(expected);
  expect(tables(s)).toEqual(frozen);
}

describe("createBoardWithChange", () => {
  it("records the new board, and undo deletes it while nothing depends on it", () => {
    const s = fixtureStore(), before = tables(s);
    const { board, change } = createBoardWithChange(s, { title: "Agent board", description: "d" });
    expect(change).toMatchObject({ v: 2, kind: "store", action: "create_board" });
    expect(change.rows.boards).toEqual([{ before: null, after: readBoardRow(s, board.id) }]);
    revertAgentChange(s, change);
    expect(tables(s)).toEqual(before);
  });

  it("refuses, writing nothing, when a sub-board, a save or an item's board list came to depend on it since", () => {
    const s = fixtureStore(), { board, change } = createBoardWithChange(s, { title: "Agent board" });
    const child = s.createBoard({ title: "Child", parentId: board.id });
    refused(s, change, [["board", board.id, "dependents_added"]]);
    s.deleteBoard(child.id);
    const [save] = s.addSaves(board.id, ["lib_00"]);
    refused(s, change, [["board", board.id, "dependents_added"]]);
    s.removeSaves([save!.id]);
    const item = s.getItem(userItem(s, "Lists it"))!;
    s.putItem({ ...item, boards: [board.id] });
    refused(s, change, [["board", board.id, "dependents_added"]]);
    expect(conflictsOf(() => revertAgentChange(s, change)).map((c) => c.message)).toEqual([`board ${board.id} is listed by item ${item.id}`]);
    s.putItem({ ...item, boards: [] });
    revertAgentChange(s, change);
    expect(readBoardRow(s, board.id)).toBeNull();
  });

  it("refuses when the board was edited since", () => {
    const s = fixtureStore(), { board, change } = createBoardWithChange(s, { title: "Agent board" });
    s.updateBoard(board.id, { title: "Renamed by a person" });
    refused(s, change, [["board", board.id, "changed"]]);
  });
});

describe("updateBoardWithChange", () => {
  it("records the board before and after, and undo writes back only what it changed", () => {
    const s = fixtureStore(), cover = userItem(s, "Cover"), b = s.createBoard({ title: "Before", description: "kept" });
    const { board, change } = updateBoardWithChange(s, b.id, { title: "After", cover })!;
    expect(board.title).toBe("After");
    expect(change.rows.boards).toHaveLength(1);
    expect(change.rows.boards[0]!.before).toMatchObject({ title: "Before", cover: null });
    s.updateBoard(b.id, { description: "a person's later description" });
    revertAgentChange(s, change);
    expect(readBoardRow(s, b.id)).toMatchObject({ title: "Before", cover: null, description: "a person's later description" });
  });

  it("refuses when a field it changed was changed again since", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "Before" });
    const { change } = updateBoardWithChange(s, b.id, { title: "After" })!;
    s.updateBoard(b.id, { title: "A person's title" });
    refused(s, change, [["board", b.id, "changed"]]);
  });

  it("returns null and writes nothing for a board that is not there", () => {
    const s = fixtureStore(), before = tables(s);
    expect(updateBoardWithChange(s, "b_missing", { title: "x" })).toBeNull();
    expect(tables(s)).toEqual(before);
  });
});

describe("reorderBoardsWithChange", () => {
  it("records every board it rewrote, and undo puts back their order and parent", () => {
    const s = fixtureStore(), a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" }), c = s.createBoard({ title: "C" });
    const before = content(s);
    const { boards, change } = reorderBoardsWithChange(s, [c.id, a.id], b.id);
    expect(boards.find((x) => x.id === c.id)!.parentId).toBe(b.id);
    expect(change.rows.boards.map((d) => d.before!.id).sort()).toEqual([a.id, c.id].sort());
    revertAgentChange(s, change);
    expect(content(s)).toEqual(before);
  });

  it("refuses when a person reordered one of the boards since, or the undo would loop a board", () => {
    const s = fixtureStore(), a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" });
    const { change } = reorderBoardsWithChange(s, [b.id, a.id]);
    s.updateBoard(a.id, { ord: 7 });
    refused(s, change, [["board", a.id, "changed"]]);

    const p = s.createBoard({ title: "P" }), q = s.createBoard({ title: "Q", parentId: p.id });
    const { change: toRoot } = reorderBoardsWithChange(s, [q.id], null); // the agent moves Q to the root
    s.updateBoard(p.id, { parentId: q.id }); // a person puts P inside Q
    refused(s, toRoot, [["board", q.id, "dependents_added"]]);
  });
});

describe("duplicateBoardWithChange", () => {
  it("records the copy and its saves, and undo removes exactly those", () => {
    const s = fixtureStore(), src = s.createBoard({ title: "Source" });
    s.addSaves(src.id, ["lib_00", "lib_01"]);
    const before = tables(s);
    const { impact, boardId, change } = duplicateBoardWithChange(s, src.id, {});
    expect(impact).toEqual({ sourceId: src.id, title: "Source copy", items: 2 });
    expect(change.action).toBe("duplicate_board");
    expect(change.rows.boards).toEqual([{ before: null, after: readBoardRow(s, boardId) }]);
    expect(change.rows.saves.map((d) => d.after!.boardId)).toEqual([boardId, boardId]);
    revertAgentChange(s, change);
    expect(tables(s)).toEqual(before);
  });

  it("refuses when the copy got a save or a sub-board since", () => {
    const s = fixtureStore(), src = s.createBoard({ title: "Source" });
    s.addSaves(src.id, ["lib_00"]);
    const { boardId, change } = duplicateBoardWithChange(s, src.id, {});
    s.addSaves(boardId, ["lib_02"]);
    refused(s, change, [["board", boardId, "dependents_added"]]);
  });
});

describe("updatePicksWithChange", () => {
  function canvas() {
    const s = fixtureStore(), a = userItem(s, "A"), b = userItem(s, "B"), c = userItem(s, "C");
    s.registerCanvas("cv1", "Canvas");
    s.registerCanvas("cv2", "Other");
    new PickStore(s).add("cv1", { itemId: a, role: "hero" });
    new PickStore(s).add("cv2", { itemId: a, role: "hero" });
    return { s, a, b, c };
  }

  it("records the canvas's pick rows around the write, and undo restores them exactly, absence included", () => {
    const { s, a, b } = canvas(), before = tables(s);
    const { result, change } = updatePicksWithChange(s, "cv1", (picks) => {
      expect(picks.canvasId).toBe("cv1");
      picks.add({ itemId: b, role: "detail" });
      picks.setRole(a, "detail");
      return picks.list().length;
    });
    expect(result).toBe(2);
    expect(change.action).toBe("update_picks");
    expect(change.rows.picks.map((d) => [d.before?.itemId ?? null, d.after?.itemId ?? null])).toEqual(expect.arrayContaining([[a, a], [null, b]]));
    expect(change.rows.picks.every((d) => (d.before ?? d.after)!.canvasId === "cv1")).toBe(true);
    revertAgentChange(s, change);
    expect(tables(s)).toEqual(before);
  });

  it("undoes a clear without touching a pick a person added since", () => {
    const { s, a, b, c } = canvas();
    new PickStore(s).add("cv1", { itemId: b });
    const { change } = updatePicksWithChange(s, "cv1", (picks) => picks.clear());
    expect(readCanvasPickRows(s, "cv1")).toEqual([]);
    new PickStore(s).add("cv1", { itemId: c, role: "later" });
    revertAgentChange(s, change);
    expect(readCanvasPickRows(s, "cv1").map((p) => [p.itemId, p.role])).toEqual(expect.arrayContaining([[a, "hero"], [b, null], [c, "later"]]));
    expect(readCanvasPickRows(s, "cv1")).toHaveLength(3);
  });

  it("refuses when a pick it wrote was changed since", () => {
    const { s, b } = canvas();
    const { change } = updatePicksWithChange(s, "cv1", (picks) => picks.add({ itemId: b, role: "detail" }));
    new PickStore(s).setRole("cv1", b, "a person's role");
    refused(s, change, [["pick", `cv1\u0000${b}\u0000`, "changed"]]); // state conflicts name a pick by its row key
  });

  it("writes nothing when the write throws", () => {
    const { s, b } = canvas(), before = tables(s);
    expect(() => updatePicksWithChange(s, "cv1", (picks) => { picks.add({ itemId: b }); throw new Error("boom"); })).toThrow("boom");
    expect(tables(s)).toEqual(before);
  });
});

describe("readChangeRows", () => {
  it("reads each row of a change as it is now, in the change's order, null where it is gone", () => {
    const s = fixtureStore(), src = s.createBoard({ title: "Source" });
    s.addSaves(src.id, ["lib_00", "lib_01"]);
    const { boardId, change } = duplicateBoardWithChange(s, src.id, {});
    const [first, second] = change.rows.saves.map((d) => d.after!);
    s.removeSaves([first!.id]);
    s.updateBoard(boardId, { title: "Renamed" });
    const now = readChangeRows(s, change);
    expect(now.boards).toEqual([readBoardRow(s, boardId)]);
    expect(now.boards[0]!.title).toBe("Renamed");
    expect(now.saves).toEqual([null, second]);
    expect([now.items, now.memberships, now.picks, now.chromes]).toEqual([[], [], [], []]);
  });
});

describe("where a created board or pick sits does not count", () => {
  it("undoes a created or duplicated board after a reorder only renumbered it", () => {
    const s = fixtureStore(), a = s.createBoard({ title: "A" }), b = s.createBoard({ title: "B" });
    s.deleteBoard(a.id); // B keeps ord 1, so the next board gets 2
    const { board: x, change } = createBoardWithChange(s, { title: "X" });
    s.reorderBoards([b.id, x.id]); // same order, renumbered 0 and 1
    expect(readBoardRow(s, x.id)!.ord).toBe(1);
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(readBoardRow(s, x.id)).toBeNull();

    s.addSaves(b.id, ["lib_00"]);
    const dup = duplicateBoardWithChange(s, b.id, {});
    s.reorderBoards([dup.boardId, b.id]);
    expect(checkAgentChangeRevert(s, dup.change)).toEqual([]);
    revertAgentChange(s, dup.change);
    expect(readBoardRow(s, dup.boardId)).toBeNull();
  });

  it("undoes an added pick after a reorder only renumbered it", () => {
    const s = fixtureStore(), a = userItem(s, "A"), b = userItem(s, "B"), c = userItem(s, "C");
    s.registerCanvas("cv1", "Canvas");
    new PickStore(s).add("cv1", { itemId: a });
    new PickStore(s).add("cv1", { itemId: b });
    new PickStore(s).remove("cv1", a); // B keeps ord 1
    const { change } = updatePicksWithChange(s, "cv1", (p) => p.add({ itemId: c }));
    new PickStore(s).reorder("cv1", [{ itemId: b }, { itemId: c }]); // same order, renumbered
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(new PickStore(s).list("cv1").map((p) => p.itemId)).toEqual([b]);
  });
});

describe("picks an undo puts back stay together", () => {
  const order = (s: FixtureStore) => new PickStore(s).list("cv1").map((p) => p.itemId);
  function canvasOf(s: FixtureStore, n: number) {
    s.registerCanvas("cv1", "Canvas");
    return Array.from({ length: n }, (_, i) => { const id = userItem(s, `P${i}`); new PickStore(s).add("cv1", { itemId: id }); return id; });
  }

  it("puts cleared picks back before a pick added since, also when all of it happened in one millisecond", () => {
    for (const oneMillisecond of [false, true]) {
      if (oneMillisecond) { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z")); }
      const s = fixtureStore(), [a, b] = canvasOf(s, 2), c = userItem(s, "C");
      const { change } = updatePicksWithChange(s, "cv1", (p) => p.clear());
      new PickStore(s).add("cv1", { itemId: c }); // gets ord 0, the cleared A's
      revertAgentChange(s, change);
      expect(order(s)).toEqual([a, b, c]);
      expect(new PickStore(s).list("cv1").map((p) => p.ord)).toEqual([0, 1, 2]);
      vi.useRealTimers();
    }
  });

  it("does not let a pick added since fall between picks a reorder undo moves back", () => {
    const s = fixtureStore(), [a, x, y, b] = canvasOf(s, 4), d = userItem(s, "D");
    new PickStore(s).remove("cv1", x!);
    new PickStore(s).remove("cv1", y!); // A 0, B 3
    const { change } = updatePicksWithChange(s, "cv1", (p) => p.reorder([{ itemId: b! }, { itemId: a! }])); // B 0, A 1
    new PickStore(s).add("cv1", { itemId: d }); // D 2
    revertAgentChange(s, change); // A and B go back to 0 and 3
    expect(order(s)).toEqual([a, b, d]);
  });

  it("keeps a pick that was there all along between the restored ones, and writes no other pick", () => {
    const s = fixtureStore(), [a, u, b] = canvasOf(s, 3);
    const before = tables(s).picks;
    const { change } = updatePicksWithChange(s, "cv1", (p) => { p.remove(a!); p.remove(b!); });
    revertAgentChange(s, change);
    expect(order(s)).toEqual([a, u, b]);
    expect(tables(s).picks).toEqual(before);
  });
});

describe("pick order across several undos", () => {
  const order = (s: FixtureStore) => new PickStore(s).list("cv1").map((p) => p.itemId);
  const ords = (s: FixtureStore) => new PickStore(s).list("cv1").map((p) => p.ord);
  function canvasOf(s: FixtureStore, n: number) {
    s.registerCanvas("cv1", "Canvas");
    return Array.from({ length: n }, (_, i) => { const id = userItem(s, `P${i}`); new PickStore(s).add("cv1", { itemId: id }); return id; });
  }
  const oneMillisecond = () => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z")); };

  it("keeps a pick's first arrival when its key was added again and that was undone", () => {
    for (const sameMs of [false, true]) {
      if (sameMs) oneMillisecond();
      // Added again by a later change: undone in reverse order, A is not mistaken for a pick added since c1.
      let s = fixtureStore(), [a, b, c] = canvasOf(s, 3);
      const c1 = updatePicksWithChange(s, "cv1", (p) => p.remove(b!)).change;
      const c2 = updatePicksWithChange(s, "cv1", (p) => p.remove(a!)).change;
      expect(c2.arrivals).toEqual([{ entity: "pick", canvasId: "cv1", itemId: a, part: null, afterSeq: 0 }]);
      const c3 = updatePicksWithChange(s, "cv1", (p) => p.add({ itemId: a! })).change;
      for (const ch of [c3, c2, c1]) revertAgentChange(s, ch);
      expect([order(s), ords(s)]).toEqual([[a, b, c], [0, 1, 2]]);

      // Removed and added again in one change.
      s = fixtureStore(); [a, b, c] = canvasOf(s, 3);
      const d1 = updatePicksWithChange(s, "cv1", (p) => p.remove(b!)).change;
      const d2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(a!); p.add({ itemId: a! }); }).change;
      expect(d2.arrivals).toEqual([{ entity: "pick", canvasId: "cv1", itemId: a, part: null, afterSeq: 0 }]);
      for (const ch of [d2, d1]) revertAgentChange(s, ch);
      expect([order(s), ords(s)]).toEqual([[a, b, c], [0, 1, 2]]);
      vi.useRealTimers();
    }
  });

  it("keeps the arrival of a pick an item deletion removed, and drops one a pick had none of", () => {
    // An item deletion removes A's pick; a person puts A back, picks it and deletes it again before the undos.
    let s = fixtureStore(), [a, b, c] = canvasOf(s, 3);
    const c1 = updatePicksWithChange(s, "cv1", (p) => p.remove(b!)).change;
    const aItem = s.getItem(a!)!, c2 = deleteItemWithChange(s, a!)!.change;
    expect(c2.arrivals).toEqual([{ entity: "pick", canvasId: "cv1", itemId: a, part: null, afterSeq: 0 }]);
    s.putItem(aItem);
    new PickStore(s).add("cv1", { itemId: a! });
    s.deleteItem(a!);
    for (const ch of [c2, c1]) revertAgentChange(s, ch);
    expect(order(s)).toEqual([a, b, c]);

    // A pick stored with no arrival record is put back with none (its creation time decides), not a later key's.
    s = fixtureStore(); [a, b, c] = canvasOf(s, 3);
    s.db.prepare("DELETE FROM agent_row_arrivals WHERE entity='pick' AND row_key=?").run(`cv1\u0000${a}\u0000`);
    const d1 = updatePicksWithChange(s, "cv1", (p) => p.remove(b!)).change;
    const d2 = updatePicksWithChange(s, "cv1", (p) => p.remove(a!)).change;
    expect(d2.arrivals).toEqual([{ entity: "pick", canvasId: "cv1", itemId: a, part: null, afterSeq: null }]);
    const d3 = updatePicksWithChange(s, "cv1", (p) => p.add({ itemId: a! })).change;
    for (const ch of [d3, d2, d1]) revertAgentChange(s, ch);
    expect(order(s)).toEqual([a, b, c]);
  });

  it("keeps the arrival of a pick a write removed and added back exactly as it was", () => {
    oneMillisecond();
    const s = fixtureStore(), [a, c, b] = canvasOf(s, 3);
    const c1 = updatePicksWithChange(s, "cv1", (p) => p.remove(b!)).change; // A 0, C 1
    const { change: c2 } = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.add({ itemId: c! }); }); // C back at 1, same stamp
    expect(c2.rows.picks).toEqual([]);
    revertAgentChange(s, c1);
    expect(order(s)).toEqual([a, c, b]);
  });

  it("keeps an earlier reorder undoable after a later undo renumbered the canvas, and a second undo of it reads as done", () => {
    for (const personRemovesB of [false, true]) {
      const s = fixtureStore(), [a, b, c, d] = canvasOf(s, 4), e = userItem(s, "E");
      const c1 = updatePicksWithChange(s, "cv1", (p) => {
        p.reorder([{ itemId: a! }, { itemId: b! }, { itemId: d! }, { itemId: c! }]);
        if (!personRemovesB) p.remove(b!);
      }).change;
      if (personRemovesB) new PickStore(s).remove("cv1", b!); // A 0, D 2, C 3
      const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.remove(d!); }).change;
      new PickStore(s).add("cv1", { itemId: e }); // E 1
      revertAgentChange(s, c2); // D and C back before E: the canvas is renumbered
      expect([order(s), ords(s)]).toEqual([[a, d, c, e], [0, 1, 2, 3]]);
      expect(checkAgentChangeRevert(s, c2).map((x) => x.code)).toEqual(["already_undone"]);
      // An agent's own reorder, undone, keeps that history (a person's would end it).
      const c3 = updatePicksWithChange(s, "cv1", (p) => p.reorder([{ itemId: d! }, { itemId: a! }, { itemId: c! }, { itemId: e }])).change;
      revertAgentChange(s, c3);
      expect([order(s), ords(s)]).toEqual([[a, d, c, e], [0, 1, 2, 3]]);
      expect(checkAgentChangeRevert(s, c1)).toEqual([]);
      revertAgentChange(s, c1);
      expect(order(s)).toEqual(personRemovesB ? [a, c, d, e] : [a, b, c, d, e]);
      expect(checkAgentChangeRevert(s, c1).map((x) => x.code)).toEqual(["already_undone"]);
    }
  });

  it("follows a pick's history again once every later agent change is undone, one of those undos having renumbered it", () => {
    const s = fixtureStore(), [a, b, c, d] = canvasOf(s, 4), e = userItem(s, "E"), f = userItem(s, "F");
    const c1 = updatePicksWithChange(s, "cv1", (p) => { p.reorder([{ itemId: a! }, { itemId: b! }, { itemId: d! }, { itemId: c! }]); p.remove(b!); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.remove(d!); }).change;
    new PickStore(s).add("cv1", { itemId: e });
    revertAgentChange(s, c2); // renumbered: A 0, D 1, C 2, E 3
    const c4 = updatePicksWithChange(s, "cv1", (p) => p.reorder([{ itemId: a! }, { itemId: c! }, { itemId: d! }, { itemId: e }])).change; // C 1, D 2
    const c5 = updatePicksWithChange(s, "cv1", (p) => { p.remove(d!); p.remove(e); }).change;
    new PickStore(s).remove("cv1", a!);
    new PickStore(s).add("cv1", { itemId: f }); // F 2
    revertAgentChange(s, c5); // renumbered again: C 0, D 1, E 2, F 3
    expect([order(s), ords(s)]).toEqual([[c, d, e, f], [0, 1, 2, 3]]);
    revertAgentChange(s, c4); // C and D get their ords from before c4 back, so the later renumber no longer describes them
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    expect([order(s), ords(s)]).toEqual([[b, c, d, e, f], [0, 1, 2, 3, 4]]);
  });

  /** A0 B1 C2 D3; c1 reorders D before C and removes B; c2 removes C and D; a person adds E; undo c2 renumbers D and C. */
  function renumbered() {
    const s = fixtureStore(), [a, b, c, d] = canvasOf(s, 4), e = userItem(s, "E");
    const c1 = updatePicksWithChange(s, "cv1", (p) => { p.reorder([{ itemId: a! }, { itemId: b! }, { itemId: d! }, { itemId: c! }]); p.remove(b!); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.remove(d!); }).change;
    new PickStore(s).add("cv1", { itemId: e });
    revertAgentChange(s, c2);
    expect([order(s), ords(s)]).toEqual([[a, d, c, e], [0, 1, 2, 3]]);
    return { s, a: a!, b: b!, c: c!, d: d!, e, c1 };
  }

  it("keeps a renumbered pick's undo history when an agent removed it and added it again and that was undone", () => {
    for (const sameMs of [false, true]) for (const oneChange of [false, true]) {
      if (sameMs) oneMillisecond();
      const { s, a, b, c, d, e, c1 } = renumbered(), listed = new PickStore(s).list("cv1");
      if (oneChange) revertAgentChange(s, updatePicksWithChange(s, "cv1", (p) => { p.remove(d); p.add({ itemId: d }); }).change);
      else {
        const c3 = updatePicksWithChange(s, "cv1", (p) => p.remove(d)).change, c4 = updatePicksWithChange(s, "cv1", (p) => p.add({ itemId: d })).change;
        for (const ch of [c4, c3]) revertAgentChange(s, ch);
      }
      expect(new PickStore(s).list("cv1")).toEqual(listed);
      expect(checkAgentChangeRevert(s, c1)).toEqual([]);
      revertAgentChange(s, c1);
      expect(order(s)).toEqual([a, b, c, d, e]);
      vi.useRealTimers();
    }
  });

  it("does not let a pick a person added again on the same key take over the earlier pick's undo history", () => {
    const { s, a, b, c, d, e, c1 } = renumbered();
    const c5 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c); p.remove(d); p.remove(e); }).change;
    new PickStore(s).add("cv1", { itemId: d }); // a person's D, on ord 1: where the renumber had put the earlier D
    expect(ords(s)).toEqual([0, 1]);
    // The person's D arrived after c1, so it is not the D c1 left: that one reads as removed since.
    expect(codes(checkAgentChangeRevert(s, c1))).toEqual([["pick", `cv1\u0000${c}\u0000`, "missing"], ["pick", `cv1\u0000${d}\u0000`, "missing"]]);
    // Once that pick is gone and an undo puts the earlier D back, the earlier D's history counts again.
    new PickStore(s).remove("cv1", d);
    revertAgentChange(s, c5);
    expect(checkAgentChangeRevert(s, c1)).toEqual([]);
    revertAgentChange(s, c1);
    expect(order(s)).toEqual([a, b, c, d, e]);
  });

  it("ends a pick's undo history once a person's reorder moves it, as a person's save reorder does", () => {
    const s = fixtureStore(), [a, b, c, d] = canvasOf(s, 4), e = userItem(s, "E");
    const c1 = updatePicksWithChange(s, "cv1", (p) => { p.reorder([{ itemId: a! }, { itemId: b! }, { itemId: d! }, { itemId: c! }]); p.remove(b!); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (p) => { p.remove(c!); p.remove(d!); }).change;
    new PickStore(s).add("cv1", { itemId: e });
    revertAgentChange(s, c2); // A 0, D 1, C 2, E 3
    // A person moves D to the front and back to 1; C never moves.
    new PickStore(s).reorder("cv1", [{ itemId: d! }, { itemId: a! }, { itemId: c! }, { itemId: e }]);
    new PickStore(s).reorder("cv1", [{ itemId: a! }, { itemId: d! }, { itemId: c! }, { itemId: e }]);
    refused(s, c1, [["pick", `cv1\u0000${d}\u0000`, "changed"]]);
  });

  it("lists a restored pick before one added since when both tie on ord and creation time, whichever id sorts first", () => {
    oneMillisecond();
    const probe = fixtureStore(), p = userItem(probe, "P"), q = userItem(probe, "Q"), [lo, hi] = [p, q].sort();
    for (const [x, y] of [[lo!, hi!], [hi!, lo!]] as const) {
      const s = fixtureStore();
      s.registerCanvas("cv1", "Canvas");
      for (const id of [x, y]) s.putItem({ ...probe.getItem(id)! });
      new PickStore(s).add("cv1", { itemId: x });
      const { change } = updatePicksWithChange(s, "cv1", (w) => w.clear());
      new PickStore(s).add("cv1", { itemId: y }); // ord 0, the same stamp as X's
      revertAgentChange(s, change);
      expect([order(s), ords(s)]).toEqual([[x, y], [0, 1]]);
    }
  });
});

describe("an item put back lists only boards that are there", () => {
  it("refuses to put back an item listing a board an undo deleted since, and keeps one already gone at commit", () => {
    const s = fixtureStore(), { board: x, change: created } = createBoardWithChange(s, { title: "X" });
    const item = s.getItem(userItem(s, "Lists X"))!;
    s.putItem({ ...item, boards: [x.id] });
    const { change: removed } = deleteItemWithChange(s, item.id)!;
    revertAgentChange(s, created); // the item is gone, so nothing lists X: undo deletes it
    refused(s, removed, [["item", item.id, "dependency_missing"]]);
    expect(conflictsOf(() => revertAgentChange(s, removed)).map((c) => c.message)).toEqual([`board ${x.id} that item ${item.id} lists is gone`]);

    const y = s.createBoard({ title: "Y" }), other = s.getItem(userItem(s, "Lists Y"))!;
    s.putItem({ ...other, boards: [y.id] });
    s.deleteBoard(y.id); // a person deletes Y; the item still lists it
    const { change } = deleteItemWithChange(s, other.id)!;
    expect(change.missingBoards).toEqual([y.id]);
    revertAgentChange(s, change);
    expect(s.getItem(other.id)!.boards).toEqual([y.id]);
  });
});

describe("an item's board list on undo", () => {
  it("puts back an item edit that leaves a board deleted since on the list, and refuses one that would list it again", () => {
    const s = fixtureStore(), b = s.createBoard({ title: "B" }), id = userItem(s, "Before");
    s.putItem({ ...s.getItem(id)!, boards: [b.id] });
    const { change } = updateItemWithChange(s, { ...s.getItem(id)!, title: "After" });
    s.deleteBoard(b.id); // a person deletes B; the item still lists it
    expect(checkAgentChangeRevert(s, change)).toEqual([]);
    revertAgentChange(s, change);
    expect(s.getItem(id)).toMatchObject({ title: "Before", boards: [b.id] });

    const c = s.createBoard({ title: "C" });
    s.putItem({ ...s.getItem(id)!, boards: [c.id] });
    const { change: dropped } = updateItemWithChange(s, { ...s.getItem(id)!, boards: [] });
    s.deleteBoard(c.id);
    refused(s, dropped, [["item", id, "dependency_missing"]]);
  });

  it("treats a board created with an id of its own as a user board, and the made board as always there", () => {
    const s = fixtureStore(), { board: x, change: created } = createBoardWithChange(s, { id: "b_custom_123", title: "X" });
    expect(x.id).toBe("b_custom_123");
    const item = s.getItem(userItem(s, "Lists X"))!;
    s.putItem({ ...item, boards: [x.id] });
    const { change: removed } = deleteItemWithChange(s, item.id)!;
    expect(removed.missingBoards).toBeUndefined();
    revertAgentChange(s, created);
    refused(s, removed, [["item", item.id, "dependency_missing"]]);

    const made = s.getItem(userItem(s, "Lists made"))!;
    s.putItem({ ...made, boards: ["made"] });
    const { change: gone } = deleteItemWithChange(s, made.id)!;
    expect(gone.missingBoards).toBeUndefined();
    revertAgentChange(s, gone);
    expect(s.getItem(made.id)!.boards).toEqual(["made"]);
  });
});

describe("updatePicksWithChange writes only while write runs", () => {
  it("refuses an async write and a write kept for later, writing nothing", async () => {
    const s = fixtureStore(), a = userItem(s, "A"), b = userItem(s, "B");
    s.registerCanvas("cv1", "Canvas");
    const before = tables(s);
    expect(() => updatePicksWithChange(s, "cv1", async (p) => { p.add({ itemId: a }); await Promise.resolve(); p.add({ itemId: b }); })).toThrow(TypeError);
    await new Promise((r) => setTimeout(r, 0));
    expect(tables(s)).toEqual(before);
    const { result: kept } = updatePicksWithChange(s, "cv1", (p) => p);
    expect(() => kept.add({ itemId: a })).toThrow(/only valid while write runs/);
    expect(tables(s)).toEqual(before);
  });

  it("stops the writes when write throws too: a write kept from it is refused and nothing lands", () => {
    const s = fixtureStore(), a = userItem(s, "A"), b = userItem(s, "B");
    s.registerCanvas("cv1", "Canvas");
    const before = tables(s);
    let keptAdd: (() => unknown) | undefined;
    expect(() => updatePicksWithChange(s, "cv1", (p) => { keptAdd = () => p.add({ itemId: b }); p.add({ itemId: a }); throw new Error("boom"); })).toThrow("boom");
    expect(tables(s)).toEqual(before); // A rolled back
    expect(keptAdd).toThrow(/only valid while write runs/);
    expect(tables(s)).toEqual(before); // and B never landed
  });
});

describe("updateItemWithChange", () => {
  it("records the item row before and after, and undo writes the earlier text back exactly", () => {
    const s = fixtureStore(), id = userItem(s, "Before"), row = readItemRow(s, id)!;
    const { item, change } = updateItemWithChange(s, { ...s.getItem(id)!, title: "After", tags: ["new"] });
    expect(item.title).toBe("After");
    expect(change).toMatchObject({ v: 2, kind: "store", action: "update_item" });
    expect(change.rows.items).toEqual([{ before: row, after: readItemRow(s, id) }]);
    revertAgentChange(s, change);
    expect(readItemRow(s, id)!.json).toBe(row.json);
  });

  it("refuses an undo once a person edited the item since, or once an item the earlier text named is gone", () => {
    const s = fixtureStore(), id = userItem(s, "Before");
    const { change } = updateItemWithChange(s, { ...s.getItem(id)!, title: "Agent title" });
    s.putItem({ ...s.getItem(id)!, title: "A person's title" });
    refused(s, change, [["item", id, "changed"]]);

    const named = userItem(s, "Named"), recipe = buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.recipe));
    if (recipe.kind !== "recipe") throw new Error("expected a recipe");
    const [first, ...rest] = recipe.payload.steps;
    const withRef = s.putItem({ ...recipe, payload: { ...recipe.payload, steps: [{ ...first!, refs: [{ itemId: named, part: null }] }, ...rest] } });
    if (withRef.kind !== "recipe") throw new Error("expected a recipe");
    const { change: dropRef } = updateItemWithChange(s, { ...withRef, payload: { ...withRef.payload, steps: withRef.payload.steps.map((st) => ({ ...st, refs: [] })) } });
    s.deleteItem(named);
    refused(s, dropRef, [["item", withRef.id, "dependency_missing"]]);
  });

  it("refuses an item the store does not hold, writing nothing", () => {
    const s = fixtureStore(), before = tables(s), item = buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Not there" }));
    expect(() => updateItemWithChange(s, item)).toThrow(StoreAccessError);
    expect(tables(s)).toEqual(before);
  });
});

describe("ComponentStore.put", () => {
  const draft = { title: "Card", runtime: "react" as const, code: "export default () => null", defaultProps: { tone: "warm" } };

  it("writes a component back exactly: version, stamps, and fields it did not have absent again", () => {
    const s = fixtureStore(), components = new ComponentStore(s);
    const before = components.create(draft);
    const row = () => ({ ...s.db.prepare("SELECT * FROM component_artifacts WHERE id=?").get(before.id) });
    const stored = row();
    components.update(before.id, { propsSchema: { type: "object" }, defaultProps: { tone: "cold", size: 2 }, code: "export default () => 1" });
    expect(components.get(before.id)).toMatchObject({ version: 2, propsSchema: { type: "object" } });
    components.put(before);
    expect(components.get(before.id)).toEqual(before);
    expect(row()).toEqual(stored);
    expect(row().props_schema_json).toBeNull();
  });

  it("puts a deleted component back as it was, and refuses an id another workspace holds, writing nothing", () => {
    const s = fixtureStore(), components = new ComponentStore(s), before = components.create(draft);
    expect(components.delete(before.id)).toBe(true);
    components.put(before);
    expect(components.get(before.id)).toEqual(before);

    s.db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
    s.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(s.scope.userId);
    const theirs = new ComponentStore(new Store({ workspaceId: "other", userId: s.scope.userId }, s.db)).create({ ...draft, id: "cmp_theirs" });
    const all = () => s.db.prepare("SELECT * FROM component_artifacts ORDER BY id").all().map((r) => ({ ...r }));
    const frozen = all();
    expect(() => components.put({ ...theirs, title: "Taken over" } as ComponentArtifact)).toThrow(StoreAccessError);
    expect(() => components.put({ ...before, version: 0 })).toThrow();
    expect(all()).toEqual(frozen);
  });
});

describe("authorization", () => {
  it("keeps undo of a created board owner work in a shared workspace, as deleting a board is", () => {
    const s = fixtureStore(), member = fixtureMember(s, "member-1");
    const { board, change } = createBoardWithChange(member, { title: "Member's agent board" });
    process.env.STASH_AUTH_MODE = "google";
    expect(() => revertAgentChange(member, change)).toThrow(StoreAccessError);
    expect(readBoardRow(s, board.id)).not.toBeNull();
    revertAgentChange(s, change);
    expect(readBoardRow(s, board.id)).toBeNull();
  });
});
