"use client";
import { useState } from "react";
import { api, ApiError } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { showToast } from "@/library/Toast";
import { Button } from "@/ui";
import { markDrafts } from "./drafts";

/** Saves pictures that were made but are not in the library yet. Saving one that already is changes nothing, and one that cannot be saved does not stop the rest. The md size sits in an Inbox row, where a phone only has room for "Save". */
export function DraftActions({ itemIds, size = "sm" }: { itemIds: readonly string[]; size?: "sm" | "md" | "lg" }) {
  const invalidate = useInvalidateLibrary(), [busy, setBusy] = useState(false), one = itemIds.length === 1;
  const save = async () => {
    setBusy(true);
    let saved = 0, gone = 0, failed = "";
    for (const id of itemIds) {
      try { await api.keepItem(id); markDrafts([id], "kept"); saved++; }
      catch (e) {
        if (e instanceof ApiError && e.status === 404) { markDrafts([id], "gone"); gone++; }
        else failed = e instanceof Error ? e.message : String(e);
      }
    }
    if (failed) showToast({ message: `${one ? "Could not save" : `Saved ${saved} of ${itemIds.length}. Could not save the rest`}: ${failed}`, tone: "error", durationMs: 8000 });
    else if (!saved) showToast({ message: one ? "That picture was deleted." : "Those pictures were deleted.", tone: "error" });
    else showToast({ message: one ? "Saved to the library" : `${saved} ${saved === 1 ? "picture" : "pictures"} saved to the library${gone ? `. ${gone} had been deleted` : ""}` });
    setBusy(false); invalidate();
  };
  return <Button size={size} className={size === "lg" ? "text-sm" : undefined} data-testid="draft-save" aria-label={one ? "Save to library" : undefined} busy={busy} disabled={busy} onClick={() => void save()}>{size === "md" && one ? <span>Save<span className="max-sm:hidden"> to library</span></span> : one ? "Save to library" : "Save all to library"}</Button>;
}
