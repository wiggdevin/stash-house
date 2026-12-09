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

/** `mock` for tests (spends nothing), `higgsfield` (CLI on Devin's subscription, the default), `kie` (fallback). */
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

/** Where the result goes on a canvas. Omit x/y for the free spot nearest the middle (findFreeCentre). */
export const GenCanvasTargetSchema = z.strictObject({
  canvasId: z.string().min(1).max(100),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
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
});
export type GenEstimate = z.infer<typeof GenEstimateSchema>;
export const GenEstimateResponseSchema = z.object({ estimate: GenEstimateSchema });

export const GenJobSchema = z.object({
  id: z.string().regex(/^g_[0-9a-f]{32}$/),
  status: GenJobStatusSchema,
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
  /** The placeholder item node on the canvas; it becomes the result in place. */
  nodeId: z.string().nullable(),
  requestedBy: z.string(), // "user" | "agent:<name>"
  errorCode: GenErrorCodeSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GenJob = z.infer<typeof GenJobSchema>;
export const GenJobResponseSchema = z.object({ job: GenJobSchema });

/** Typed generation block on a generated item's provenance (null/absent on every other item). */
export const GenerationProvenanceSchema = z.object({
  jobId: z.string(),
  mode: GenModeSchema,
  provider: GenProviderSchema,
  model: z.string(),
  prompt: z.string(),
  sourceItemIds: z.array(z.string()),
  /** The requested level and quality (absent on items made before generation options). */
  resolution: z.string().nullable().optional(),
  quality: z.string().nullable().optional(),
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

/** One model the configured provider offers. No prices: those come from the estimate. */
export const GenModelOptionSchema = z.object({
  id: z.string().min(1).max(100),
  label: z.string(),
  kind: z.literal("image"),
  modes: z.array(GenModeSchema).min(1),
  /** Other ids the server accepts for this model (e.g. nano_banana_pro for nano_banana_2). */
  aliases: z.array(z.string()).optional(),
  resolution: GenOptionParamSchema.nullable(),
  quality: GenOptionParamSchema.nullable(),
  /** Most source images one call takes (0: none). */
  maxSources: z.number().int().nonnegative(),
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
export const GenOptionsResponseSchema = z.object({ options: GenOptionsSchema });
