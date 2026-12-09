/** Client-safe view types (owner: A). */
import type { Board } from "@stash/schema";

/** A board plus its resolved cover image URL (built server-side with mediaUrl()). */
export type BoardCard = Board & { coverUrl: string | null };
