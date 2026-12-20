import { afterEach, describe, expect, it, vi } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import {
  PickStore, UndoConflictError, buildUserItem, checkAgentChangeRevert, moveSaveWithChange, revertAgentChange, revertAgentChangeWithPutBack, updatePicksWithChange,
} from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

/**
 * Devin's review of 19e6b47, blockers 1, 3 and 4: undo compares which row instance is there and which order change
 * placed it, never order keys or values that can match by chance, and refuses where that cannot be established.
 * (Blocker 2, records written by 3955844, is undo-cross-version.test.ts.)
 */
const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;
const at = (second: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(Date.UTC(2026, 11, 20, 12, 0, second))); };
const conflictsOf = (fn: () => unknown) => { try { fn(); } catch (e) { if (e instanceof UndoConflictError) return e.conflicts.map((c) => `${c.entity}:${c.code}`); throw e; } return []; };
const rows = (s: FixtureStore) => ({
  saves: s.db.prepare("SELECT * FROM saves ORDER BY id").all(),
  picks: s.db.prepare("SELECT * FROM canvas_picks ORDER BY canvas_id, item_id, part").all(),
});
const listed = (s: FixtureStore) => new PickStore(s).list("cv1").map((p) => p.itemId);

afterEach(() => { vi.useRealTimers(); });

describe("an order change is told apart by which change made it, not by its key", () => {
  it("blocker 1 (save seed 500): a put-back that lands a save on an older move's key leaves that move not undoable", () => {
    const s = fixtureStore(), board = s.createBoard({ title: "Board" }).id;
    const [a, b, c] = s.addSaves(board, [userItem(s, "A"), userItem(s, "B"), userItem(s, "C")]);
    const order = () => s.db.prepare("SELECT id FROM saves WHERE board_id=? ORDER BY ord, id").all(board).map((r) => String(r.id));
    // M1: B after C.
    const m1 = moveSaveWithChange(s, b!.id, c!.id, null).change;
    const [d, e] = s.addSaves(board, [userItem(s, "D"), userItem(s, "E")]);
    // M2: B between D and E; M3: B after E.
    moveSaveWithChange(s, b!.id, d!.id, e!.id);
    const m3 = moveSaveWithChange(s, b!.id, e!.id, null).change;
    s.removeSaves([d!.id, e!.id]);
    expect(order()).toEqual([a!.id, c!.id, b!.id]);
    const p3 = revertAgentChangeWithPutBack(s, m3).putBack;
    const [x] = s.addSaves(board, [userItem(s, "X")]);
    revertAgentChange(s, p3);
    expect(order()).toEqual([a!.id, c!.id, b!.id, x!.id]);
    // B is where M3 put it again, by M3's own order change: whatever its key (on 19e6b47 it equalled M1's destination,
    // a3, by chance, and M1 checked clean), M1's move is not the last to have placed it.
    expect(checkAgentChangeRevert(s, m1).map((r) => `${r.entity}:${r.code}`)).toEqual(["save:changed"]);
    const was = rows(s);
    expect(conflictsOf(() => revertAgentChange(s, m1))).toEqual(["save:changed"]);
    expect(rows(s)).toEqual(was);
    expect(order()).toEqual([a!.id, c!.id, b!.id, x!.id]);
  });

  it("blocker 3: a put-back names only the rows its change named, so a pick the undo only renumbered is never written back", () => {
    at(0);
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const picks = new PickStore(s), [b, x, y] = [userItem(s, "B"), userItem(s, "X"), userItem(s, "Y")];
    picks.add("cv1", { itemId: b });
    const removal = updatePicksWithChange(s, "cv1", (w) => { w.remove(b); }).change;
    picks.add("cv1", { itemId: x });
    const putBack = revertAgentChangeWithPutBack(s, removal).putBack;
    expect(listed(s)).toEqual([b, x]);
    expect(putBack.rows.picks.map((d) => (d.after ?? d.before)!.itemId)).toEqual([b]);
    picks.add("cv1", { itemId: y });
    picks.reorder("cv1", [{ itemId: y }, { itemId: x }, { itemId: b }]);
    expect(listed(s)).toEqual([y, x, b]);
    // Replaying the put-back removes B again (what the change did) and leaves the person's order of Y and X alone.
    revertAgentChange(s, putBack);
    expect(new PickStore(s).list("cv1").map((p) => [p.itemId, p.ord])).toEqual([[y, 0], [x, 1]]);
  });

  it("blocker 4: a put-back whose rows differ only in identity still checks that its row is there", () => {
    at(0);
    const s = fixtureStore();
    s.registerCanvas("cv1", "Canvas");
    const picks = new PickStore(s), [a, b] = [userItem(s, "A"), userItem(s, "B")];
    picks.add("cv1", { itemId: a });
    picks.add("cv1", { itemId: b });
    const c1 = updatePicksWithChange(s, "cv1", (w) => { w.remove(a); }).change;
    const c2 = updatePicksWithChange(s, "cv1", (w) => { w.remove(b); w.add({ itemId: b }); }).change;
    revertAgentChange(s, c1);
    const p2 = revertAgentChangeWithPutBack(s, c2).putBack;
    // A is the row c1 removed, put back: it reads where it sat before that removal, below B.
    expect(listed(s)).toEqual([a, b]);
    picks.remove("cv1", b);
    const was = rows(s);
    expect(conflictsOf(() => revertAgentChange(s, p2))).toEqual(["pick:missing"]);
    expect(rows(s)).toEqual(was);
    expect(listed(s)).toEqual([a]);
  });
});
