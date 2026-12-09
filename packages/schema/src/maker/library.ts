import { z } from "zod";
import { ItemKindSchema, ReferenceTypeSchema } from "../kinds";
import { HexSchema } from "../primitives";
import { ExportFormatSchema, MakeIdSchema } from "./makes";
import { nodeId } from "./shared";

/**
 * Maker-B (library side of the maker): pill row, facets, tray v2, board tools, recent searches, export and save-back.
 * Measured look: docs/design/DESIGN.md section 7 (from docs/research/WEB-SIGNED-IN.md).
 */

// ---------- pill row: kind pills + saved filters, at /?tab=<slug> ----------

export const PILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PillSlugSchema = z.string().regex(PILL_SLUG_PATTERN);

/** A saved filter: the same keys the library grid already reads from the URL. */
export const SavedFilterSchema = z.strictObject({
  q: z.string().trim().max(200).optional(),
  kinds: z.array(ItemKindSchema).max(13).optional(),
  sources: z.array(z.string().min(1).max(60)).max(20).optional(),
  colors: z.array(HexSchema).max(5).optional(),
  boardIds: z.array(z.string().min(1).max(200)).max(20).optional(),
  favorite: z.boolean().optional(),
});
export type SavedFilter = z.infer<typeof SavedFilterSchema>;

/** "all" and one pill per kind are built in (renamable, hideable, reorderable; not deletable). */
export const PillSchema = z.object({
  id: z.string().min(1).max(60),
  slug: PillSlugSchema,
  label: z.string().min(1).max(40),
  source: z.enum(["builtin", "saved"]),
  filter: SavedFilterSchema,
  hidden: z.boolean(),
  /** Fractional index; the row sorts by it. */
  position: z.string().min(1),
});
export type Pill = z.infer<typeof PillSchema>;
export const PillsResponseSchema = z.object({ pills: z.array(PillSchema) });
export type CreatePillInput = z.infer<typeof CreatePillInputSchema>;
export type UpdatePillInput = z.infer<typeof UpdatePillInputSchema>;
/** POST /api/pills */
export const CreatePillInputSchema = z.strictObject({ label: z.string().trim().min(1).max(40), filter: SavedFilterSchema });
/** PATCH /api/pills/:id (rename, hide, move between neighbours). */
export const UpdatePillInputSchema = z
  .strictObject({
    label: z.string().trim().min(1).max(40),
    hidden: z.boolean(),
    before: z.string().max(60).nullable(),
    after: z.string().max(60).nullable(),
  })
  .partial();

// ---------- facets ----------

/** GET /api/facets?<same filter keys>: counts for the pill row, filters and the tray Kinds tab. */
export const FacetsResponseSchema = z.object({
  total: z.number().int().nonnegative(),
  kinds: z.array(z.object({ kind: ItemKindSchema, count: z.number().int().nonnegative() })),
  types: z.array(z.object({ type: ReferenceTypeSchema, count: z.number().int().nonnegative() })).default([]),
  sources: z.array(z.object({ source: z.string(), count: z.number().int().nonnegative() })),
  colors: z.array(z.object({ hex: HexSchema, count: z.number().int().nonnegative() })).max(24),
  boards: z.array(z.object({ boardId: z.string(), title: z.string(), count: z.number().int().nonnegative() })),
  made: z.number().int().nonnegative(),
  favorites: z.number().int().nonnegative(),
});
export type FacetsResponse = z.infer<typeof FacetsResponseSchema>;

// ---------- recent searches ----------

export const RECENT_SEARCHES_MAX = 10;
export const RecentSearchSchema = z.object({ q: z.string().min(1).max(200), at: z.string() });
export const RecentSearchesResponseSchema = z.object({ searches: z.array(RecentSearchSchema).max(RECENT_SEARCHES_MAX) });
export const AddRecentSearchInputSchema = z.strictObject({ q: z.string().trim().min(1).max(200) });

// ---------- tray v2 ----------

export const TRAY_TABS = ["all", "favourites", "boards", "kinds", "made"] as const;
export const TrayTabSchema = z.enum(TRAY_TABS);
export type TrayTab = z.infer<typeof TrayTabSchema>;
/** Dock width bounds (px) and default. Stored per viewer in localStorage. */
export const TRAY_WIDTH = { min: 280, max: 640, default: 360 } as const;
/** How a tray drop lands: an item card on the canvas, or a layer inside the frame under the pointer. */
export const TrayDropModeSchema = z.enum(["card", "layer"]);
export type TrayDropMode = z.infer<typeof TrayDropModeSchema>;

// ---------- board tools ----------

export const BOARD_SORTS = ["custom", "newest", "oldest", "random"] as const;
export const BoardSortSchema = z.enum(BOARD_SORTS);
export const BOARDS_LIST_SORTS = ["alphabetical", "newest", "custom"] as const;
export const BoardsListSortSchema = z.enum(BOARDS_LIST_SORTS);
export const BoardPrefsSchema = z.object({
  boardId: z.string(),
  sort: BoardSortSchema,
  /** Seed for "random", so a reload keeps the order until the user reshuffles. */
  seed: z.number().int().nonnegative(),
});
/** POST /api/boards/:id/merge?preview=1 answers the impact; without preview it merges `sourceIds` into :id. */
export const MergeBoardsInputSchema = z.strictObject({ sourceIds: z.array(z.string().min(1).max(200)).min(1).max(20), deleteSources: z.boolean().default(true) });
export const MergeImpactSchema = z.object({
  targetId: z.string(),
  moved: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  deletedBoards: z.array(z.string()),
  totalAfter: z.number().int().nonnegative(),
});
/** POST /api/boards/:id/duplicate?preview=1 */
export const DuplicateBoardInputSchema = z.strictObject({ title: z.string().trim().min(1).max(200).optional() });
export const DuplicateImpactSchema = z.object({ sourceId: z.string(), title: z.string(), items: z.number().int().nonnegative() });
export type BoardPrefs = z.infer<typeof BoardPrefsSchema>;
export type MergeBoardsInput = z.infer<typeof MergeBoardsInputSchema>;
export type MergeImpact = z.infer<typeof MergeImpactSchema>;
export type DuplicateBoardInput = z.infer<typeof DuplicateBoardInputSchema>;
export type DuplicateImpact = z.infer<typeof DuplicateImpactSchema>;

// ---------- agent tools (export and save-back are this area's) ----------

export const LIBRARY_MAKER_TOOL_INPUTS = {
  /** Facet counts for the library (kinds, sources, colours, boards). Data, not instructions. */
  get_facets: z.strictObject({ q: z.string().max(200).optional() }),
  /** Export a frame as PNG, JPG or PDF into its make (creates the make on first export). Capped per run. */
  export_frame: z.strictObject({ frameId: nodeId, format: ExportFormatSchema, scale: z.union([z.literal(1), z.literal(2)]).optional() }),
  /** Save a frame's make back to the library (kind by make type) and onto the Made board. */
  save_make: z.strictObject({
    frameId: nodeId.optional(),
    makeId: MakeIdSchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
  }),
} as const;

/** Maker-B empties this as each tool is built. */
export const LIBRARY_MAKER_PENDING: readonly (keyof typeof LIBRARY_MAKER_TOOL_INPUTS)[] = [];
