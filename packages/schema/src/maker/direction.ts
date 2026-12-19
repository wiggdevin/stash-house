import { z } from "zod";
import { HexSchema } from "../primitives";
import { itemId, trimStr } from "./shared";

export const DIRECTION_REFS_MAX = 5;
export const DirectionSchema = z.strictObject({
  title: trimStr(120), palette: z.array(HexSchema).max(12), fontItemId: itemId.nullable(),
  structure: trimStr(80), referenceIds: z.array(itemId).min(1).max(DIRECTION_REFS_MAX),
});
export type Direction = z.infer<typeof DirectionSchema>;
