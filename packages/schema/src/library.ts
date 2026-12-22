import { z } from "zod";
import { nnInt } from "./maker/shared";

const reqStr = z.string().min(1);
const optStr = z.string().nullable();

export const BoardSchema = z.object({
  id: reqStr, slug: reqStr, title: z.string(), description: optStr, cover: optStr,
  origin: z.enum(["library", "user"]), parentId: optStr, isPrivate: z.boolean(),
  itemCount: nnInt, createdAt: optStr, updatedAt: optStr,
  /** "smart": contents come from a stored rule (api.ts SmartRuleSchema), evaluated on read. Absent means an ordinary board. */
  kind: z.enum(["board", "smart"]).optional(),
});
export type Board = z.infer<typeof BoardSchema>;

export const SaveSchema = z.object({
  id: reqStr, boardId: reqStr, itemId: reqStr, part: optStr, order: reqStr, note: optStr, savedAt: z.string(),
});
export type Save = z.infer<typeof SaveSchema>;

export const MembershipSchema = z.object({ kitId: reqStr, itemId: reqStr, part: optStr, role: reqStr, order: reqStr });
export type Membership = z.infer<typeof MembershipSchema>;

export const SORT_METHODS = ["custom", "newest", "oldest"] as const;
export type SortMethod = (typeof SORT_METHODS)[number];
