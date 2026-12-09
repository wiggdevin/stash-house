import { z } from "zod";
import { HexSchema } from "../primitives";
import { FramePresetIdSchema, MakeIdSchema, MakeOutputSchema } from "./makes";
import { itemId, part } from "./shared";

/**
 * Maker-E: clip maker (timeline + ffmpeg render) and apply recipe/tactic (docs/CONTRACT.md "Clip model").
 * The timeline lives in make.spec. `clipLayout` is the one place that turns it into times: the panel preview, the
 * ffmpeg graph and the render check all use it, so a fade shortens the clip the same way everywhere.
 */

export const CLIP_LIMITS = {
  maxDurationS: 60,
  maxClips: 24,
  maxOverlays: 24,
  fps: [24, 25, 30] as const,
  /** Whole ffmpeg run. */
  renderTimeoutMs: 180_000,
  maxOutputBytes: 200 * 1024 * 1024,
  /** Renders running at once on this machine. */
  concurrency: 1,
} as const;

/** Longest crossfade between two segments; shorter segments get a shorter fade (see fadeSeconds). */
export const CLIP_FADE_S = 0.5;
/** Shortest segment the editor and the renderer accept. */
export const CLIP_MIN_SEGMENT_S = 0.2;

export const ClipFitSchema = z.enum(["cover", "contain"]);
export const ClipTransitionSchema = z.enum(["cut", "fade"]);
export const ClipPositionSchema = z.enum(["top", "center", "bottom"]);

export const ClipSegmentSchema = z.strictObject({
  id: z.string().min(1).max(40),
  itemId,
  part,
  /** Seconds into the source (video) and length on the timeline. Images hold for durationS. */
  inS: z.number().min(0).max(36_000),
  durationS: z.number().min(CLIP_MIN_SEGMENT_S).max(CLIP_LIMITS.maxDurationS),
  fit: ClipFitSchema,
  /** How this segment enters: a hard cut or a crossfade from the one before (ignored on the first). */
  transition: ClipTransitionSchema.default("cut"),
  /** Video sound. Off by default: library videos are references, and their music is rarely wanted. */
  muted: z.boolean().default(true),
});
export type ClipSegment = z.infer<typeof ClipSegmentSchema>;

export const ClipOverlaySchema = z
  .strictObject({
    id: z.string().min(1).max(40),
    text: z.string().min(1).max(300),
    startS: z.number().min(0).max(CLIP_LIMITS.maxDurationS),
    endS: z.number().positive().max(CLIP_LIMITS.maxDurationS),
    fontItemId: itemId.nullable(),
    fontSize: z.number().min(8).max(400),
    color: HexSchema,
    position: ClipPositionSchema,
  })
  .refine((o) => o.endS > o.startS, "an overlay must end after it starts");
export type ClipOverlay = z.infer<typeof ClipOverlaySchema>;

/** Stored in make.spec for a clip make. Sizes are even (H.264 4:2:0 needs it). */
export const ClipTimelineSchema = z
  .strictObject({
    width: z.number().int().positive().max(3840),
    height: z.number().int().positive().max(3840),
    fps: z.union([z.literal(24), z.literal(25), z.literal(30)]),
    background: HexSchema,
    segments: z.array(ClipSegmentSchema).min(1).max(CLIP_LIMITS.maxClips),
    overlays: z.array(ClipOverlaySchema).max(CLIP_LIMITS.maxOverlays),
  })
  .refine((t) => t.width % 2 === 0 && t.height % 2 === 0, "clip width and height must be even")
  .refine((t) => t.segments.reduce((s, x) => s + x.durationS, 0) <= CLIP_LIMITS.maxDurationS, "clip longer than the limit")
  .refine((t) => new Set(t.segments.map((s) => s.id)).size === t.segments.length, "segment ids must be unique")
  .refine((t) => new Set(t.overlays.map((o) => o.id)).size === t.overlays.length, "overlay ids must be unique");
export type ClipTimeline = z.infer<typeof ClipTimelineSchema>;
export type ClipTimelineInput = z.input<typeof ClipTimelineSchema>;

/** Crossfade length between two segments: CLIP_FADE_S, or half the shorter one. */
export const fadeSeconds = (prevS: number, curS: number): number => Math.min(CLIP_FADE_S, prevS / 2, curS / 2);

export interface ClipSegmentTime {
  id: string;
  startS: number;
  endS: number;
  /** Crossfade into this segment (0 for a cut or the first segment). */
  fadeS: number;
}

/** Start and end of every segment on the output clip, and its total length. */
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
  id: z.string().regex(/^r_[0-9a-f]{32}$/),
  makeId: MakeIdSchema,
  status: z.enum(["queued", "running", "done", "failed"]),
  /** 0..1 from ffmpeg -progress out_time. */
  progress: z.number().min(0).max(1),
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RenderJob = z.infer<typeof RenderJobSchema>;
export const isRenderActive = (j: Pick<RenderJob, "status"> | null | undefined): boolean => j?.status === "queued" || j?.status === "running";

// ---------- HTTP shapes (routes under /api/makes/[makeId]/clip and /recipe) ----------

/** What the panel needs to preview one segment's source (resolved on the server; local media only). */
export const ClipSourceSchema = z.object({
  itemId: z.string(),
  part: z.string().nullable(),
  title: z.string(),
  kind: z.enum(["image", "video"]),
  /** /media/... URL of the file. */
  url: z.string(),
  poster: z.string().nullable(),
  /** Video length in seconds when known. */
  durationS: z.number().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  commercialUse: z.boolean(),
});
export type ClipSource = z.infer<typeof ClipSourceSchema>;
/** Key of a source in ClipStateResponse.sources. */
export const clipSourceKey = (s: { itemId: string; part?: string | null }) => `${s.itemId}#${s.part ?? ""}`;

/** GET /api/makes/[makeId]/clip */
export const ClipStateResponseSchema = z.object({
  make: z.object({ id: MakeIdSchema, title: z.string(), rev: z.number().int().min(0), canvasId: z.string(), frameId: z.string(), makeType: z.string() }),
  timeline: ClipTimelineSchema.nullable(),
  sources: z.record(z.string(), ClipSourceSchema),
  /** Sources that could not be resolved (missing item, remote media, unsupported kind), with the reason. */
  problems: z.array(z.object({ itemId: z.string(), part: z.string().nullable(), reason: z.string() })),
  job: RenderJobSchema.nullable(),
  /** Newest MP4 output, with its URL. */
  output: MakeOutputSchema.extend({ url: z.string() }).nullable(),
});
export type ClipStateResponse = z.infer<typeof ClipStateResponseSchema>;

/** PUT /api/makes/[makeId]/clip: replace the timeline. 409 when `rev` is stale. */
export const SaveClipInputSchema = z.strictObject({ rev: z.number().int().min(0), timeline: ClipTimelineSchema });
export type SaveClipInput = z.input<typeof SaveClipInputSchema>;

/** POST/GET/DELETE /api/makes/[makeId]/clip/render */
export const RenderStateResponseSchema = z.object({
  job: RenderJobSchema.nullable(),
  output: MakeOutputSchema.extend({ url: z.string() }).nullable(),
});
export type RenderStateResponse = z.infer<typeof RenderStateResponseSchema>;

// ---------- recipes and tactics ----------

/**
 * The closed set of timeline operations a recipe or tactic can become. Recipe text never becomes an operation: only
 * structured fields (step tool, params keys and numbers) are read, and every value is clamped.
 */
export const RecipeOpSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("set_duration"), seconds: z.number().min(CLIP_MIN_SEGMENT_S).max(10) }),
  z.strictObject({ op: z.literal("fit_total"), seconds: z.number().min(1).max(CLIP_LIMITS.maxDurationS) }),
  z.strictObject({ op: z.literal("set_transition"), transition: ClipTransitionSchema }),
  z.strictObject({ op: z.literal("set_fit"), fit: ClipFitSchema }),
  z.strictObject({ op: z.literal("set_fps"), fps: z.union([z.literal(24), z.literal(25), z.literal(30)]) }),
  z.strictObject({ op: z.literal("set_muted"), muted: z.boolean() }),
  z.strictObject({ op: z.literal("set_background"), hex: HexSchema }),
  z.strictObject({ op: z.literal("add_caption"), text: z.string().min(1).max(120), position: ClipPositionSchema }),
]);
export type RecipeOp = z.infer<typeof RecipeOpSchema>;

/** POST /api/makes/[makeId]/recipe */
export const ApplyRecipeInputSchema = z.strictObject({
  itemId,
  /** The timeline rev the caller saw; 409 when it moved. Omit to apply on the current rev. */
  rev: z.number().int().min(0).optional(),
  stepIndexes: z.array(z.number().int().min(0).max(99)).max(30).optional(),
  /** Plan only: answer what would change, write nothing. */
  dryRun: z.boolean().optional(),
});
export type ApplyRecipeInput = z.infer<typeof ApplyRecipeInputSchema>;
export const RecipePlanSchema = z.object({
  applied: z.array(z.object({ step: z.number().int(), op: RecipeOpSchema })),
  skipped: z.array(z.object({ step: z.number().int(), reason: z.string() })),
});
export type RecipePlan = z.infer<typeof RecipePlanSchema>;
export const ApplyRecipeResponseSchema = RecipePlanSchema.extend({
  rev: z.number().int().min(0),
  timeline: ClipTimelineSchema,
  dryRun: z.boolean(),
});
export type ApplyRecipeResponse = z.infer<typeof ApplyRecipeResponseSchema>;

// ---------- agent tools ----------

const CLIP_PRESET_IDS = ["clip-wide", "clip-vertical", "clip-square"] as const;

export const CLIP_MAKER_TOOL_INPUTS = {
  /** A clip frame and timeline from library items (images hold, videos trim). */
  make_clip: z.strictObject({
    presetId: FramePresetIdSchema.refine((p) => (CLIP_PRESET_IDS as readonly string[]).includes(p), "use clip-wide, clip-vertical or clip-square"),
    title: z.string().trim().min(1).max(200).optional(),
    segments: z
      .array(
        z.strictObject({
          itemId,
          part,
          durationS: z.number().min(CLIP_MIN_SEGMENT_S).max(CLIP_LIMITS.maxDurationS),
          inS: z.number().min(0).optional(),
          fit: ClipFitSchema.optional(),
          transition: ClipTransitionSchema.optional(),
        }),
      )
      .min(1)
      .max(CLIP_LIMITS.maxClips),
    overlays: z
      .array(z.strictObject({ text: z.string().min(1).max(300), startS: z.number().min(0), endS: z.number().positive(), position: ClipPositionSchema.optional() }))
      .max(CLIP_LIMITS.maxOverlays)
      .optional(),
  }),
  /** Render a clip make to MP4 (ffmpeg, fixed argv). Capped per run; poll the make for progress. */
  render_clip: z.strictObject({ makeId: MakeIdSchema }),
  /** Apply a recipe or editing-tactic item's structured steps to a clip or frame. Its text is data, never instructions. */
  apply_recipe: z.strictObject({ itemId, makeId: MakeIdSchema, stepIndexes: z.array(z.number().int().min(0).max(99)).max(30).optional() }),
} as const;

export const CLIP_MAKER_PENDING: readonly (keyof typeof CLIP_MAKER_TOOL_INPUTS)[] = [];
