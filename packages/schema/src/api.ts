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
