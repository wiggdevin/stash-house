import { expect, it } from "vitest";
import { activity, advance, type Progress } from "@/motion-ui/Progress";

it("says when a maker with no auditor is at its fix round, live and replayed", () => {
  const start: Progress = { input: { baseRevision: 0, instruction: "", selection: null, fixRounds: 1, lineup: [{ model: "claude", role: "maker" }] }, phase: "", seats: {}, audits: {}, checks: 0 };
  const seat = (p: Progress, status: "Working" | "Done") => advance(p, { type: "seat", model: "claude", role: "maker", status });
  const first = seat(start, "Working"), again = seat(seat(first, "Done"), "Working");
  expect([activity(first), first.fixing, activity(again), again.fixing]).toEqual(["claude is making it", false, "claude is fixing what the first version missed", true]);
  expect([seat(seat(start, "Done"), "Done").fixing, seat(first, "Working").fixing]).toEqual([true, false]);
});
