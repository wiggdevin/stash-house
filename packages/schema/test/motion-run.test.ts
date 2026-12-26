import { describe, expect, it } from "vitest";
import { AGENT_MODEL_REGISTRY, MOTION_CALL_MAX_BYTES, MOTION_MODEL_REGISTRY, MOTION_STUDIO_LIMITS, MOTION_TOOL_INPUTS, MotionRunRequestSchema, motionRoleAllowed, motionToolsFor } from "../src";

const projectId = `mp_${"a".repeat(32)}`, request = (over: object = {}) => MotionRunRequestSchema.safeParse({ projectId, model: "claude-opus-5-6", baseRevision: 0, ...over }).success;
describe("motion run contracts", () => {
  it("lists four providers of its own and leaves the chat list alone", () => {
    expect(MOTION_MODEL_REGISTRY.map((m) => [m.id, m.runner])).toEqual([["claude-opus-5-6", "claude-cli"], ["gpt-6.3-astra", "codex-cli"], ["gemini-4-neon-high", "agy-cli"], ["deepseek-flash", "deepseek-cli"]]);
    expect(AGENT_MODEL_REGISTRY.some((m) => (m.id as string) === "deepseek-flash")).toBe(false);
  });
  it("never lets DeepSeek audit, and caps it at 20 minutes", () => {
    expect(motionRoleAllowed("deepseek-flash", "auditor")).toBe(false);
    expect([request({ model: "deepseek-flash", role: "auditor", baseRevision: 1 }), request({ model: "deepseek-flash" }), request({ role: "auditor", baseRevision: 1 })]).toEqual([false, true, true]);
    expect(MOTION_MODEL_REGISTRY.find((m) => m.id === "deepseek-flash")!.maxMs).toBe(20 * 60_000);
  });
  it("gives each role only its own ways to write", () => {
    const writes = (t: string[]) => t.filter((n) => !["motion_get_brief", "motion_view_frames"].includes(n));
    expect(writes(motionToolsFor("maker", null))).toEqual(["motion_submit_spec", "motion_patch_spec"]);
    expect(writes(motionToolsFor("maker", ["card"]))).toEqual(["motion_patch_spec"]);
    expect(writes(motionToolsFor("auditor", null))).toEqual(["motion_report_audit"]);
    // Only a maker that was given findings answers them.
    expect([writes(motionToolsFor("maker", null, true)), writes(motionToolsFor("maker", ["card"], true)), writes(motionToolsFor("auditor", null, true))]).toEqual([["motion_submit_spec", "motion_patch_spec", "motion_answer_findings"], ["motion_patch_spec", "motion_answer_findings"], ["motion_report_audit"]]);
  });
  it("takes single letters and words of a split part in a selection, a patch and a finding", () => {
    const names = [["headline.3"], ["card", "headline.0"], ["headline."], ["headline.03"], ["a.b"], []];
    expect(names.map((selection) => request({ baseRevision: 1, selection }))).toEqual([true, true, false, false, false, false]);
    expect(names.map((parts) => MOTION_TOOL_INPUTS.motion_patch_spec.safeParse({ baseRevision: 1, parts, patch: {} }).success)).toEqual([true, true, false, false, false, false]);
    const finding = { part: "headline.3", t: 40, issue: "late", fix: "start at 0 ms" }, takes = (f: object) => MOTION_TOOL_INPUTS.motion_report_audit.safeParse({ verdict: "fix", summary: "", findings: [f] }).success;
    expect([takes(finding), ...(["part", "t", "issue", "fix"] as const).map((k) => takes({ ...finding, [k]: undefined }))]).toEqual([true, false, false, false, false]);
  });
  it("leaves room in a call for the largest spec with every character escaped", () => {
    const worst = `{"spec":"${"\\u0061".repeat(MOTION_STUDIO_LIMITS.maxBytes)}"}`;
    expect(worst.length).toBeLessThan(MOTION_CALL_MAX_BYTES);
    expect((JSON.parse(worst) as { spec: string }).spec).toHaveLength(MOTION_STUDIO_LIMITS.maxBytes);
  });
});
