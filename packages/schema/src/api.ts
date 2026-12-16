import { z } from "zod";
import { ItemKindSchema, ReferenceTypeSchema, ItemSummarySchema, StashItemSchema } from "./kinds";
import { BoardSchema, SaveSchema, SORT_METHODS } from "./library";

/**
 * HTTP contract of the local API (Next route handlers under apps/web/src/app/api/, owned by builder A).
 * Builders B and C only call these; responses must parse with these schemas.
 */

export const PAGE_SIZE_DEFAULT = 50;
export const PAGE_SIZE_MAX = 200;

/** GET /api/items?board=&q=&kind=&sort=&favorite=1&cursor=&limit= */
export const ListItemsQuerySchema = z.object({
  board: z.string().max(200).optional(),
  q: z.string().max(500).optional(),
  kind: ItemKindSchema.optional(),
  type: ReferenceTypeSchema.optional(),
  sort: z.enum(SORT_METHODS).optional(),
  /** "1": only favourites of the local user (agent layer phase, owner Agent-C). */
  favorite: z.literal("1").optional(),
  /**
   * Maker layer (Maker-B builds the filtering): a pill slug (`/?tab=<slug>`; the server expands a saved filter), and
   * comma lists for multi-kind, source and colour filters (hex without `#`, at most five). `board=made` is the Made board.
   */
  tab: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
  kinds: z.string().regex(/^[a-z-]+(,[a-z-]+){0,12}$/).optional(),
  sources: z.string().max(400).optional(),
  colors: z.string().regex(/^[0-9a-f]{6}(,[0-9a-f]{6}){0,4}$/i).optional(),
  /** "More like this": items related to this one, scored by the server. Combines only with `limit`. */
  similarTo: z.string().min(1).max(200).optional(),
  cursor: z.string().max(64).optional(),
  limit: z.coerce.number().int().positive().max(PAGE_SIZE_MAX).optional(),
});
export type ListItemsQuery = z.infer<typeof ListItemsQuerySchema>;

export const PageInfoSchema = z.object({
  nextCursor: z.string().nullable(),
  total: z.number().int().nonnegative(),
});

export const ItemsPageSchema = z.object({
  items: z.array(ItemSummarySchema),
  pageInfo: PageInfoSchema,
});
export type ItemsPage = z.infer<typeof ItemsPageSchema>;

/** GET /api/items/:id */
export const ItemResponseSchema = z.object({ item: StashItemSchema });

/** GET /api/items/:id/doc -> { markdown } (doc.md, as data) */
export const ItemDocResponseSchema = z.object({ markdown: z.string().nullable(), truncated: z.boolean() });

/** GET /api/boards */
export const BoardsResponseSchema = z.object({ boards: z.array(BoardSchema) });

/** POST /api/boards */
/** Board titles are trimmed; a title of only spaces is rejected. */
const BoardTitleSchema = z.string().trim().min(1).max(200);

export const CreateBoardInputSchema = z.object({
  title: BoardTitleSchema,
  description: z.string().max(2000).nullable().optional(),
  parentId: z.string().min(1).max(200).nullable().optional(),
  isPrivate: z.boolean().optional(),
});

/** POST /api/saves  — one request carries everything (PRIOR-SAVEE rule 3). */
export const CreateSaveInputSchema = z.object({
  boardId: z.string().min(1).max(200),
  itemIds: z.array(z.string().min(1).max(200)).min(1).max(500),
  part: z.string().max(100).nullable().optional(),
});
/** PATCH /api/boards/:id */
/** At least one field. `cover` is an item id that must exist (checked by the route). */
export const UpdateBoardInputSchema = z
  .object({
    title: BoardTitleSchema.optional(),
    description: z.string().max(2000).nullable().optional(),
    isPrivate: z.boolean().optional(),
    cover: z.string().min(1).max(200).nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "give at least one field" });

/** DELETE /api/saves  { saveIds } */
export const RemoveSavesInputSchema = z.object({ saveIds: z.array(z.string().min(1).max(200)).min(1).max(500) });

/**
 * POST /api/saves/batch: one board action per request on up to BATCH_SAVES_MAX unique save ids of one user board.
 * Nothing changes unless every check passes (one transaction). Errors use the app shape `{error}`.
 * - move | copy -> BatchSavesResponseSchema. `changed`: source saves removed (move) or destination saves added (copy).
 *   `existing`: selected saves whose item+part the destination already holds (its row, note and order are kept).
 * - remove -> BatchSavesResponseSchema with `existing: 0`.
 * - previewDelete -> DeletePreviewResponseSchema, no writes. Only user items selected by a whole-item save (part null)
 *   are eligible; library items and part-only selections are skipped. `boards` lists every board that loses saves
 *   (parts included). `confirmation` is a digest of that impact.
 * - delete -> DeleteSavedItemsResponseSchema. The impact is recomputed in the transaction; 409 when it no longer
 *   matches `confirmation`.
 */
export const BATCH_SAVES_MAX = 500;
const BatchSaveIdsSchema = z.array(z.string().min(1).max(200)).min(1).max(BATCH_SAVES_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: "save ids must be unique" });
const BatchBoardIdSchema = z.string().min(1).max(200);
export const BatchSavesInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["move", "copy"]), boardId: BatchBoardIdSchema, saveIds: BatchSaveIdsSchema, destinationId: BatchBoardIdSchema }).strict(),
  z.object({ action: z.literal("remove"), boardId: BatchBoardIdSchema, saveIds: BatchSaveIdsSchema }).strict(),
  z.object({ action: z.literal("previewDelete"), boardId: BatchBoardIdSchema, saveIds: BatchSaveIdsSchema }).strict(),
  z.object({ action: z.literal("delete"), boardId: BatchBoardIdSchema, saveIds: BatchSaveIdsSchema, confirmation: z.string().min(1).max(200) }).strict(),
]);
export type BatchSavesInput = z.infer<typeof BatchSavesInputSchema>;
export const BatchSavesResponseSchema = z.object({ changed: z.number().int().nonnegative(), existing: z.number().int().nonnegative() });
export type BatchSavesResponse = z.infer<typeof BatchSavesResponseSchema>;
export const DeletePreviewResponseSchema = z.object({
  eligible: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  boards: z.array(z.object({ id: z.string().min(1), title: z.string(), count: z.number().int().positive() })),
  confirmation: z.string().min(1),
});
export type DeletePreviewResponse = z.infer<typeof DeletePreviewResponseSchema>;
export const DeleteSavedItemsResponseSchema = z.object({ deleted: z.number().int().nonnegative(), removedSaves: z.number().int().nonnegative() });
export type DeleteSavedItemsResponse = z.infer<typeof DeleteSavedItemsResponseSchema>;

/** PATCH /api/saves/:id  custom sort: neighbours by save id (null = board edge). */
export const MoveSaveInputSchema = z.object({ before: z.string().max(200).nullable(), after: z.string().max(200).nullable() });

export const SavesResponseSchema = z.object({ saves: z.array(SaveSchema) });

/**
 * GET /api/saves?itemIds=a&itemIds=b -> { saved } (Store.savedBoardsOf): the user boards that hold each item as a whole-item
 * save, so result cards show Saved after a reload. Items with no save are left out.
 */
export const SAVED_ITEMS_MAX = 100;
export const SavedItemsQuerySchema = z.array(z.string().min(1).max(200)).min(1).max(SAVED_ITEMS_MAX);
export const SavedItemsResponseSchema = z.object({ saved: z.array(z.object({ itemId: z.string(), boardIds: z.array(z.string()) })) });
export type SavedItemsResponse = z.infer<typeof SavedItemsResponseSchema>;

/** GET /api/saves/:id -> { save } (Store.getSave). */
export const SaveResponseSchema = z.object({ save: SaveSchema });

/** POST /api/items, PATCH|DELETE /api/items/:id, POST /api/uploads: shapes in user-items.ts. */
export const ApiErrorSchema = z.object({ error: z.string(), detail: z.unknown().optional() });
