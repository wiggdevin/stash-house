import { describe, expect, it } from "vitest";
import { HISTORY_MAX, canRedo, canUndo, historyOf, push, redo, undo } from "@/maker/clip/history";

describe("clip history", () => {
  it("undoes and redoes, and a new edit clears redo", () => {
    let h = push(push(historyOf(0), 1), 2);
    h = undo(h);
    expect([h.present, canUndo(h), canRedo(h)]).toEqual([1, true, true]);
    expect(redo(h).present).toBe(2);
    h = push(h, 5);
    expect([h.present, canRedo(h)]).toEqual([5, false]);
    expect(undo(historyOf(0))).toEqual(historyOf(0));
  });
  it("keeps at most HISTORY_MAX steps and ignores a no-op push", () => {
    let h = historyOf(0);
    for (let i = 1; i <= HISTORY_MAX + 20; i++) h = push(h, i);
    expect(h.past.length).toBe(HISTORY_MAX);
    expect(push(h, h.present)).toBe(h);
  });
});
