import { describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { PickStore, UndoConflictError, buildUserItem, mergeBoardsWithChange, readChangeRows, revertAgentChange, revertAgentChangeWithPutBack, updatePicksWithChange } from "../src/index";
import { fixtureStore, type FixtureStore } from "./fixture-store";

const userItem = (s: FixtureStore, title: string) => s.putItem(buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title }))).id;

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
    expect([putBack.seq, putBack.at, putBack.mediaHoldId]).toEqual([undefined, undefined, undefined]);
    revertAgentChange(s, putBack);
    expect(listed()).toEqual([[a, 0], [x, 1]]);
  });

  it("names the board a merge undo touches, and writes nothing when the undo is refused", () => {
    const s = fixtureStore(), target = s.createBoard({ title: "Target" }), source = s.createBoard({ title: "Source" });
    s.addSaves(source.id, ["lib_00"]);
    const { change } = mergeBoardsWithChange(s, target.id, { sourceIds: [source.id], deleteSources: false });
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
});
