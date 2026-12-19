import { z } from "zod";
import { CLIP_LIMITS } from "./clip";
import { FramePresetIdSchema } from "./makes";
import { ShotCameraSchema, ShotDurationSchema, ShotTypeSchema } from "./nodes";
import { itemId, nodeId, str, trimStr } from "./shared";

export const STORYBOARD_LIMITS = { maxShots: 24, maxDurationS: CLIP_LIMITS.maxDurationS } as const;
export const StoryboardSpecSchema = z.strictObject({ columns: z.number().int().min(1).max(6).default(3), showCaptions: z.boolean().default(true) });
export type StoryboardSpec = z.infer<typeof StoryboardSpecSchema>;
export const STORYBOARD_PRESET_IDS = ["sb-wide", "sb-scope", "sb-vertical", "sb-square"] as const;

export const STORYBOARD_MAKER_TOOL_INPUTS = {
  make_storyboard: z.strictObject({
    title: trimStr(200),
    presetId: FramePresetIdSchema.refine((p) => (STORYBOARD_PRESET_IDS as readonly string[]).includes(p), "use sb-wide, sb-scope, sb-vertical or sb-square"),
    frameId: nodeId.optional(),
    shots: z.array(z.strictObject({
      caption: str(300), shotType: ShotTypeSchema.optional(), shotCamera: ShotCameraSchema.optional(),
      durationS: ShotDurationSchema.optional(), itemId: itemId.optional(), text: z.string().min(1).max(500).optional(),
    })).min(1).max(STORYBOARD_LIMITS.maxShots)
      .refine((shots) => shots.reduce((s, x) => s + (x.durationS ?? 2), 0) <= STORYBOARD_LIMITS.maxDurationS, "a storyboard runs 60 s at most"),
  }),
} as const;
