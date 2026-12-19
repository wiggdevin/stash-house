import { z } from "zod";
import type { Rights } from "./primitives";

/**
 * Image generation jobs (agent layer; contract: docs/CONTRACT.md "Agent layer"). Ported from
 * morphic-studio-clone server/src/generate.ts + outcomes.ts. Morphic's asset row states are
 * generation_initiated -> generation_in_progress -> generation_success | generation_failure; the job states here are
 * the same four without the prefix.
 */

export const GEN_MODES = ["generate", "remix"] as const;
export const GenModeSchema = z.enum(GEN_MODES);
export type GenMode = z.infer<typeof GenModeSchema>;

/** `mock` for tests (spends nothing), `higgsfield` (CLI on the user's subscription, the default), `kie` (fallback). */
export const GEN_PROVIDERS = ["mock", "higgsfield", "kie"] as const;
export const GenProviderSchema = z.enum(GEN_PROVIDERS);
export type GenProvider = z.infer<typeof GenProviderSchema>;

export const GEN_JOB_STATUSES = ["initiated", "in_progress", "success", "failure"] as const;
export const GenJobStatusSchema = z.enum(GEN_JOB_STATUSES);
export type GenJobStatus = z.infer<typeof GenJobStatusSchema>;
export const isFinalGenStatus = (s: GenJobStatus) => s === "success" || s === "failure";

/** Failure codes are ours (never provider text), so they are safe to store, log and show. */
export const GEN_ERROR_CODES = [
  "cap_exceeded",
  "estimate_changed",
  "provider_auth",
  "provider_credits",
  "provider_rejected",
  "provider_timeout",
  "provider_error",
  "bad_result",
  "source_not_found",
  "source_not_image",
  "references_unsupported",
  "canceled",
  "internal",
  "paid_run_off",
] as const;
export const GenErrorCodeSchema = z.enum(GEN_ERROR_CODES);
export type GenErrorCode = z.infer<typeof GenErrorCodeSchema>;

/** Paid Run is off unless the server opts in (narrow after the verify round, 2026-12-08). Estimates still work. */
export const PAID_RUN_OFF_MESSAGE = "Paid runs are off in this build. Estimates still work.";

export const GEN_PROMPT_MAX = 4000;
export const GEN_MAX_SOURCES = 4;
export const GEN_SIDE_MIN = 256;
export const GEN_SIDE_MAX = 4096;
export const GEN_OPTION_MAX = 20;

/** An image (or video poster) to remix: an item, or one part of a composite item ("assets[3]"). */
export const GenSourceSchema = z.strictObject({
  itemId: z.string().min(1).max(200),
  part: z.string().min(1).max(100).nullable().optional(),
});
export type GenSource = z.infer<typeof GenSourceSchema>;

/**
 * Where the result goes on a canvas. Omit x/y for the free spot nearest the middle (findFreeCentre). With `frameId`
 * the result lands as a layer in that frame (a storyboard shot or a frame with no make) and nowhere else (W1-B1).
 */
export const GenCanvasTargetSchema = z.strictObject({
  canvasId: z.string().min(1).max(100),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  frameId: z.string().min(1).max(100).optional(),
  /** "left": x is the result's left edge, not its centre (a result placed beside the selection). */
  align: z.literal("left").optional(),
});
export type GenCanvasTarget = z.infer<typeof GenCanvasTargetSchema>;

const side = z.number().int().min(GEN_SIDE_MIN).max(GEN_SIDE_MAX);

const genBase = {
  mode: GenModeSchema,
  prompt: z.string().trim().min(1).max(GEN_PROMPT_MAX),
  /** generate: 0 to GEN_MAX_SOURCES references; remix: 1 to GEN_MAX_SOURCES. Only library or store media; remote refs are refused. */
  sources: z.array(GenSourceSchema).max(GEN_MAX_SOURCES).default([]),
  /** Provider model id (e.g. Higgsfield `gpt_image_2`, `nano_banana_2`). Omit for the provider default per mode. */
  model: z.string().trim().min(1).max(100).optional(),
  /**
   * The level of the chosen model (`resolution` flag, e.g. "1k", "2k", "4k") and its quality where it has one. Each is
   * checked against the provider's options table (GET /api/generate/options); omitted means the model's default.
   * Soul's level is its `quality` flag (it has no resolution).
   */
  resolution: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
  quality: z.string().trim().min(1).max(GEN_OPTION_MAX).optional(),
  width: side.optional(),
  height: side.optional(),
  canvas: GenCanvasTargetSchema.nullable().optional(),
  /** Save the result to this user board as well. */
  boardId: z.string().min(1).max(200).nullable().optional(),
};

/** generate takes 0 to 4 reference sources (used only by providers that take them); remix needs 1 to 4. */
const sourcesFitMode = (v: { mode: GenMode; sources: GenSource[] }) =>
  v.mode === "generate" ? v.sources.length <= GEN_MAX_SOURCES : v.sources.length >= 1;
const SOURCES_MESSAGE = "generate takes 0 to 4 reference sources; remix takes 1 to 4";

/** POST /api/generate/estimate. Spends nothing. */
export const GenEstimateRequestSchema = z.strictObject(genBase).refine(sourcesFitMode, { message: SOURCES_MESSAGE, path: ["sources"] });
export type GenEstimateRequest = z.infer<typeof GenEstimateRequestSchema>;

/**
 * What the owner approved on the estimate (Sol review WARN 1): the server prices the run again and refuses it (409
 * `estimate_changed`) when any field differs, a lower price included. Required: a run without it is refused (400).
 */
export const GenApprovalSchema = z.strictObject({
  provider: GenProviderSchema,
  model: z.string().trim().min(1).max(100),
  resolution: z.string().trim().min(1).max(GEN_OPTION_MAX).nullable(),
  quality: z.string().trim().min(1).max(GEN_OPTION_MAX).nullable(),
  aspect: z.string().trim().min(1).max(GEN_OPTION_MAX),
  sourceCount: z.number().int().min(0).max(GEN_MAX_SOURCES),
  credits: z.number().nonnegative().max(10_000),
  /** The estimate's `approvalKey`: required for a paid or frame Run; one job per key. */
  key: z.string().regex(/^a_[0-9a-f]{32}$/).optional(),
});
export type GenApproval = z.infer<typeof GenApprovalSchema>;

/**
 * POST /api/generate. `maxCredits` is the estimate the user (or the agent run the user allowed) saw. The server
 * refuses with 409 `estimate_changed` when its own estimate is higher or differs from `approved` in any field,
 * and 402 `cap_exceeded` past the daily cap.
 */
export const GenerateRequestSchema = z
  .strictObject({
    ...genBase,
    maxCredits: z.number().nonnegative().max(10_000),
    /** The provider of the estimate the user approved; the server refuses the run (409) when it is no longer the configured one. */
    provider: GenProviderSchema.optional(),
    approved: GenApprovalSchema,
  })
  .refine(sourcesFitMode, { message: SOURCES_MESSAGE, path: ["sources"] });
export type GenerateRequest = z.infer<typeof GenerateRequestSchema>;

/** A source whose media would leave this machine (sent to the provider), with its rights stamp. Shown before running. */
export const GenSentMediaSchema = z.object({
  itemId: z.string(),
  part: z.string().nullable(),
  title: z.string(),
  rightsUse: z.enum(["educational", "open-licence", "owned"]),
  commercialUse: z.boolean(),
});

export const GenEstimateSchema = z.object({
  provider: GenProviderSchema,
  model: z.string(),
  /** Provider credits for this one call (Higgsfield credits; mock: STASH_MOCK_GEN_CREDITS, default 1). */
  credits: z.number().nonnegative(),
  spentToday: z.number().nonnegative(),
  dailyCap: z.number().nonnegative(),
  /** false when credits would pass the cap; `reason` says why. */
  allowed: z.boolean(),
  reason: z.string().nullable(),
  sendsMedia: z.array(GenSentMediaSchema),
  /**
   * The resolved choice this price is for (absent on estimates stored before generation options): Run sends exactly
   * these. null where the model has no such option.
   */
  resolution: z.string().nullable().optional(),
  quality: z.string().nullable().optional(),
  aspect: z.string().optional(),
  sourceCount: z.number().int().nonnegative().optional(),
  /** false when the price is a fixed number in code, not a live quote from the provider (Kie). */
  livePrice: z.boolean().optional(),
  /** The pixel size the picture is made at (the level's long side at `aspect`). */
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** The target frame: its size, and whether the picture is cropped to it (other shape) or smaller than it. */
  frame: z.object({ id: z.string(), width: z.number(), height: z.number(), crop: z.boolean(), smaller: z.boolean(), name: z.string().optional() }).optional(),
  /** Sent back as `approved.key` on Run: the server holds this estimate's quote under it (one job per key). */
  approvalKey: z.string().optional(),
  /** Quote creation time (Unix ms), used only to bound card refresh. */
  issuedAt: z.number().optional(),
});
export type GenEstimate = z.infer<typeof GenEstimateSchema>;
export const GenEstimateResponseSchema = z.object({ estimate: GenEstimateSchema });

export const GenJobSchema = z.object({
  id: z.string().regex(/^g_[0-9a-f]{32}$/),
  status: GenJobStatusSchema,
  /** Accepted provider task identifier, persisted before any status reads. Absent for blocking providers and legacy jobs. */
  providerJobId: z.string().min(1).max(512).optional(),
  /** A restart interrupted a submission with no recoverable id. Terminal, but not a confirmed provider failure.
   * Keep the legacy failure status/code so older releases can read the row. */
  outcome: z.literal("unknown").optional(),
  mode: GenModeSchema,
  provider: GenProviderSchema,
  model: z.string(),
  prompt: z.string(),
  sources: z.array(z.object({ itemId: z.string(), part: z.string().nullable() })),
  credits: z.number().nonnegative(),
  /**
   * The requested level, quality and aspect (the provider does not report what it really used). Absent on jobs
   * stored before generation options: no level is invented for them.
   */
  resolution: z.string().nullable().optional(),
  quality: z.string().nullable().optional(),
  aspect: z.string().optional(),
  /** maxCredits of the run the user approved. `credits` is the fresh estimate reserved under the cap. */
  approvedCredits: z.number().nonnegative().optional(),
  /** Credits the provider reported it charged, also when the result could not be saved; null when it reported none. */
  chargedCredits: z.number().nonnegative().nullable().optional(),
  /** Pre-allocated user item id (`u_<hex>`). The item exists only once status is success. */
  itemId: z.string().regex(/^u_[0-9a-f]{32}$/),
  canvasId: z.string().nullable(),
  /** The placeholder item node on the canvas; it becomes the result in place. null for a job with a target frame. */
  nodeId: z.string().nullable(),
  /** The target frame (W1-B1) and the approval key the job was started with (one job per key). */
  frameId: z.string().nullable().optional(),
  approvalKey: z.string().nullable().optional(),
  /** The pixel size asked of the provider. */
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** The pixel size the provider returned (set on success), and a note when it is not the size asked. */
  resultWidth: z.number().int().positive().optional(),
  resultHeight: z.number().int().positive().optional(),
  sizeNote: z.string().optional(),
  /** Set when a frame job ends: placed in the frame, or "made, not placed" with the reason. */
  landing: z.object({ placed: z.boolean(), reason: z.string().nullable(), layerId: z.string().optional() }).optional(),
  requestedBy: z.string(), // "user" | "agent:<name>"
  errorCode: GenErrorCodeSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GenJob = z.infer<typeof GenJobSchema>;
export const GenJobResponseSchema = z.object({ job: GenJobSchema });

/**
 * GET /api/generate/:approvalKey (fix batch 1, B-05): what an estimate card may offer. `job`: the key started this job
 * (show it, never Run again). `unused`: Run is open. `replaced`: the card was priced again elsewhere. `unknown`: the
 * estimate expired (a restart, or too old); price it again.
 */
export const GenKeyStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("job"), job: GenJobSchema }),
  z.object({ status: z.literal("unused") }),
  z.object({ status: z.literal("replaced") }),
  z.object({ status: z.literal("unknown") }),
]);
export type GenKeyStatus = z.infer<typeof GenKeyStatusSchema>;
export const GenKeyStatusResponseSchema = z.object({ key: GenKeyStatusSchema });

/** Typed generation block on a generated item's provenance (null/absent on every other item). */
export const GenerationProvenanceSchema = z.object({
  jobId: z.string(),
  mode: GenModeSchema,
  provider: GenProviderSchema,
  model: z.string(),
  prompt: z.string(),
  sourceItemIds: z.array(z.string()),
  /** Each source with its part (fix batch 1, W-05); absent on older items. */
  sources: z.array(z.object({ itemId: z.string(), part: z.string().nullable() })).optional(),
  /** The requested level and quality (absent on items made before generation options). */
  resolution: z.string().nullable().optional(),
  quality: z.string().nullable().optional(),
  /** The full request record (W1-B1); absent on older items. */
  aspect: z.string().optional(),
  canvasId: z.string().nullable().optional(),
  frameId: z.string().nullable().optional(),
  /** Requested pixels and actual provider output. Older records omitted both. */
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  resultWidth: z.number().int().positive().optional(),
  resultHeight: z.number().int().positive().optional(),
  quotedCredits: z.number().nonnegative().optional(),
  chargedCredits: z.number().nonnegative().nullable().optional(),
});
export type GenerationProvenance = z.infer<typeof GenerationProvenanceSchema>;

/**
 * Rights of a generated item: owned by the user ("user-generated"). Commercial use follows the sources: a remix of
 * any source without commercial use stays reference-only (commercialUse false). Text-only generation is commercial.
 * Provider terms are not legal clearance; the note says so.
 */
export function generatedRights(input: {
  setAt: string;
  provider: GenProvider;
  model: string;
  sources: Rights[];
  resolution?: string | null;
  quality?: string | null;
}): Rights {
  const asked = [input.resolution ? `level ${input.resolution}` : null, input.quality ? `quality ${input.quality}` : null].filter(Boolean);
  const commercialUse = input.sources.every((r) => r.commercialUse);
  return {
    use: "owned",
    educationalUse: true,
    commercialUse,
    redistribution: false,
    attribution: "Stash owner (generated).",
    note:
      `Generated in Stash House with ${input.provider} ${input.model}` +
      (asked.length ? ` (requested ${asked.join(", ")})` : "") +
      "." +
      (input.sources.length
        ? commercialUse
          ? " Remixed from sources that allow commercial use."
          : " Remixed from reference-only sources: keep it reference-only."
        : "") +
      " Provider terms apply; not legal clearance.",
    basis: "user-generated",
    setAt: input.setAt,
  };
}

/**
 * One choosable parameter of a model: its allowed values in order (low to high) and its default. `level` marks a
 * quality flag that is the model's level (Soul: 1.5k, 2k), shown on the level slider.
 */
export const GenOptionParamSchema = z.object({
  values: z.array(z.string().min(1).max(GEN_OPTION_MAX)).min(1),
  default: z.string().min(1).max(GEN_OPTION_MAX),
  level: z.boolean().optional(),
});
export type GenOptionParam = z.infer<typeof GenOptionParamSchema>;

/** What a model makes. Only image models exist today; the type allows video for a later slice (W2-1a). */
export const GEN_MEDIA_KINDS = ["image", "video"] as const;
export const GenMediaKindSchema = z.enum(GEN_MEDIA_KINDS);
export type GenMediaKind = z.infer<typeof GenMediaKindSchema>;

/**
 * Catalog declarations (W2-1a). `publicOptions` sends them since W2-1b, for the make bar.
 * An input slot a model takes: `max` items (the prompt is one), needed in the modes listed in `requiredIn`. The start
 * and end frame slots are declared types only: no model has them yet.
 */
export const GEN_INPUT_SLOTS = ["prompt", "sources", "startFrame", "endFrame"] as const;
export const GenInputSlotSchema = z.object({
  id: z.enum(GEN_INPUT_SLOTS),
  label: z.string(),
  max: z.number().int().nonnegative(),
  requiredIn: z.array(GenModeSchema),
});
export type GenInputSlot = z.infer<typeof GenInputSlotSchema>;

/** One setting a model takes (its id is the request field and the provider flag): allowed values in order and the default. */
export const GenSettingSchema = z.object({
  id: z.string().min(1).max(40),
  label: z.string(),
  values: z.array(z.string().min(1).max(GEN_OPTION_MAX)).min(1),
  default: z.string().min(1).max(GEN_OPTION_MAX),
  /** This setting is the model's level (shown on the level slider): the resolution, or the quality of a model with no resolution. */
  level: z.boolean().optional(),
});
export type GenSetting = z.infer<typeof GenSettingSchema>;

/** The limits a request to a model is held to; each one is a check that exists today (see the catalog in options.ts). */
export const GenLimitsSchema = z.object({
  promptMax: z.number().int().positive(),
  sourcesMax: z.number().int().nonnegative(),
  sideMin: z.number().int().positive(),
  sideMax: z.number().int().positive(),
  /** The largest source file in bytes; only on a model whose provider code has such a cap. */
  sourceBytesMax: z.number().int().positive().optional(),
});
export type GenLimits = z.infer<typeof GenLimitsSchema>;

/** One model the configured provider offers. No prices: those come from the estimate. */
export const GenModelOptionSchema = z.object({
  id: z.string().min(1).max(100),
  label: z.string(),
  kind: GenMediaKindSchema,
  modes: z.array(GenModeSchema).min(1),
  /** Other ids the server accepts for this model (e.g. nano_banana_pro for nano_banana_2). */
  aliases: z.array(z.string()).optional(),
  resolution: GenOptionParamSchema.nullable(),
  quality: GenOptionParamSchema.nullable(),
  /** Most source images one call takes (0: none). */
  maxSources: z.number().int().nonnegative(),
  /**
   * The catalog declarations (W2-1b: the make bar reads them). Absent from an older server. `settings` are the same
   * values as `resolution` and `quality`; `limits` are the checks the server holds a request to.
   */
  settings: z.array(GenSettingSchema).optional(),
  slots: z.array(GenInputSlotSchema).optional(),
  limits: GenLimitsSchema.optional(),
});
export type GenModelOption = z.infer<typeof GenModelOptionSchema>;

/** GET /api/generate/options: the configured provider's options table. */
export const GenOptionsSchema = z.object({
  provider: GenProviderSchema,
  /** false when the provider's prices are fixed numbers in code, not live quotes (Kie). */
  livePrice: z.boolean(),
  defaults: z.object({ generate: z.string(), remix: z.string() }),
  models: z.array(GenModelOptionSchema),
  /** Whether Run may spend: true for mock; for a paid provider only with the server opt-in. Absent (older server): false. */
  paidRun: z.boolean().default(false),
});
export type GenOptions = z.infer<typeof GenOptionsSchema>;
/** What today's ledger has spent and the daily cap, read when the options are (W1-B2: Run all checks its total first). */
export const GenCapSchema = z.object({ spentToday: z.number().nonnegative(), dailyCap: z.number().nonnegative() });
export type GenCap = z.infer<typeof GenCapSchema>;
/** `open` (W1-B2 fix batch 1): with `?canvas=`, that canvas's open frame jobs of this requester, so a reload shows their marks. */
export const GenOptionsResponseSchema = z.object({ options: GenOptionsSchema, cap: GenCapSchema.optional(), open: z.array(GenJobSchema).optional() });
