import { z } from "zod";
import { HexSchema } from "../primitives";
import { FramePresetIdSchema, MakeIdSchema, MakeOutputSchema } from "./makes";
import { itemId, nnInt, part, trimStr } from "./shared";

export const CLIP_LIMITS = {
  maxDurationS: 60, maxClips: 24, maxOverlays: 24, fps: [24, 25, 30] as const,
  renderTimeoutMs: 180_000, maxOutputBytes: 200 * 1024 * 1024, concurrency: 1,
} as const;
export const CLIP_FADE_S = 0.5;
export const CLIP_MIN_SEGMENT_S = 0.2;

const ClipFitSchema = z.enum(["cover", "contain"]);
const ClipTransitionSchema = z.enum(["cut", "fade"]);
const ClipPositionSchema = z.enum(["top", "center", "bottom"]);
const clipFps = z.union([z.literal(24), z.literal(25), z.literal(30)]);
const clipDim = z.number().int().positive().max(3840);
const shortId = z.string().min(1).max(40);
const stepIndexes = z.array(z.number().int().min(0).max(99)).max(30).optional();

export const ClipSegmentSchema = z.strictObject({
  id: shortId, itemId, part, inS: z.number().min(0).max(36_000),
  durationS: z.number().min(CLIP_MIN_SEGMENT_S).max(CLIP_LIMITS.maxDurationS),
  fit: ClipFitSchema, transition: ClipTransitionSchema.default("cut"), muted: z.boolean().default(true),
});
export type ClipSegment = z.infer<typeof ClipSegmentSchema>;

const ClipOverlaySchema = z.strictObject({
  id: shortId, text: z.string().min(1).max(300),
  startS: z.number().min(0).max(CLIP_LIMITS.maxDurationS), endS: z.number().positive().max(CLIP_LIMITS.maxDurationS),
  fontItemId: itemId.nullable(), fontSize: z.number().min(8).max(400), color: HexSchema, position: ClipPositionSchema,
}).refine((o) => o.endS > o.startS, "an overlay must end after it starts");
export type ClipOverlay = z.infer<typeof ClipOverlaySchema>;

export const ClipTimelineSchema = z.strictObject({
  width: clipDim, height: clipDim, fps: clipFps, background: HexSchema,
  segments: z.array(ClipSegmentSchema).min(1).max(CLIP_LIMITS.maxClips),
  overlays: z.array(ClipOverlaySchema).max(CLIP_LIMITS.maxOverlays),
})
  .refine((t) => t.width % 2 === 0 && t.height % 2 === 0, "clip width and height must be even")
  .refine((t) => t.segments.reduce((s, x) => s + x.durationS, 0) <= CLIP_LIMITS.maxDurationS, "clip longer than the limit")
  .refine((t) => new Set(t.segments.map((s) => s.id)).size === t.segments.length, "segment ids must be unique")
  .refine((t) => new Set(t.overlays.map((o) => o.id)).size === t.overlays.length, "overlay ids must be unique");
export type ClipTimeline = z.infer<typeof ClipTimelineSchema>;
export type ClipTimelineInput = z.input<typeof ClipTimelineSchema>;

export const fadeSeconds = (prevS: number, curS: number): number => Math.min(CLIP_FADE_S, prevS / 2, curS / 2);
export interface ClipSegmentTime { id: string; startS: number; endS: number; fadeS: number; }

export function clipLayout(t: Pick<ClipTimeline, "segments">): { segments: ClipSegmentTime[]; totalS: number } {
  const out: ClipSegmentTime[] = [];
  let end = 0;
  t.segments.forEach((s, i) => {
    const prev = t.segments[i - 1];
    const fadeS = prev && s.transition === "fade" ? fadeSeconds(prev.durationS, s.durationS) : 0;
    const startS = end - fadeS;
    end = startS + s.durationS;
    out.push({ id: s.id, startS, endS: end, fadeS });
  });
  return { segments: out, totalS: end };
}

export const RenderJobSchema = z.object({
  id: z.string().regex(/^r_[0-9a-f]{32}$/), makeId: MakeIdSchema,
  status: z.enum(["queued", "running", "done", "failed"]), progress: z.number().min(0).max(1),
  error: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
});
export type RenderJob = z.infer<typeof RenderJobSchema>;
export const isRenderActive = (j: Pick<RenderJob, "status"> | null | undefined): boolean => j?.status === "queued" || j?.status === "running";

const ClipSourceSchema = z.object({
  itemId: z.string(), part: z.string().nullable(), title: z.string(), kind: z.enum(["image", "video"]),
  url: z.string(), poster: z.string().nullable(), durationS: z.number().nullable(),
  width: z.number().nullable(), height: z.number().nullable(), commercialUse: z.boolean(),
});
export type ClipSource = z.infer<typeof ClipSourceSchema>;
export const clipSourceKey = (s: { itemId: string; part?: string | null }) => `${s.itemId}#${s.part ?? ""}`;

const outputWithUrl = MakeOutputSchema.extend({ url: z.string() }).nullable();
export const ClipStateResponseSchema = z.object({
  make: z.object({ id: MakeIdSchema, title: z.string(), rev: nnInt, canvasId: z.string(), frameId: z.string(), makeType: z.string() }),
  timeline: ClipTimelineSchema.nullable(), sources: z.record(z.string(), ClipSourceSchema),
  problems: z.array(z.object({ itemId: z.string(), part: z.string().nullable(), reason: z.string() })),
  job: RenderJobSchema.nullable(), output: outputWithUrl,
});
export type ClipStateResponse = z.infer<typeof ClipStateResponseSchema>;

export const SaveClipInputSchema = z.strictObject({ rev: nnInt, timeline: ClipTimelineSchema });
export type SaveClipInput = z.input<typeof SaveClipInputSchema>;
export const RenderStateResponseSchema = z.object({ job: RenderJobSchema.nullable(), output: outputWithUrl });
export type RenderStateResponse = z.infer<typeof RenderStateResponseSchema>;

export const RecipeOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("set_duration"), seconds: z.number().min(CLIP_MIN_SEGMENT_S).max(10) }),
  z.strictObject({ op: z.literal("fit_total"), seconds: z.number().min(1).max(CLIP_LIMITS.maxDurationS) }),
  z.strictObject({ op: z.literal("set_transition"), transition: ClipTransitionSchema }),
  z.strictObject({ op: z.literal("set_fit"), fit: ClipFitSchema }),
  z.strictObject({ op: z.literal("set_fps"), fps: clipFps }),
  z.strictObject({ op: z.literal("set_muted"), muted: z.boolean() }),
  z.strictObject({ op: z.literal("set_background"), hex: HexSchema }),
  z.strictObject({ op: z.literal("add_caption"), text: z.string().min(1).max(120), position: ClipPositionSchema }),
]);
export type RecipeOp = z.infer<typeof RecipeOpSchema>;

export const ApplyRecipeInputSchema = z.strictObject({ itemId, rev: nnInt.optional(), stepIndexes, dryRun: z.boolean().optional() });
export type ApplyRecipeInput = z.infer<typeof ApplyRecipeInputSchema>;
const RecipePlanSchema = z.object({
  applied: z.array(z.object({ step: z.number().int(), op: RecipeOpSchema })),
  skipped: z.array(z.object({ step: z.number().int(), reason: z.string() })),
});
export type RecipePlan = z.infer<typeof RecipePlanSchema>;
export const ApplyRecipeResponseSchema = RecipePlanSchema.extend({ rev: nnInt, timeline: ClipTimelineSchema, dryRun: z.boolean() });
export type ApplyRecipeResponse = z.infer<typeof ApplyRecipeResponseSchema>;

const CLIP_PRESET_IDS = ["clip-wide", "clip-vertical", "clip-square"] as const;
export const CLIP_MAKER_TOOL_INPUTS = {
  make_clip: z.strictObject({
    presetId: FramePresetIdSchema.refine((p) => (CLIP_PRESET_IDS as readonly string[]).includes(p), "use clip-wide, clip-vertical or clip-square"),
    title: trimStr(200).optional(),
    segments: z.array(z.strictObject({
      itemId, part, durationS: z.number().min(CLIP_MIN_SEGMENT_S).max(CLIP_LIMITS.maxDurationS),
      inS: z.number().min(0).optional(), fit: ClipFitSchema.optional(), transition: ClipTransitionSchema.optional(),
    })).min(1).max(CLIP_LIMITS.maxClips),
    overlays: z.array(z.strictObject({ text: z.string().min(1).max(300), startS: z.number().min(0), endS: z.number().positive(), position: ClipPositionSchema.optional() })).max(CLIP_LIMITS.maxOverlays).optional(),
  }),
  render_clip: z.strictObject({ makeId: MakeIdSchema }),
  apply_recipe: z.strictObject({ itemId, makeId: MakeIdSchema, stepIndexes }),
} as const;
export const CLIP_MAKER_PENDING: readonly (keyof typeof CLIP_MAKER_TOOL_INPUTS)[] = [];
