import { z } from "zod";

/**
 * A board. Library boards come from library.json (59, read-only, ids like "motion").
 * User boards live in the SQLite store (ids "b_<uuidv7>"). Sub-boards nest one level, as on Savee
 * (`/[username]/boards/[boardSlug]/[subBoardSlug]`).
 */
export const BoardSchema = z.object({
  id: z.string().min(1),
  /** URL slug; stable across reloads (never a sequence number: PRIOR-SAVEE rule 8). */
  slug: z.string().min(1),
  title: z.string(),
  description: z.string().nullable(),
  /** Item id used as the board cover. */
  cover: z.string().nullable(),
  origin: z.enum(["library", "user"]),
  parentId: z.string().nullable(),
  isPrivate: z.boolean(),
  itemCount: z.number().int().nonnegative(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type Board = z.infer<typeof BoardSchema>;

/**
 * A save: one item (or one part of one) placed on one user board. Savee's model: Item is the save,
 * Asset is the shared media (PRIOR-SAVEE 1.2). Here the library item plays the Asset role and Save
 * is the per-board placement. Library boards are read-only, so saves only target user boards.
 */
export const SaveSchema = z.object({
  id: z.string().min(1),
  boardId: z.string().min(1),
  itemId: z.string().min(1),
  part: z.string().nullable(),
  /** Fractional index for custom sort (Savee default sort is `custom`). */
  order: z.string().min(1),
  note: z.string().nullable(),
  savedAt: z.string(),
});
export type Save = z.infer<typeof SaveSchema>;

/**
 * Kit / collection membership: an item (or part) belongs to a design-kit item with a role.
 * Library kits list members in their payload; user kits store rows here.
 */
export const MembershipSchema = z.object({
  kitId: z.string().min(1),
  itemId: z.string().min(1),
  part: z.string().nullable(),
  role: z.string().min(1),
  order: z.string().min(1),
});
export type Membership = z.infer<typeof MembershipSchema>;

/** Savee `ItemsSortMethod` subset used by the grid. */
export const SORT_METHODS = ["custom", "newest", "oldest"] as const;
export type SortMethod = (typeof SORT_METHODS)[number];
