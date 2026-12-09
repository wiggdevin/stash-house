import { z } from "zod";

/**
 * Leaf schemas (no imports from the rest of @stash/schema, so kinds.ts can use them without a cycle). Owner: integrator.
 */

/** Pick roles (tray v2): what a picked item is for. Sent to the agent as context. */
export const PickRoleSchema = z.enum(["background", "component"]);
export type PickRole = z.infer<typeof PickRoleSchema>;

/** Picks from tray v2: an item (or part) and what it is for. Part of AgentContext. */
export const PickSchema = z.strictObject({
  itemId: z.string().min(1).max(200),
  part: z.string().max(100).nullable().optional(),
  role: PickRoleSchema,
});
export type Pick = z.infer<typeof PickSchema>;
export const PICKS_MAX = 24;

/** What a make was made from: one entry per library item used. Saved as the item's provenance.madeFrom. */
export const MadeFromSchema = z.object({
  itemId: z.string().min(1).max(200),
  part: z.string().max(100).nullable(),
  /** background / component from a pick; font, palette, reference, recipe, media from the maker that used it. */
  role: z.enum(["background", "component", "font", "palette", "reference", "recipe", "media"]),
});
export type MadeFrom = z.infer<typeof MadeFromSchema>;
