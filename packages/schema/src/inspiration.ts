import { z } from "zod";
import { HttpUrlSchema } from "./user-items";

/** One fan-out: references gathered from many places for a brief, kept out of the library until a person saves them. */
export const INSPIRATION_RESULTS_MAX = 120;
export const INSPIRATION_ID = /^ic_[0-9a-f]{16}$/;
const line = (max: number) => z.string().trim().min(1).max(max);
const httpsUrl = HttpUrlSchema.pipe(z.string().max(2048).refine((raw) => { const u = new URL(raw); return u.protocol === "https:" && !u.username && !u.password; }, "must be an https address without credentials"));

export const InspirationResultSchema = z.object({
  index: z.number().int().min(0).max(INSPIRATION_RESULTS_MAX - 1),
  /** Display name of the place it was found, such as "Rebrand Gallery" or "Pinterest". */
  source: line(60),
  title: line(200),
  pageUrl: httpsUrl,
  imageUrl: httpsUrl,
  tags: z.array(line(60)).max(12),
  note: z.string().trim().max(500).nullable(),
  savedItemId: z.string().max(200).nullable(),
  /** app: this server read it on the page it names. agent: an outside agent reported it, so the page is a claim. */
  foundBy: z.enum(["app", "agent"]),
});
export type InspirationResult = z.infer<typeof InspirationResultSchema>;

export const InspirationSourceReportSchema = z.object({
  source: line(60),
  status: z.enum(["ok", "empty", "failed", "skipped"]),
  count: z.number().int().min(0),
  /** What was read, or why nothing was. */
  detail: z.string().max(300),
});
export type InspirationSourceReport = z.infer<typeof InspirationSourceReportSchema>;

export const InspirationCollectionSchema = z.object({
  id: z.string().regex(INSPIRATION_ID),
  brief: line(300),
  createdAt: z.string(),
  updatedAt: z.string(),
  sources: z.array(InspirationSourceReportSchema).max(60),
  results: z.array(InspirationResultSchema).max(INSPIRATION_RESULTS_MAX),
});
export type InspirationCollection = z.infer<typeof InspirationCollectionSchema>;

export const InspirationSummarySchema = InspirationCollectionSchema.pick({ id: true, brief: true, createdAt: true, updatedAt: true })
  .extend({ count: z.number().int().min(0), saved: z.number().int().min(0) });
export type InspirationSummary = z.infer<typeof InspirationSummarySchema>;

export const CollectInspirationInputSchema = z.strictObject({ brief: line(300) });

/** What an agent working outside the app sends: finds from places the server cannot read itself. */
export const AddInspirationInputSchema = z.strictObject({
  brief: line(300).optional(),
  collectionId: z.string().regex(INSPIRATION_ID).optional(),
  results: z.array(z.strictObject({
    source: line(60), title: line(200), pageUrl: httpsUrl, imageUrl: httpsUrl,
    tags: z.array(line(60)).max(12).default([]), note: z.string().trim().max(500).optional(),
  })).min(1).max(INSPIRATION_RESULTS_MAX),
}).refine((v) => (v.brief === undefined) !== (v.collectionId === undefined), "give either brief (a new collection) or collectionId (add to one)");
export type AddInspirationInput = z.infer<typeof AddInspirationInputSchema>;

/** "Closest to your saves": a collection ordered by how near each picture is to what its owner already saved. */
export const TASTE_BOARDS_MAX = 100;
/** `?boards=a&boards=b`: ordinary or library boards to learn from. None given means every ordinary board plus favourites. Only the owner's own saves count. */
export const TasteBoardsSchema = z.array(z.string().min(1).max(200)).max(TASTE_BOARDS_MAX);
const count = z.number().int().min(0), place = count.max(INSPIRATION_RESULTS_MAX - 1);
/** How many saved pictures the order rests on, and how many boards they came from. */
const learnedFrom = z.object({ items: count, boards: count });
export const InspirationTasteSchema = z.discriminatedUnion("ready", [
  z.object({
    ready: z.literal(true),
    learnedFrom,
    /** Closest first. `near` is the one saved item most like the find; `boardId` is null when only a favourite. */
    order: z.array(z.object({ index: place, near: z.object({ itemId: z.string(), title: z.string(), boardId: z.string().nullable() }) })),
    /** Finds with no picture to compare, in collected order. They follow the ordered ones. */
    unread: z.array(place),
    /** Time ran out: some of `unread` are still being read, so asking again can answer with a fuller, different order. */
    partial: z.boolean(),
  }),
  z.object({
    ready: z.literal(false),
    learnedFrom,
    /** The fewest saved pictures an order can rest on. */
    needed: count,
    /** too_few_saves: not enough is saved. too_few_read: enough is saved, but too few of its pictures are analysed (they wait their turn, or cannot be read). */
    reason: z.enum(["too_few_saves", "too_few_read"]),
  }),
]);
export type InspirationTaste = z.infer<typeof InspirationTasteSchema>;
