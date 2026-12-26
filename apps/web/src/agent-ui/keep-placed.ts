import { api } from "@/library/api-client";
import { isDraft, markDrafts } from "./drafts";

/** A picture put on a canvas is in use, so it is saved to the library too. A failure leaves its Save button. */
export async function keepPlaced(itemId: string): Promise<void> {
  if (!isDraft(itemId)) return;
  try { await api.keepItem(itemId); markDrafts([itemId], "kept"); } catch { /* still offered on the picture */ }
}
