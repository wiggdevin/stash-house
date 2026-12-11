import { z } from "zod";
import { CLIP_LIMITS } from "./clip";
import { FramePresetIdSchema } from "./makes";
import { ShotCameraSchema, ShotDurationSchema, ShotTypeSchema } from "./nodes";
import { itemId, nodeId } from "./shared";

/**
 * Storyboard (wave 3, make-types spec section 2). Owner: integrator (W3-0); S1 may empty STORYBOARD_MAKER_PENDING.
 * Shots are frames of one make (order = `page`); the shot keys are flat frame keys (`ShotKeysSchema` in nodes.ts).
 * The make's spec holds only the contact sheet settings.
 */

export const STORYBOARD_LIMITS = {
  maxShots: 24,
  /** Sum of shotDurationS (the clip limit: the animatic runs through the clip graph). */
  maxDurationS: CLIP_LIMITS.maxDurationS,
} as const;

/** make.spec of a storyboard make: contact sheet settings only. */
export const StoryboardSpecSchema = z.strictObject({
  columns: z.number().int().min(1).max(6).default(3),
  showCaptions: z.boolean().default(true),
});
export type StoryboardSpec = z.infer<typeof StoryboardSpecSchema>;

export const STORYBOARD_PRESET_IDS = ["sb-wide", "sb-scope", "sb-vertical", "sb-square"] as const;

export const STORYBOARD_MAKER_TOOL_INPUTS = {
  /** Shot frames in a row, one make, page 0..N-1; a cover layer from itemId (allowed set only) and an optional text node. */
  make_storyboard: z.strictObject({
    title: z.string().trim().min(1).max(200),
    presetId: FramePresetIdSchema.refine((p) => (STORYBOARD_PRESET_IDS as readonly string[]).includes(p), "use sb-wide, sb-scope, sb-vertical or sb-square"),
    /** An empty storyboard frame to use as shot 1 (own or selected; W1-A). Unset: one selected such frame is used. */
    frameId: nodeId.optional(),
    shots: z
      .array(
        z.strictObject({
          caption: z.string().max(300),
          shotType: ShotTypeSchema.optional(),
          shotCamera: ShotCameraSchema.optional(),
          durationS: ShotDurationSchema.optional(),
          itemId: itemId.optional(),
          text: z.string().min(1).max(500).optional(),
        }),
      )
      .min(1)
      .max(STORYBOARD_LIMITS.maxShots)
      .refine((shots) => shots.reduce((s, x) => s + (x.durationS ?? 2), 0) <= STORYBOARD_LIMITS.maxDurationS, "a storyboard runs 60 s at most"),
  }),
} as const;

/** S1 empties this when its handler works. */
export const STORYBOARD_MAKER_PENDING: readonly (keyof typeof STORYBOARD_MAKER_TOOL_INPUTS)[] = [];
