"use client";
import { useState } from "react";
import { api } from "@/library/api-client";
import { ConfirmDialog } from "@/library/boards/ConfirmDialog";
import { useInvalidateLibrary } from "@/library/queries";
import { showToast } from "@/library/Toast";
import { Button } from "@/ui";
import { markDrafts } from "./drafts";

const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Save or discard pictures that were made but are not in the library yet. Several are saved together, never discarded together. */
export function DraftActions({ itemIds, onDiscarded }: { itemIds: readonly string[]; onDiscarded?: () => void }) {
  const invalidate = useInvalidateLibrary(), [busy, setBusy] = useState(false), [asking, setAsking] = useState(false), [error, setError] = useState<string | null>(null);
  const one = itemIds.length === 1;
  const save = async () => {
    setBusy(true);
    try {
      for (const id of itemIds) { await api.keepItem(id); markDrafts([id], "kept"); }
      showToast({ message: one ? "Saved to the library" : `${itemIds.length} pictures saved to the library` });
    } catch (e) { showToast({ message: `Could not save: ${words(e)}`, tone: "error", durationMs: 8000 }); }
    finally { setBusy(false); invalidate(); }
  };
  const discard = async () => {
    setBusy(true); setError(null);
    try { await api.deleteItem(itemIds[0]!); setAsking(false); markDrafts(itemIds, "gone"); invalidate(); onDiscarded?.(); }
    catch (e) { setError(`Could not discard: ${words(e)}`); } finally { setBusy(false); }
  };
  return <>
    <Button size="sm" data-testid="draft-save" busy={busy && !asking} disabled={busy} onClick={() => void save()}>{one ? "Save to library" : "Save all to library"}</Button>
    {one && <Button size="sm" variant="quiet" data-testid="draft-discard" aria-haspopup="dialog" disabled={busy} onClick={() => { setError(null); setAsking(true); }}>Discard</Button>}
    {asking && <ConfirmDialog title="Discard this picture?" confirm="Discard" danger busy={busy} error={error} testId="draft-discard-confirm" onConfirm={() => void discard()} onCancel={() => setAsking(false)}>
      It will be deleted for good. The credits it used are already spent.
    </ConfirmDialog>}
  </>;
}
