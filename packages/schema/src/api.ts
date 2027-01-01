import { z } from "zod";
import { ItemKindSchema, ReferenceTypeSchema, ItemSummarySchema, StashItemSchema } from "./kinds";
import { BoardSchema, SaveSchema, SORT_METHODS } from "./library";
import { itemId, nnInt, posInt, str, trimStr } from "./maker/shared";
import { ImageQueryIdSchema, ItemInsightSchema, NearColorSchema } from "./insights";

export const PAGE_SIZE_DEFAULT = 50;
export const PAGE_SIZE_MAX = 200;

export const ListItemsQuerySchema = z.object({
  board: str(200).optional(), q: str(500).optional(), kind: ItemKindSchema.optional(), type: ReferenceTypeSchema.optional(),
  sort: z.enum(SORT_METHODS).optional(), favorite: z.literal("1").optional(),
  /** "hide" leaves out what was made or uploaded in Stash House (source "stash-studio"). Ignored on a board. */
  work: z.literal("hide").optional(),
  tab: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
  kinds: z.string().regex(/^[a-z-]+(,[a-z-]+){0,12}$/).optional(),
  sources: str(400).optional(), colors: z.string().regex(/^[0-9a-f]{6}(,[0-9a-f]{6}){0,4}$/i).optional(),
  similarTo: itemId.optional(), cursor: str(64).optional(),
  /** Rank by perceptual closeness to one exact colour (OKLab); `colors` keeps its bucket meaning. */
  nearColor: NearColorSchema.optional(),
  /** Rank by likeness to an image someone searched with (an ephemeral handle; see insights.ts). */
  imageQueryId: ImageQueryIdSchema.optional(),
  limit: z.coerce.number().int().positive().max(PAGE_SIZE_MAX).optional(),
});
export type ListItemsQuery = z.infer<typeof ListItemsQuerySchema>;

export const ItemsPageSchema = z.object({ items: z.array(ItemSummarySchema), pageInfo: z.object({ nextCursor: z.string().nullable(), total: nnInt }) });
export type ItemsPage = z.infer<typeof ItemsPageSchema>;
export const ItemResponseSchema = z.object({ item: StashItemSchema, insight: ItemInsightSchema.optional() });
export const BoardsResponseSchema = z.object({ boards: z.array(BoardSchema) });

const BoardTitleSchema = trimStr(200);
export const CreateBoardInputSchema = z.object({
  title: BoardTitleSchema, description: str(2000).nullable().optional(),
  parentId: itemId.nullable().optional(), isPrivate: z.boolean().optional(),
});
export const CreateSaveInputSchema = z.object({ boardId: itemId, itemIds: z.array(itemId).min(1).max(500), part: str(100).nullable().optional() });
export const UpdateBoardInputSchema = z.object({
  title: BoardTitleSchema.optional(), description: str(2000).nullable().optional(),
  isPrivate: z.boolean().optional(), cover: itemId.nullable().optional(),
  parentId: z.string().nullable().optional(),
  ord: z.number().int().min(0).max(100_000).optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined), { message: "give at least one field" });
export const ReorderBoardsInputSchema = z.strictObject({
  boardIds: z.array(itemId).min(1).max(500).refine((ids) => new Set(ids).size === ids.length, { message: "board ids must be unique" }),
  parentId: z.string().nullable().optional(),
});
export type ReorderBoardsInput = z.infer<typeof ReorderBoardsInputSchema>;
export const RenameCanvasInputSchema = z.strictObject({
  title: trimStr(200),
});
export type RenameCanvasInput = z.infer<typeof RenameCanvasInputSchema>;
export const RemoveSavesInputSchema = z.object({ saveIds: z.array(itemId).min(1).max(500) });

export const BATCH_SAVES_MAX = 500;
const BatchSaveIdsSchema = z.array(itemId).min(1).max(BATCH_SAVES_MAX).refine((ids) => new Set(ids).size === ids.length, { message: "save ids must be unique" });
export const BatchSavesInputSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["move", "copy"]), boardId: itemId, saveIds: BatchSaveIdsSchema, destinationId: itemId }),
  z.strictObject({ action: z.literal("remove"), boardId: itemId, saveIds: BatchSaveIdsSchema }),
  z.strictObject({ action: z.literal("previewDelete"), boardId: itemId, saveIds: BatchSaveIdsSchema }),
  z.strictObject({ action: z.literal("delete"), boardId: itemId, saveIds: BatchSaveIdsSchema, confirmation: itemId }),
]);
export const BatchSavesResponseSchema = z.object({ changed: nnInt, existing: nnInt });
export const DeletePreviewResponseSchema = z.object({
  eligible: nnInt, skipped: nnInt,
  boards: z.array(z.object({ id: z.string().min(1), title: z.string(), count: posInt })),
  confirmation: z.string().min(1),
});
export type DeletePreviewResponse = z.infer<typeof DeletePreviewResponseSchema>;
export const DeleteSavedItemsResponseSchema = z.object({ deleted: nnInt, removedSaves: nnInt });

export const MoveSaveInputSchema = z.object({ before: str(200).nullable(), after: str(200).nullable() });
export const SavesResponseSchema = z.object({ saves: z.array(SaveSchema) });

export const SAVED_ITEMS_MAX = 100;
export const SavedItemsQuerySchema = z.array(itemId).min(1).max(SAVED_ITEMS_MAX);
export const SavedItemsResponseSchema = z.object({ saved: z.array(z.object({ itemId: z.string(), boardIds: z.array(z.string()) })) });
export const SaveResponseSchema = z.object({ save: SaveSchema });
export const ApiErrorSchema = z.object({ error: z.string(), detail: z.unknown().optional() });

// ---- smart boards (F8) ----

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "dates are YYYY-MM-DD");
const ruleList = (max: number, each: z.ZodString) => z.array(each).min(1).max(max).refine((v) => new Set(v).size === v.length, { message: "values must be unique" });
/**
 * What a smart board holds. Every criterion given must match (AND). `q` is the word search, `semantic` matches by
 * meaning with the same relative threshold as semantic search (and by its words), `nearColor` keeps items holding that
 * colour (closest first), `date` is when the item was added (library items have none, so a date rule leaves them out).
 */
export const SmartRuleSchema = z.strictObject({
  q: trimStr(500).optional(), semantic: trimStr(500).optional(),
  kinds: z.array(ItemKindSchema).min(1).max(13).refine((v) => new Set(v).size === v.length, { message: "values must be unique" }).optional(), type: ReferenceTypeSchema.optional(),
  tags: ruleList(20, trimStr(80)).optional(), sources: ruleList(20, trimStr(120)).optional(),
  nearColor: NearColorSchema.optional(),
  date: z.strictObject({ from: day.optional(), to: day.optional() }).refine((d) => d.from !== undefined || d.to !== undefined, { message: "give from or to" })
    .refine((d) => !d.from || !d.to || d.from <= d.to, { message: "from is after to" }).optional(),
}).refine((r) => Object.values(r).some((v) => v !== undefined), { message: "a smart board needs at least one rule" });
export type SmartRule = z.infer<typeof SmartRuleSchema>;
export const CreateSmartBoardInputSchema = z.strictObject({
  title: BoardTitleSchema, description: str(2000).nullable().optional(), parentId: itemId.nullable().optional(), isPrivate: z.boolean().optional(),
  rule: SmartRuleSchema,
});
export const UpdateSmartBoardInputSchema = z.strictObject({ rule: SmartRuleSchema });
export const SmartPickInputSchema = z.strictObject({ itemId, mode: z.enum(["pin", "exclude"]).nullable() });
export const SmartBoardResponseSchema = z.object({
  board: BoardSchema,
  rule: SmartRuleSchema,
  pins: z.array(z.string()), excludes: z.array(z.string()),
  /** "pending" while a semantic rule's text waits for the local model; its semantic part then matches nothing yet. */
  semantic: z.enum(["none", "ready", "pending"]),
});
export type SmartBoardResponse = z.infer<typeof SmartBoardResponseSchema>;

// ---- inbox (F7) ----

export const INBOX_SUGGESTIONS_MAX = 3;
export const InboxSuggestionSchema = z.object({ boardId: z.string(), title: z.string(), score: z.number(), reasons: z.array(z.string()) });
/** `unsaved`: a made picture that is not in the library yet. */
export const InboxEntrySchema = z.object({ item: ItemSummarySchema, suggestions: z.array(InboxSuggestionSchema).max(INBOX_SUGGESTIONS_MAX), unsaved: z.literal(true).optional() });
export const InboxPageSchema = z.object({
  entries: z.array(InboxEntrySchema), pageInfo: z.object({ nextCursor: z.string().nullable(), total: nnInt }), dismissed: nnInt,
});
export type InboxPage = z.infer<typeof InboxPageSchema>;
export const InboxQuerySchema = z.object({
  cursor: str(64).optional(), limit: z.coerce.number().int().positive().max(PAGE_SIZE_MAX).optional(), dismissed: z.literal("1").optional(),
  /** `count=1` answers only the totals: no entries, so no suggestions are worked out. */
  count: z.literal("1").optional(),
});
export const InboxDismissInputSchema = z.strictObject({ itemIds: z.array(itemId).min(1).max(500) });

// ---- board deletion (F9) ----

/** The `digest` a preview answered: what the delete is confirmed against. Required unless `preview` is true. */
export const BoardDeletionDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const DeleteBoardsInputSchema = z.strictObject({
  boardIds: z.array(itemId).min(1).max(500).refine((ids) => new Set(ids).size === ids.length, { message: "board ids must be unique" }),
  preview: z.boolean().optional(),
  digest: BoardDeletionDigestSchema.optional(),
}).refine((v) => v.preview === true || v.digest !== undefined, { message: "preview first, then delete with its digest", path: ["digest"] });
/** What a board deletion removes. `digest` names exactly these boards and saves; a delete confirmed against it refuses once they change. */
export const BoardDeletionImpactSchema = z.object({ boardIds: z.array(z.string()), subBoards: nnInt, removedSaves: nnInt, keptItems: nnInt, digest: BoardDeletionDigestSchema });
export const UndoBoardDeletionInputSchema = z.strictObject({ undoId: z.string().regex(/^bd_[0-9a-f]{32}$/) });
