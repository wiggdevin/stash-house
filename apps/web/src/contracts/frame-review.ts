/** Owner messages on /api/agent/connect. Reviewers use separate, invitation-only MCP tools. */
import { CANVAS_ID_PATTERN } from "@stash/schema";
import { z } from "zod";

export const REVIEW_TTL_MS = 15 * 60_000;
const id = z.string().regex(/^[a-f0-9]{32}$/);
const recipient = z.strictObject({
  name: z.string().trim().min(1).max(60),
  client: z.enum(["claude-code", "codex"]),
});
const recipients = z.array(recipient).min(2).max(3).refine(
  (rows) => new Set(rows.map(({ name }) => name.normalize("NFKC").toLowerCase())).size === rows.length,
  "Use a different name for each reviewer.",
);

export const reviewAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("reviewPreview"),
    canvasId: z.string().regex(CANVAS_ID_PATTERN),
    frameId: z.string().min(1).max(100),
  }),
  z.strictObject({ action: z.literal("reviewDiscard"), previewId: id }),
  z.strictObject({
    action: z.literal("reviewShare"),
    previewId: id,
    label: z.string().trim().min(1).max(120),
    recipients,
  }),
  z.strictObject({ action: z.literal("reviewList") }),
  z.strictObject({ action: z.literal("reviewRevoke"), reviewId: id, recipientId: id }),
  z.strictObject({ action: z.literal("reviewEnd"), reviewId: id }),
]);
export type ReviewAction = z.infer<typeof reviewAction>;
export type ReviewRecipient = z.infer<typeof recipient>;

export interface ReviewPreview {
  previewId: string;
  revision: string;
  expires: number;
  image: { mimeType: "image/jpeg"; width: number; height: number; data: string };
}

export interface FrameReview {
  id: string;
  canvasId: string;
  frameId: string;
  revision: string;
  label: string;
  expires: number;
  recipients: (ReviewRecipient & {
    id: string;
    status: "waiting" | "replied" | "declined" | "expired" | "revoked";
    text: string | null;
  })[];
}

/** Issued once on Share. Neither the list nor the status updates include credentials or pixels. */
export interface ReviewShareResult {
  review: FrameReview;
  invitations: { recipientId: string; token: string }[];
}
