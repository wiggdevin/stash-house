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
] as const;
export const GenErrorCodeSchema = z.enum(GEN_ERROR_CODES);
export type GenErrorCode = z.infer<typeof GenErrorCodeSchema>;

export const GEN_PROMPT_MAX = 4000;
export const GEN_MAX_SOURCES = 4;
export const GEN_SIDE_MIN = 256;
export const GEN_SIDE_MAX = 4096;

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
 * POST /api/generate. `maxCredits` is the estimate the user (or the agent run the user allowed) saw. The server
 * refuses with 409 `estimate_changed` when its own estimate is higher, and 402 `cap_exceeded` past the daily cap.
 */
export const GenerateRequestSchema = z
  .strictObject({ ...genBase, maxCredits: z.number().nonnegative().max(10_000) })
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
});
export type GenerationProvenance = z.infer<typeof GenerationProvenanceSchema>;

/**
 * Rights of a generated item: owned by the user ("user-generated"). Commercial use follows the sources: a remix of
 * any source without commercial use stays reference-only (commercialUse false). Text-only generation is commercial.
 * Provider terms are not legal clearance; the note says so.
 */
export function generatedRights(input: { setAt: string; provider: GenProvider; model: string; sources: Rights[] }): Rights {
  const commercialUse = input.sources.every((r) => r.commercialUse);
  return {
    use: "owned",
    educationalUse: true,
    commercialUse,
    redistribution: false,
    attribution: "Stash owner (generated).",
    note:
      `Generated in Stash House with ${input.provider} ${input.model}.` +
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
