import { z } from "zod";
import { itemId, part, str } from "./shared";

export const PickRoleSchema = z.enum(["background", "component"]);
export type PickRole = z.infer<typeof PickRoleSchema>;
export const PickSchema = z.strictObject({ itemId, part, role: PickRoleSchema });
export type Pick = z.infer<typeof PickSchema>;
export const PICKS_MAX = 24;

export const MadeFromSchema = z.object({
  itemId, part: str(100).nullable(),
  role: z.enum(["background", "component", "font", "palette", "reference", "recipe", "media"]),
});
export type MadeFrom = z.infer<typeof MadeFromSchema>;
