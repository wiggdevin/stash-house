import { z } from "zod";
import { AutomaticFieldSchema, InsightStatusSchema, ItemSummarySchema } from "./kinds";
import { HexSchema } from "./primitives";
import { nnInt } from "./maker/shared";

/** Six hex digits, with or without '#': an exact colour to rank by (`nearColor`). */
export const NearColorSchema = z.string().regex(/^#?[0-9a-f]{6}$/i, "nearColor must be a six-digit hex colour, e.g. F76B15").transform((v) => v.replace(/^#/, "").toLowerCase());
/** An opaque handle for an image someone searched with (ephemeral, scoped to workspace and user). */
export const ImageQueryIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/, "imageQueryId is not a valid handle");

/** What a read knows of an item's automatic understanding, beside the canonical item (GET /api/items/[id]). */
export const ItemInsightSchema = z.object({
  status: InsightStatusSchema,
  automatic: z.array(AutomaticFieldSchema),
  suggestedTitle: z.string().nullable(),
  /** Display values: the stored value where the owner set one, else the generated one. */
  title: z.string(), tags: z.array(z.string()), colors: z.array(HexSchema), summary: z.string().nullable(),
  width: z.number().positive().nullable(), height: z.number().positive().nullable(),
  caption: z.string().nullable(),
});
export type ItemInsight = z.infer<typeof ItemInsightSchema>;

/** GET /api/search/semantic: matches by meaning that the plain word search did not find. Counted on its own. */
export const SemanticSearchResponseSchema = z.object({
  group: z.literal("semantic"),
  items: z.array(ItemSummarySchema),
  pageInfo: z.object({ nextCursor: z.string().nullable(), total: nnInt }),
  /** How many items in scope have a meaning vector yet, of how many that could. */
  coverage: z.object({ analysed: nnInt, total: nnInt }),
});
export type SemanticSearchResponse = z.infer<typeof SemanticSearchResponseSchema>;

export const InsightCountsSchema = z.object({ pending: nnInt, ready: nnInt, partial: nnInt, failed: nnInt, unsupported: nnInt, total: nnInt });
export type InsightCounts = z.infer<typeof InsightCountsSchema>;
/** GET /api/insights/status: what the UI needs to say "understanding…" honestly. */
export const InsightsStatusResponseSchema = z.object({
  /** The table exists in this database (an unmigrated store reports false and nothing else works). */
  available: z.boolean(),
  worker: z.object({ enabled: z.boolean(), catchUp: z.boolean(), running: z.boolean() }),
  model: z.object({ state: z.enum(["unknown", "up", "down", "off"]), checkedAt: z.string().nullable() }),
  /** This workspace's own items. */
  items: InsightCountsSchema,
  /** The shared reference library (counted only with catch-up on). */
  library: InsightCountsSchema,
});
export type InsightsStatusResponse = z.infer<typeof InsightsStatusResponseSchema>;
