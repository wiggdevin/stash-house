import { z } from "zod";
import type { Rights } from "./primitives";
import { itemId, nnInt, nodeId, posInt, trimStr } from "./maker/shared";

const GenModeSchema = z.enum(["generate", "remix"]);
export type GenMode = z.infer<typeof GenModeSchema>;
export const GenProviderSchema = z.enum(["mock", "higgsfield", "kie", "codex"]);
export type GenProvider = z.infer<typeof GenProviderSchema>;
export const GenJobStatusSchema = z.enum(["initiated", "in_progress", "success", "failure"]);
export type GenJobStatus = z.infer<typeof GenJobStatusSchema>;
export const isFinalGenStatus = (s: GenJobStatus) => s === "success" || s === "failure";

export const GEN_ERROR_CODES = [
  "cap_exceeded", "estimate_changed", "provider_auth", "provider_credits", "provider_rejected", "provider_timeout",
  "provider_error", "bad_result", "source_not_found", "source_not_image", "references_unsupported", "canceled",
  "internal", "paid_run_off",
] as const;
export const GenErrorCodeSchema = z.enum(GEN_ERROR_CODES);
export type GenErrorCode = z.infer<typeof GenErrorCodeSchema>;
export const PAID_RUN_OFF_MESSAGE = "Paid runs are off in this build. Estimates still work.";

export const GEN_PROMPT_MAX = 4000;
export const GEN_MAX_SOURCES = 4;
export const GEN_SIDE_MIN = 256;
export const GEN_SIDE_MAX = 4096;
export const GEN_OPTION_MAX = 20;

const nnNum = z.number().nonnegative();
const optStr = trimStr(GEN_OPTION_MAX);
const side = z.number().int().min(GEN_SIDE_MIN).max(GEN_SIDE_MAX);
const dims = { width: posInt.optional(), height: posInt.optional(), resultWidth: posInt.optional(), resultHeight: posInt.optional() };

export const GenSourceSchema = z.strictObject({ itemId, part: nodeId.nullable().optional() });
export type GenSource = z.infer<typeof GenSourceSchema>;

export const GenCanvasTargetSchema = z.strictObject({
  canvasId: nodeId, x: z.number().finite().optional(), y: z.number().finite().optional(),
  frameId: nodeId.optional(), align: z.literal("left").optional(),
});
export type GenCanvasTarget = z.infer<typeof GenCanvasTargetSchema>;
/** A shape such as "4:3". The model's nearest shape is used; a target frame's own shape wins. */
export const GenAspectSchema = z.string().regex(/^[1-9]\d?:[1-9]\d?$/);

const genBase = {
  mode: GenModeSchema, prompt: trimStr(GEN_PROMPT_MAX),
  sources: z.array(GenSourceSchema).max(GEN_MAX_SOURCES).default([]),
  model: trimStr(100).optional(), resolution: optStr.optional(), quality: optStr.optional(),
  width: side.optional(), height: side.optional(), aspect: GenAspectSchema.optional(),
  canvas: GenCanvasTargetSchema.nullable().optional(), boardId: itemId.nullable().optional(),
};
const sourcesFitMode = (v: { mode: GenMode; sources: GenSource[] }) =>
  v.mode === "generate" ? v.sources.length <= GEN_MAX_SOURCES : v.sources.length >= 1;
const SOURCES_MESSAGE = "generate takes 0 to 4 reference sources; remix takes 1 to 4";

export const GenEstimateRequestSchema = z.strictObject(genBase).refine(sourcesFitMode, { message: SOURCES_MESSAGE, path: ["sources"] });
export type GenEstimateRequest = z.infer<typeof GenEstimateRequestSchema>;

const GenApprovalSchema = z.strictObject({
  provider: GenProviderSchema, model: trimStr(100), resolution: optStr.nullable(), quality: optStr.nullable(),
  aspect: optStr, sourceCount: z.number().int().min(0).max(GEN_MAX_SOURCES),
  credits: nnNum.max(10_000), key: z.string().regex(/^a_[0-9a-f]{32}$/).optional(),
});
export type GenApproval = z.infer<typeof GenApprovalSchema>;

export const GenerateRequestSchema = z.strictObject({
  ...genBase, maxCredits: nnNum.max(10_000), provider: GenProviderSchema.optional(), approved: GenApprovalSchema,
}).refine(sourcesFitMode, { message: SOURCES_MESSAGE, path: ["sources"] });
export type GenerateRequest = z.infer<typeof GenerateRequestSchema>;

export const GenEstimateSchema = z.object({
  provider: GenProviderSchema, model: z.string(), credits: nnNum, spentToday: nnNum, dailyCap: nnNum,
  allowed: z.boolean(), reason: z.string().nullable(),
  sendsMedia: z.array(z.object({ itemId: z.string(), part: z.string().nullable(), title: z.string(), rightsUse: z.enum(["educational", "open-licence", "owned"]), commercialUse: z.boolean() })),
  resolution: z.string().nullable().optional(), quality: z.string().nullable().optional(), aspect: z.string().optional(),
  sourceCount: nnInt.optional(), livePrice: z.boolean().optional(), width: posInt.optional(), height: posInt.optional(),
  frame: z.object({ id: z.string(), width: z.number(), height: z.number(), crop: z.boolean(), smaller: z.boolean(), name: z.string().optional() }).optional(),
  approvalKey: z.string().optional(), issuedAt: z.number().optional(),
});
export type GenEstimate = z.infer<typeof GenEstimateSchema>;
export const GenEstimateResponseSchema = z.object({ estimate: GenEstimateSchema });

const sourceRef = z.object({ itemId: z.string(), part: z.string().nullable() });
export const GenJobSchema = z.object({
  id: z.string().regex(/^g_[0-9a-f]{32}$/), status: GenJobStatusSchema,
  providerJobId: z.string().min(1).max(512).optional(), outcome: z.literal("unknown").optional(),
  mode: GenModeSchema, provider: GenProviderSchema, model: z.string(), prompt: z.string(),
  sources: z.array(sourceRef), credits: nnNum,
  resolution: z.string().nullable().optional(), quality: z.string().nullable().optional(), aspect: z.string().optional(),
  approvedCredits: nnNum.optional(), chargedCredits: nnNum.nullable().optional(),
  itemId: z.string().regex(/^u_[0-9a-f]{32}$/), canvasId: z.string().nullable(), nodeId: z.string().nullable(),
  frameId: z.string().nullable().optional(), approvalKey: z.string().nullable().optional(),
  ...dims, sizeNote: z.string().optional(),
  landing: z.object({ placed: z.boolean(), reason: z.string().nullable(), layerId: z.string().optional() }).optional(),
  requestedBy: z.string(), errorCode: GenErrorCodeSchema.nullable(), createdAt: z.string(), updatedAt: z.string(),
});
export type GenJob = z.infer<typeof GenJobSchema>;
export const GenJobResponseSchema = z.object({ job: GenJobSchema });

const GenKeyStatusSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("job"), job: GenJobSchema }),
  z.object({ status: z.literal("unused") }),
  z.object({ status: z.literal("replaced") }),
  z.object({ status: z.literal("unknown") }),
]);
export type GenKeyStatus = z.infer<typeof GenKeyStatusSchema>;
export const GenKeyStatusResponseSchema = z.object({ key: GenKeyStatusSchema });

export const GenerationProvenanceSchema = z.object({
  jobId: z.string(), mode: GenModeSchema, provider: GenProviderSchema, model: z.string(), prompt: z.string(),
  sourceItemIds: z.array(z.string()), sources: z.array(sourceRef).optional(),
  resolution: z.string().nullable().optional(), quality: z.string().nullable().optional(), aspect: z.string().optional(),
  canvasId: z.string().nullable().optional(), frameId: z.string().nullable().optional(),
  ...dims, quotedCredits: nnNum.optional(), chargedCredits: nnNum.nullable().optional(),
  /** Made but not saved by the owner yet: left out of library listings until it is kept, filed on a board or favorited. */
  draft: z.literal(true).optional(),
});
export type GenerationProvenance = z.infer<typeof GenerationProvenanceSchema>;

export function generatedRights(input: {
  setAt: string; provider: GenProvider; model: string; sources: Rights[]; resolution?: string | null; quality?: string | null;
}): Rights {
  const asked = [input.resolution ? `level ${input.resolution}` : null, input.quality ? `quality ${input.quality}` : null].filter(Boolean);
  const commercialUse = input.sources.every((r) => r.commercialUse);
  return {
    use: "owned", educationalUse: true, commercialUse, redistribution: false,
    attribution: "Stash owner (generated).",
    note: `Generated in Stash House with ${input.provider} ${input.model}${asked.length ? ` (requested ${asked.join(", ")})` : ""}.${
      input.sources.length ? (commercialUse ? " Remixed from sources that allow commercial use." : " Remixed from reference-only sources: keep it reference-only.") : ""
    } Provider terms apply; not legal clearance.`,
    basis: "user-generated", setAt: input.setAt,
  };
}

const optVal = z.string().min(1).max(GEN_OPTION_MAX);
const GenOptionParamSchema = z.object({ values: z.array(optVal).min(1), default: optVal, level: z.boolean().optional() });
export type GenOptionParam = z.infer<typeof GenOptionParamSchema>;

export const GEN_MEDIA_KINDS = ["image", "video"] as const;
const GenMediaKindSchema = z.enum(GEN_MEDIA_KINDS);
export type GenMediaKind = z.infer<typeof GenMediaKindSchema>;

const GenInputSlotSchema = z.object({ id: z.enum(["prompt", "sources", "startFrame", "endFrame"]), label: z.string(), max: nnInt, requiredIn: z.array(GenModeSchema) });
export type GenInputSlot = z.infer<typeof GenInputSlotSchema>;

const GenSettingSchema = GenOptionParamSchema.extend({ id: z.string().min(1).max(40), label: z.string() });
export type GenSetting = z.infer<typeof GenSettingSchema>;

const GenLimitsSchema = z.object({ promptMax: posInt, sourcesMax: nnInt, sideMin: posInt, sideMax: posInt, sourceBytesMax: posInt.optional() });
export type GenLimits = z.infer<typeof GenLimitsSchema>;

const GenModelOptionSchema = z.object({
  id: nodeId, label: z.string(), kind: GenMediaKindSchema, modes: z.array(GenModeSchema).min(1),
  aliases: z.array(z.string()).optional(), resolution: GenOptionParamSchema.nullable(), quality: GenOptionParamSchema.nullable(),
  maxSources: nnInt, settings: z.array(GenSettingSchema).optional(), slots: z.array(GenInputSlotSchema).optional(), limits: GenLimitsSchema.optional(),
});
export type GenModelOption = z.infer<typeof GenModelOptionSchema>;

export const GenOptionsSchema = z.object({
  provider: GenProviderSchema, livePrice: z.boolean(),
  defaults: z.object({ generate: z.string(), remix: z.string() }),
  models: z.array(GenModelOptionSchema), paidRun: z.boolean().default(false),
});
export type GenOptions = z.infer<typeof GenOptionsSchema>;
const GenCapSchema = z.object({ spentToday: nnNum, dailyCap: nnNum });
export type GenCap = z.infer<typeof GenCapSchema>;
export const GenOptionsResponseSchema = z.object({ options: GenOptionsSchema, cap: GenCapSchema.optional(), open: z.array(GenJobSchema).optional() });
