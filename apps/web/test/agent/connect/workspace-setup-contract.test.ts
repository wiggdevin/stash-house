// @vitest-environment node
import { expect, it } from "vitest";
import { setupAction, setupPlan, SETUP_MAX_PICKS } from "@/contracts/workspace-setup";

const whole = { itemId: "spring", part: null };
const detail = { itemId: "spring", part: "assets[0]", sourceSaveId: "s_part" };
const plan = {
  boardTitle: " Spring board ", canvasTitle: " Layout ", agentName: "Studio planner",
  client: "codex", picks: [whole, detail],
};
const requestId = "b".repeat(32);

it("keeps the ordered whole-item and saved-part picks distinct in an owner's preview", () => {
  const parsed = setupAction.parse({ action: "setupPreview", plan });
  expect(parsed).toEqual({ action: "setupPreview", plan: { ...plan, boardTitle: "Spring board", canvasTitle: "Layout" } });
});

it("rejects empty, duplicate, malformed or excessive selections", () => {
  for (const picks of [[], [whole, { ...whole, sourceSaveId: "different" }], [detail, detail],
    [{ ...whole, part: "" }], [{ itemId: "spring" }], [{ ...whole, note: "edit" }],
    Array.from({ length: SETUP_MAX_PICKS + 1 }, (_, n) => ({ ...whole, itemId: String(n) }))]) {
    expect(setupPlan.safeParse({ ...plan, picks }).success).toBe(false);
  }
});

it("allows approval by preview ID alone and refuses client-selected targets or extra permissions", () => {
  for (const extra of [{ boardId: "made" }, { workspaceId: "other" }, { canvasId: "existing" },
    { place: true }, { boardTitle: " " }, { canvasTitle: "A".repeat(201) }, { agentName: "" }]) {
    expect(setupPlan.safeParse({ ...plan, ...extra }).success).toBe(false);
  }
  expect(setupAction.safeParse({ action: "setupApprove", requestId, plan }).success).toBe(false);
  for (const action of ["setupApprove", "setupCancel"]) {
    expect(setupAction.parse({ action, requestId })).toEqual({ action, requestId });
    expect(setupAction.safeParse({ action, requestId: "stale" }).success).toBe(false);
  }
  expect(setupAction.parse({ action: "setupList" })).toEqual({ action: "setupList" });
});
