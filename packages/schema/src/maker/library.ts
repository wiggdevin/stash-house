import { z } from "zod";
import { ItemKindSchema, ReferenceTypeSchema } from "../kinds";
import { HexSchema } from "../primitives";
import { ExportFormatSchema, MakeIdSchema } from "./makes";
import { itemId, nnInt, nodeId, str, trimStr } from "./shared";

export const PILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PillSlugSchema = z.string().regex(PILL_SLUG_PATTERN);

export const SavedFilterSchema = z.strictObject({
  q: z.string().trim().max(200).optional(), kinds: z.array(ItemKindSchema).max(13).optional(),
  sources: z.array(z.string().min(1).max(60)).max(20).optional(), colors: z.array(HexSchema).max(5).optional(),
  boardIds: z.array(itemId).max(20).optional(), favorite: z.boolean().optional(),
});
export type SavedFilter = z.infer<typeof SavedFilterSchema>;

export const PillSchema = z.object({
  id: z.string().min(1).max(60), slug: PillSlugSchema, label: z.string().min(1).max(40),
  source: z.enum(["builtin", "saved"]), filter: SavedFilterSchema, hidden: z.boolean(), position: z.string().min(1),
});
export type Pill = z.infer<typeof PillSchema>;
export const PillsResponseSchema = z.object({ pills: z.array(PillSchema) });
export const CreatePillInputSchema = z.strictObject({ label: trimStr(40), filter: SavedFilterSchema });
export type CreatePillInput = z.infer<typeof CreatePillInputSchema>;
export const UpdatePillInputSchema = z.strictObject({ label: trimStr(40), hidden: z.boolean(), before: str(60).nullable(), after: str(60).nullable() }).partial();
export type UpdatePillInput = z.infer<typeof UpdatePillInputSchema>;

export const FacetsResponseSchema = z.object({
  total: nnInt,
  kinds: z.array(z.object({ kind: ItemKindSchema, count: nnInt })),
  types: z.array(z.object({ type: ReferenceTypeSchema, count: nnInt })).default([]),
  sources: z.array(z.object({ source: z.string(), count: nnInt })),
  colors: z.array(z.object({ hex: HexSchema, count: nnInt })).max(24),
  boards: z.array(z.object({ boardId: z.string(), title: z.string(), count: nnInt })),
  made: nnInt, favorites: nnInt,
});
export type FacetsResponse = z.infer<typeof FacetsResponseSchema>;

export const RECENT_SEARCHES_MAX = 10;
export const RecentSearchSchema = z.object({ q: itemId, at: z.string() });
export const RecentSearchesResponseSchema = z.object({ searches: z.array(RecentSearchSchema).max(RECENT_SEARCHES_MAX) });
export const AddRecentSearchInputSchema = z.strictObject({ q: trimStr(200) });

export const TRAY_TABS = ["all", "favourites", "boards", "kinds", "made"] as const;
const TrayTabSchema = z.enum(TRAY_TABS);
export type TrayTab = z.infer<typeof TrayTabSchema>;
export const TRAY_WIDTH = { min: 280, max: 640, default: 360 } as const;

export const BOARD_SORTS = ["custom", "newest", "oldest", "random"] as const;
export const BoardSortSchema = z.enum(BOARD_SORTS);
export const BOARDS_LIST_SORTS = ["alphabetical", "newest", "custom"] as const;
export const BoardPrefsSchema = z.object({ boardId: z.string(), sort: BoardSortSchema, seed: nnInt });
export const MergeBoardsInputSchema = z.strictObject({ sourceIds: z.array(itemId).min(1).max(20), deleteSources: z.boolean().default(true) });
export const MergeImpactSchema = z.object({ targetId: z.string(), moved: nnInt, duplicates: nnInt, deletedBoards: z.array(z.string()), totalAfter: nnInt });
export const DuplicateBoardInputSchema = z.strictObject({ title: trimStr(200).optional() });
export const DuplicateImpactSchema = z.object({ sourceId: z.string(), title: z.string(), items: nnInt });
export type BoardPrefs = z.infer<typeof BoardPrefsSchema>;
export type MergeBoardsInput = z.infer<typeof MergeBoardsInputSchema>;
export type MergeImpact = z.infer<typeof MergeImpactSchema>;
export type DuplicateBoardInput = z.infer<typeof DuplicateBoardInputSchema>;
export type DuplicateImpact = z.infer<typeof DuplicateImpactSchema>;

export const LIBRARY_MAKER_TOOL_INPUTS = {
  get_facets: z.strictObject({ q: str(200).optional() }),
  export_frame: z.strictObject({ frameId: nodeId, format: ExportFormatSchema, scale: z.union([z.literal(1), z.literal(2)]).optional() }),
  save_make: z.strictObject({ frameId: nodeId.optional(), makeId: MakeIdSchema.optional(), title: trimStr(200).optional() }),
} as const;
