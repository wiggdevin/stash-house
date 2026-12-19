import { z } from "zod";

export const FavoriteResponseSchema = z.object({ itemId: z.string(), favorite: z.boolean() });
export type FavoriteResponse = z.infer<typeof FavoriteResponseSchema>;
export const FavoritesListSchema = z.object({ itemIds: z.array(z.string()) });
export type FavoritesList = z.infer<typeof FavoritesListSchema>;
