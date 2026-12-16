/** One owner-approved group of create_board, save_to_board and create_canvas. */
import { CreateBoardInputSchema, CreateSaveInputSchema } from "@stash/schema";
import { z } from "zod";

export const SETUP_MAX_PICKS = 500;
export const SETUP_PREVIEW_MS = 5 * 60_000;
export const SETUP_GRANT_MS = 15 * 60_000;
const requestId = z.string().regex(/^[0-9a-f]{32}$/);
const pick = z.strictObject({
  itemId: CreateSaveInputSchema.shape.itemIds.element,
  part: z.string().min(1).max(100).nullable(),
  sourceSaveId: z.string().min(1).max(200).optional(),
});

export const setupPlan = z.strictObject({
  agentName: z.string().trim().min(1).max(60),
  client: z.enum(["claude-code", "codex"]),
  boardTitle: CreateBoardInputSchema.shape.title,
  canvasTitle: z.string().trim().min(1).max(200),
  picks: z.array(pick).min(1).max(SETUP_MAX_PICKS).refine(
    rows => new Set(rows.map(row => JSON.stringify([row.itemId, row.part]))).size === rows.length,
    "Select each whole item or part once.",
  ),
});
export const setupAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("setupPreview"), plan: setupPlan }),
  z.strictObject({ action: z.literal("setupApprove"), requestId }),
  z.strictObject({ action: z.literal("setupCancel"), requestId }),
  z.strictObject({ action: z.literal("setupList") }),
]);
export type SetupPlan = z.infer<typeof setupPlan>;
export type SetupAction = z.infer<typeof setupAction>;
export type SetupPreview = {
  requestId: string;
  plan: SetupPlan;
  /** Server-resolved titles, one per pick, in selection order. */
  titles: string[];
  destination: string;
  expires: number;
};
export type SetupResult = {
  requestId: string;
  board: { id: string; href: string };
  canvas: { id: string; href: string };
  added: number;
  existing: number;
};
export type SetupStatus = {
  requestId: string;
  agentName: string;
  client: SetupPlan["client"];
  boardTitle: string;
  canvasTitle: string;
  count: number;
  expires: number;
  status: "waiting" | "completed" | "revoked" | "expired" | "stale";
  result: SetupResult | null;
};
export type SetupReplies = {
  setupPreview: { preview: SetupPreview };
  setupApprove: { setup: SetupStatus; token: string };
  setupCancel: { cancelled: true };
  setupList: { setups: SetupStatus[] };
};
