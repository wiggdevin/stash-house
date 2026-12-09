import { z } from "zod";

/**
 * Favourites (agent layer phase; contract: docs/CONTRACT.md "Agent layer"). One flag per user per item, library or
 * user item. The store keys rows by authenticated workspace and user.
 */

/** PUT|DELETE /api/favorites/:itemId -> 200 { itemId, favorite }. 404 for an unknown item. */
export const FavoriteResponseSchema = z.object({ itemId: z.string(), favorite: z.boolean() });
export type FavoriteResponse = z.infer<typeof FavoriteResponseSchema>;

/** GET /api/favorites -> every favourite item id, newest first. Tiles and stars read this one list. */
export const FavoritesListSchema = z.object({ itemIds: z.array(z.string()) });
export type FavoritesList = z.infer<typeof FavoritesListSchema>;
