import { z } from "zod";
import { HexSchema } from "../primitives";
import { itemId } from "./shared";

/**
 * A design direction drawn from saved references (inspo.md slice 5; built in wave 2). Owner: integrator.
 * Every field is checked data; `referenceIds` are the saved library items it cites, so a direction never claims a
 * source the person did not pick.
 */
export const DIRECTION_REFS_MAX = 5;

export const DirectionSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  /** Palette in order of use (background first). */
  palette: z.array(HexSchema).max(12),
  /** A library font item with a local file, or null for a system stack. */
  fontItemId: itemId.nullable(),
  /** The page structure: an archetype or macrostructure name, e.g. "editorial-index" or "split-hero". */
  structure: z.string().trim().min(1).max(80),
  referenceIds: z.array(itemId).min(1).max(DIRECTION_REFS_MAX),
});
export type Direction = z.infer<typeof DirectionSchema>;
