import { api } from "@/library/api-client";
import { draftState, markDrafts } from "./drafts";

/** A picture put on a canvas is in use, so it is saved to the library too. `made` is a generation whose state may not be known yet. A failure leaves its Save button. */
export async function keepPlaced(itemId: string, made = false): Promise<void> {
  const state = draftState(itemId);
  if (state === "kept" || state === "gone" || (!state && !made)) return;
  try { await api.keepItem(itemId); markDrafts([itemId], "kept"); } catch { markDrafts([itemId], "draft"); }
}
