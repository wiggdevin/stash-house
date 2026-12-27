import { expect, it } from "vitest";
import { auditFor } from "@/motion-ui/Audit";
import { advance, type Progress } from "@/motion-ui/Progress";
import type { Version } from "@/motion-ui/client";

const stored = (selected = false): Version => ({ revision: 1, maker: "Claude", canUndo: false, score: null, warnings: [], originalFootage: 0, check: "passed",
  audit: { model: "Codex", verdict: "pass", summary: "Fine.", findings: [], answers: null, selected } });
const live = (selection: string[] | null) => {
  const start: Progress = { input: { baseRevision: 0, instruction: "", selection, fixRounds: 1, lineup: [{ model: "Claude", role: "maker" }, { model: "Codex", role: "auditor" }] }, phase: "", seats: {}, audits: {}, checks: 0 };
  return advance(start, { type: "audit", revision: 1, verdict: "pass", summary: "Fine." } as Parameters<typeof advance>[1]);
};

it("says when a passed check was only about the selected parts, stored and live", () => {
  const texts = (r: ReturnType<typeof auditFor>) => [r.label, r.shortLabel];
  const whole = ["Codex found nothing more to fix", "No more fixes"], some = ["Codex found nothing more to fix in the selected parts", "No more fixes in selection"];
  expect(texts(auditFor(1, [stored()]))).toEqual(whole);
  expect(texts(auditFor(1, [stored(true)]))).toEqual(some);
  expect(texts(auditFor(1, [stored()], live(null)))).toEqual(whole);
  expect(texts(auditFor(1, [stored()], live(["title"])))).toEqual(some);
});
