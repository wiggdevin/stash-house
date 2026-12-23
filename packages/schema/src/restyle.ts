import { z } from "zod";
import { GenProviderSchema } from "./generation";

/** A restyle set: up to 20 saved layouts, each redrawn in the look of one saved style. */
export const RESTYLE_LAYOUTS_MAX = 20;
export const RESTYLE_NOTES_MAX = 600;
export const RESTYLE_ID = /^rs_[0-9a-f]{16}$/;
export const RESTYLE_QUOTE_ID = /^rq_[0-9a-f]{16}$/;
/** Pass marks, measured on real sets. `look` is an indication: its good and bad scores sit close together. */
export const RESTYLE_MARKS = { colour: 0.9, layout: 2.5, look: 1.9 } as const;

const nn = z.number().finite().min(0);
const itemRef = z.strictObject({ itemId: z.string().min(1).max(200), part: z.string().min(1).max(60).nullable().optional() });
const notes = z.string().trim().max(RESTYLE_NOTES_MAX);
const rowIndex = z.number().int().min(0).max(RESTYLE_LAYOUTS_MAX - 1);
const refKey = (r: { itemId: string; part?: string | null }) => JSON.stringify([r.itemId, r.part ?? null]);

/** POST /api/restyle. Without a model, the tested one is used where the provider has it. */
export const CreateRestyleInputSchema = z.strictObject({
  style: itemRef,
  layouts: z.array(itemRef).min(1).max(RESTYLE_LAYOUTS_MAX),
  notes: notes.optional(),
  model: z.string().min(1).max(100).optional(), resolution: z.string().min(1).max(20).optional(), quality: z.string().min(1).max(20).optional(),
}).refine((v) => new Set(v.layouts.map(refKey)).size === v.layouts.length, { message: "each layout may be picked once", path: ["layouts"] })
  .refine((v) => !v.layouts.some((l) => refKey(l) === refKey(v.style)), { message: "the style cannot also be a layout", path: ["layouts"] });
export type CreateRestyleInput = z.infer<typeof CreateRestyleInputSchema>;
/** POST /api/restyle/[id]/start. `total` is the figure the person saw and agreed to. */
export const StartRestyleInputSchema = z.strictObject({ quoteId: z.string().regex(RESTYLE_QUOTE_ID), total: nn });
export type StartRestyleInput = z.infer<typeof StartRestyleInputSchema>;
/** POST /api/restyle/[id]/retry. Prices the chosen rows again; nothing runs until that new quote is started. */
export const RetryRestyleInputSchema = z.strictObject({
  rows: z.array(rowIndex).min(1).max(RESTYLE_LAYOUTS_MAX).refine((r) => new Set(r).size === r.length, "each row may be named once"),
  /** Replaces the style notes for these rows; left out, the set's own notes are used. */
  notes: notes.optional(),
});
export type RetryRestyleInput = z.infer<typeof RetryRestyleInputSchema>;

/**
 * quoted: never approved yet. paused: approved but not sent; needs a new price and approval. failed: stopped for
 * `reason`; see `credits` for what may have been charged. A row priced again keeps its state and its result until that
 * price is approved: `quote.items` says which rows a waiting price is for.
 */
export const RESTYLE_ROW_STATES = ["quoted", "queued", "running", "scoring", "done", "failed", "paused"] as const;
export const RestyleRowStateSchema = z.enum(RESTYLE_ROW_STATES);
export type RestyleRowState = z.infer<typeof RestyleRowStateSchema>;

export const RestyleScoresSchema = z.object({
  /** Share of the colours the result and the style have in common, 0 to 1. Colours only: never call it a style match. */
  colour: z.object({ score: z.number().min(0).max(1), pass: z.boolean() }).nullable(),
  /** 0 to 4: how much of the layout's arrangement is left. null: not checked. */
  layout: z.object({ score: z.number().min(0).max(4), pass: z.boolean() }).nullable(),
  /** 0 to 4: how far the look moved to the style. An indication. null: not checked. */
  look: z.object({ score: z.number().min(0).max(4), pass: z.boolean() }).nullable(),
  /** True only when all three were checked and all three pass. */
  matches: z.boolean(),
  /** The model that gave the layout and look scores, as it named itself. */
  judge: z.string().max(100).nullable(),
  /** Why something was not checked. */
  note: z.string().max(300).nullable(),
});
export type RestyleScores = z.infer<typeof RestyleScoresSchema>;

const titledRef = z.object({ itemId: z.string(), part: z.string().nullable(), title: z.string() });
export const RestyleRowSchema = z.object({
  index: rowIndex, layout: titledRef, state: RestyleRowStateSchema, reason: z.string().max(500).nullable(),
  /** Credits counted for this row's latest run: what the provider charged, or the quoted price until it says. 0: sent, then not charged. null: nothing was sent. */
  credits: nn.nullable(),
  jobId: z.string().nullable(), resultItemId: z.string().nullable(),
  /** Results of earlier runs of this row, oldest first. They stay in the library. */
  earlier: z.array(z.string()).max(50),
  notes: z.string().nullable(), scores: RestyleScoresSchema.nullable(),
});
export type RestyleRow = z.infer<typeof RestyleRowSchema>;

export const RestyleQuoteItemSchema = z.object({
  index: rowIndex, credits: nn.nullable(),
  /** Why this row cannot be made. It is left out of the total and does not stop the others. */
  refused: z.string().max(500).nullable(),
  aspect: z.string().nullable(), width: z.number().int().positive().nullable(), height: z.number().int().positive().nullable(),
  /** What happens to a layout whose shape the model cannot make, such as a tall page. */
  shapeNote: z.string().max(400).nullable(),
});
export type RestyleQuoteItem = z.infer<typeof RestyleQuoteItemSchema>;
export const RestyleQuoteSchema = z.object({
  id: z.string().regex(RESTYLE_QUOTE_ID), createdAt: z.string(), expiresAt: z.string(), notes: z.string().nullable(),
  items: z.array(RestyleQuoteItemSchema).min(1).max(RESTYLE_LAYOUTS_MAX),
  /** Credits for every row that can be made. This is what the person approves. */
  total: nn,
  /** Read when answered, not when priced: other generations share the day's credits. */
  spentToday: nn, dailyCap: nn, fits: z.boolean(), paidRuns: z.boolean(),
  /** Why it cannot be started now, or null. */
  blocked: z.string().max(500).nullable(),
  /** Who the pictures go to. Show it before the approval. */
  sharing: z.object({ provider: z.string().max(300), judge: z.string().max(300).nullable() }),
});
export type RestyleQuote = z.infer<typeof RestyleQuoteSchema>;

export const RestyleSetSchema = z.object({
  id: z.string().regex(RESTYLE_ID), createdAt: z.string(), updatedAt: z.string(),
  style: titledRef, notes: z.string().nullable(),
  provider: GenProviderSchema, model: z.string(), resolution: z.string().nullable(), quality: z.string().nullable(),
  rows: z.array(RestyleRowSchema).min(1).max(RESTYLE_LAYOUTS_MAX),
  /** A price waiting for approval, or null. */
  quote: RestyleQuoteSchema.nullable(),
  /** The last approval: its total, and how much of it is used or held by rows already sent. */
  approval: z.object({ quoteId: z.string(), total: nn, committed: nn, approvedAt: z.string() }).nullable(),
  /** True while rows are being made or scored. */
  active: z.boolean(),
});
export type RestyleSet = z.infer<typeof RestyleSetSchema>;
/** Answer of create, read, start and retry. */
export const RestyleResponseSchema = z.object({ set: RestyleSetSchema });

export const RestyleSummarySchema = RestyleSetSchema.pick({ id: true, createdAt: true, updatedAt: true, style: true, active: true })
  .extend({ rows: z.number().int().min(0), done: z.number().int().min(0), matched: z.number().int().min(0), failed: z.number().int().min(0), paused: z.number().int().min(0), needsApproval: z.boolean() });
export type RestyleSummary = z.infer<typeof RestyleSummarySchema>;
/** Answer of GET /api/restyle, newest change first. */
export const RestyleListResponseSchema = z.object({ sets: z.array(RestyleSummarySchema) });
/** Answer of DELETE. `running`: rows already sent, which finish and are kept in the library. */
export const RestyleDeletedSchema = z.object({ deleted: z.literal(true), running: z.number().int().min(0) });
