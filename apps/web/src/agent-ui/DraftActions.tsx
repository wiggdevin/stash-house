"use client";
import { useState } from "react";
import { api } from "@/library/api-client";
import { useInvalidateLibrary } from "@/library/queries";
import { showToast } from "@/library/Toast";
import { Button } from "@/ui";
import { markDrafts } from "./drafts";

/** Saves pictures that were made but are not in the library yet. Saving one that already is changes nothing. */
export function DraftActions({ itemIds, size = "sm" }: { itemIds: readonly string[]; size?: "sm" | "lg" }) {
  const invalidate = useInvalidateLibrary(), [busy, setBusy] = useState(false), one = itemIds.length === 1;
  const save = async () => {
    setBusy(true);
    let saved = 0;
    try {
      for (const id of itemIds) { await api.keepItem(id); markDrafts([id], "kept"); saved++; }
      showToast({ message: one ? "Saved to the library" : `${saved} pictures saved to the library` });
    } catch (e) { showToast({ message: `${one ? "Could not save" : `Saved ${saved} of ${itemIds.length}. Could not save the rest`}: ${e instanceof Error ? e.message : String(e)}`, tone: "error", durationMs: 8000 }); }
    finally { setBusy(false); invalidate(); }
  };
  return <Button size={size} className={size === "lg" ? "text-sm" : undefined} data-testid="draft-save" busy={busy} disabled={busy} onClick={() => void save()}>{one ? "Save to library" : "Save all to library"}</Button>;
}
