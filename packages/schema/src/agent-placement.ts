import { z } from "zod";
import { CanvasDisplaySchema } from "./kinds";
import { itemId, part, str, trimStr } from "./maker/shared";

/**
 * place_assets: input, and one typed outcome per requested item in request order, so a partial failure never hides
 * the items that did land and a retry resends only the failed subset.
 *
 * Idempotency: `operationId` is one user action, reused on retry (default scope: the run). Each item's `key` is its
 * slot within that operation (default: the occurrence of its (itemId, part) in the request). A retry with the same
 * operationId and key reports the node placed the first time as `already_placed` and writes nothing.
 */

const canvasId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const worldNumber = z.number().min(-1_000_000).max(1_000_000);

export const PLACEMENT_OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const PlacementOperationIdSchema = z.string().regex(PLACEMENT_OPERATION_ID_PATTERN);
export const PLACEMENT_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const PlacementKeySchema = z.string().regex(PLACEMENT_KEY_PATTERN);
export const PLACEMENT_LAYOUTS = ["grid", "row", "column", "free"] as const;
export const PlacementLayoutSchema = z.enum(PLACEMENT_LAYOUTS);
export type PlacementLayout = z.infer<typeof PlacementLayoutSchema>;
export const PLACE_ASSETS_MAX = 100;

export const PlaceAssetsItemInputSchema = z.strictObject({
  itemId,
  part,
  /** this placement's slot within operationId (default: the occurrence of its itemId and part) */
  key: PlacementKeySchema.optional(),
  x: worldNumber.optional(),
  y: worldNumber.optional(),
  display: CanvasDisplaySchema.optional(),
  parentId: str(100).nullable().optional(),
});
export type PlaceAssetsItemInput = z.infer<typeof PlaceAssetsItemInputSchema>;

export const PlaceAssetsInputSchema = z.strictObject({
  canvasId: canvasId.optional(),
  /** one user action, reused unchanged on retry */
  operationId: PlacementOperationIdSchema.optional(),
  items: z.array(PlaceAssetsItemInputSchema).min(1).max(PLACE_ASSETS_MAX).refine(
    (items) => { const keys = items.flatMap((i) => (i.key === undefined ? [] : [i.key])); return new Set(keys).size === keys.length; },
    { message: "item keys must be unique within one call" },
  ),
  layout: PlacementLayoutSchema.optional(),
  gap: z.number().min(0).max(1000).optional(),
  sectionName: trimStr(200).optional(),
});
export type PlaceAssetsInput = z.infer<typeof PlaceAssetsInputSchema>;

export const PLACEMENT_FAILURE_CODES = [
  "item_not_found",
  "item_unavailable",
  "part_not_found",
  "parent_not_found",
  "parent_not_allowed",
  "slot_conflict",
  "invalid_item",
] as const;
export const PlacementFailureCodeSchema = z.enum(PLACEMENT_FAILURE_CODES);
export type PlacementFailureCode = z.infer<typeof PlacementFailureCodeSchema>;

const outcomeBase = {
  index: z.number().int().nonnegative().max(PLACE_ASSETS_MAX - 1),
  itemId,
  part: z.string().max(100).nullable(),
};
const nodeRef = z.string().min(1).max(100);

export const PlaceAssetOutcomeSchema = z.discriminatedUnion("status", [
  /** placed by this call */
  z.strictObject({ ...outcomeBase, status: z.literal("placed"), nodeId: nodeRef, x: z.number(), y: z.number() }),
  /** placed by an earlier call with the same operationId and key; nothing new was written */
  z.strictObject({ ...outcomeBase, status: z.literal("already_placed"), nodeId: nodeRef, x: z.number().optional(), y: z.number().optional() }),
  /** not placed; the other items are unaffected */
  z.strictObject({ ...outcomeBase, status: z.literal("failed"), code: PlacementFailureCodeSchema, error: z.string().max(500), retryable: z.boolean() }),
]);
export type PlaceAssetOutcome = z.infer<typeof PlaceAssetOutcomeSchema>;
export type PlaceAssetStatus = PlaceAssetOutcome["status"];

export const PlaceAssetsCountsSchema = z.strictObject({
  requested: z.number().int().nonnegative(), placed: z.number().int().nonnegative(),
  alreadyPlaced: z.number().int().nonnegative(), failed: z.number().int().nonnegative(),
});
export type PlaceAssetsCounts = z.infer<typeof PlaceAssetsCountsSchema>;

export const PlaceAssetsResultSchema = z.strictObject({
  canvasId,
  layout: PlacementLayoutSchema,
  operationId: PlacementOperationIdSchema.optional(),
  outcomes: z.array(PlaceAssetOutcomeSchema).max(PLACE_ASSETS_MAX),
  counts: PlaceAssetsCountsSchema,
  /** nodes placed or already placed, in request order */
  nodeIds: z.array(nodeRef).max(PLACE_ASSETS_MAX),
  /** nodes placed by this call */
  placed: z.array(z.strictObject({ nodeId: nodeRef, itemId, part: z.string().max(100).nullable(), x: z.number(), y: z.number() })).max(PLACE_ASSETS_MAX),
  sectionId: nodeRef.optional(),
  /** a ready place_assets input for the retryable failures only (same operationId and keys) */
  retry: PlaceAssetsInputSchema.optional(),
});
export type PlaceAssetsResult = z.infer<typeof PlaceAssetsResultSchema>;

/** Counts outcomes the way PlaceAssetsResult reports them. */
export function countPlacements(outcomes: readonly PlaceAssetOutcome[]): PlaceAssetsCounts {
  const counts: PlaceAssetsCounts = { requested: outcomes.length, placed: 0, alreadyPlaced: 0, failed: 0 };
  for (const o of outcomes) if (o.status === "placed") counts.placed++; else if (o.status === "already_placed") counts.alreadyPlaced++; else counts.failed++;
  return counts;
}

/** Indexes of failed outcomes a caller may resend unchanged. */
export const retryablePlacementIndexes = (outcomes: readonly PlaceAssetOutcome[]): number[] =>
  outcomes.filter((o) => o.status === "failed" && o.retryable).map((o) => o.index);
