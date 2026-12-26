import { api } from "@/library/api-client";
import { draftState, draftsHere, markDrafts } from "./drafts";

/** A picture was saved to the library by placing it: the open library and Inbox lists read again (GlobalAgentDock). */
export const LIBRARY_CHANGED = "stash:library-changed";
const libraryChanged = () => { window.dispatchEvent(new Event(LIBRARY_CHANGED)); };

/** A picture put on a canvas is in use, so it is saved to the library too. `made` is a generation whose state may not be known yet. A failure leaves its Save button. */
export async function keepPlaced(itemId: string, made = false): Promise<void> {
  const state = draftState(itemId);
  if (state === "kept" || state === "gone" || (!state && !made)) return;
  try { await api.keepItem(itemId); } catch { return markDrafts([itemId], "draft"); }
  markDrafts([itemId], "kept"); libraryChanged();
}

/** The assistant put pictures on a canvas, and the server saved the ones that were drafts. Few tools say which, so the drafts this page shows are read again. */
export async function placedByAssistant(): Promise<void> {
  libraryChanged();
  await Promise.all(draftsHere().map(async (id) => {
    try { if (!(await api.item(id)).provenance.generation?.draft) markDrafts([id], "kept"); } catch { /* its Save button stays */ }
  }));
}
