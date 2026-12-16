"use client";
/**
 * Save-to-board flow (owner: A). Saves go to user boards only: library boards never show here.
 * One request carries all item ids (PRIOR-SAVEE rule 3). The dialog owns a blocking hotkey scope, so Esc
 * closes only the dialog, never the item modal under it.
 */
import { Check, CircleMinus, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { Board } from "@stash/schema";
import { cn } from "@/lib/cn";
import { useBoardSaves, type RemoveFrom } from "./boards/board-saves";
import { api } from "./api-client";
import { useFocusTrap } from "./focus-trap";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { useInvalidateLibrary, useLatestMutation, useUserBoards } from "./queries";

export function SaveButton({
  itemIds,
  itemTitle,
  part = null,
  compact = false,
  className,
  hotkey = false,
  onDone,
  removeFrom,
  wholeItems,
}: {
  itemIds: string[];
  /** Names the card in the accessible name when many Save buttons share a page. */
  itemTitle?: string;
  part?: string | null;
  compact?: boolean;
  className?: string;
  /** Bind S in the current top scope (detail view). */
  hotkey?: boolean;
  onDone?: () => void;
  removeFrom?: RemoveFrom;
  wholeItems?: boolean;
}) {
  const [open, setOpen] = useState(false);
  useHotkey("s", () => setOpen(true), "detail", hotkey);
  const label = wholeItems ? `Save whole item${itemIds.length > 1 ? "s" : ""}` : itemIds.length > 1 ? `Save ${itemIds.length} items` : "Save";
  const name = itemTitle ? `${label} · ${itemTitle}` : label;
  return (
    <>
      <button
        type="button"
        data-testid="save-button"
        aria-label={hotkey ? `${name} (S)` : name}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        className={cn(
          "inline-flex h-9 items-center gap-1.5 rounded-full bg-white px-4 text-sm font-medium text-black transition-colors duration-over hover:bg-gray-200",
          compact && "h-8 w-8 justify-center px-0",
          className,
        )}
      >
        {compact ? <Plus aria-hidden className="size-4" /> : label}
      </button>
      {open ? (
        <SaveDialog
          itemIds={itemIds}
          part={part}
          removeFrom={removeFrom}
          wholeItems={wholeItems}
          onClose={() => {
            setOpen(false);
            onDone?.();
          }}
        />
      ) : null}
    </>
  );
}

function SaveDialog({ itemIds, part, removeFrom, wholeItems, onClose }: { itemIds: string[]; removeFrom?: RemoveFrom; wholeItems?: boolean; part: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const router = useRouter();
  const boards = useUserBoards();
  const invalidate = useInvalidateLibrary();
  const [title, setTitle] = useState("");
  const [savedTo, setSavedTo] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useHotkeyScope("save-dialog", { blocking: true });
  useHotkey("escape", onClose, "save-dialog");
  useFocusTrap(ref, mounted);

  const save = useLatestMutation(
    async (board: Board) => {
      await api.save(board.id, itemIds, part);
      return board;
    },
    (board) => {
      setSavedTo((s) => [...s, board.id]);
      setError(null);
      invalidate();
      router.refresh();
    },
  );
  const create = useLatestMutation(
    (t: string) => api.createBoard({ title: t }),
    (board) => {
      setTitle("");
      // The board exists now; a failed save must still say so (the board stays, empty).
      save.mutate(board, { onError: (err) => setError(`Created "${board.title}" but could not save to it: ${err.message}`) });
      invalidate();
    },
  );

  const busy = create.isPending || save.isPending;

  const ordered = useMemo(() => {
    const list = boards.data ?? [];
    const top = list.filter((b) => !b.parentId);
    return top.flatMap((b) => [b, ...list.filter((c) => c.parentId === b.id)]);
  }, [boards.data]);

  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    const t = title.trim();
    if (!t || busy) return;
    create.mutate(t, { onError: (err) => setError(err.message) });
  };

  if (!mounted) return null;
  return createPortal(
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-page" onClick={onClose} data-testid="save-dialog-backdrop">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="save-dialog-title"
        tabIndex={-1}
        data-testid="save-dialog"
        onClick={(e) => e.stopPropagation()}
        className={cn(
          "w-full max-w-sm animate-chip-in rounded-2xl border border-border bg-popover p-4 shadow-2xl outline-none",
          (wholeItems || removeFrom) && "max-h-[90dvh] overflow-y-auto",
        )}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 id="save-dialog-title" className="text-base font-medium text-white">
            {itemIds.length > 1 ? `Save ${itemIds.length} items` : "Save to board"}
          </h2>
          <button type="button" onClick={onClose} data-testid="save-dialog-close" aria-label="Close" className="text-sm text-muted-foreground hover:text-white">
            Esc
          </button>
        </div>
        {wholeItems ? <p className="mb-2 text-sm text-muted-foreground">Save adds whole items. Use Copy to keep the selected parts.</p> : null}
        {removeFrom && itemIds.length === 1 ? (
          <RemoveRows source={removeFrom} itemId={itemIds[0]!} disabled={busy} close={onClose} />
        ) : null}
        <ul className="max-h-72 space-y-1 overflow-y-auto" aria-label="Your boards">
          {boards.isPending ? <li className="py-2 text-sm text-muted-foreground">Loading boards…</li> : null}
          {boards.isError && !boards.data ? (
            <li role="alert" data-testid="save-boards-error" className="flex items-center gap-2 py-2 text-sm text-destructive">
              Could not load your boards.
              <button type="button" onClick={() => void boards.refetch()} className="text-muted-foreground underline hover:text-white">
                Try again
              </button>
            </li>
          ) : null}
          {boards.isSuccess && ordered.length === 0 ? (
            <li className="py-2 text-sm text-muted-foreground">No boards yet. Library boards are read-only; make your own below.</li>
          ) : null}
          {ordered.map((b) => {
            const done = savedTo.includes(b.id);
            return (
              <li key={b.id}>
                <button
                  type="button"
                  data-testid={`save-to-${b.id}`}
                  aria-label={`Save to ${b.title}`}
                  disabled={busy}
                  onClick={() => save.mutate(b, { onError: (err) => setError(err.message) })}
                  className={cn(
                    "flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-foreground transition-colors duration-over hover:bg-gray-900",
                    b.parentId && "pl-7",
                  )}
                >
                  <span className="truncate">{b.title}</span>
                  <span className="flex items-center gap-2 text-xs text-muted-foreground">
                    {b.itemCount}
                    {done ? <Check aria-label="Saved" className="size-4 text-white" /> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <form onSubmit={onCreate} className="mt-3 flex gap-2 border-t border-border pt-3">
          <input
            data-autofocus
            data-testid="new-board-title"
            aria-label="New board name"
            placeholder="New board"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="h-9 min-w-0 flex-1 rounded-full border border-input bg-gray-900 px-4 text-sm text-white placeholder:text-muted-foreground focus:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          <button
            type="submit"
            data-testid="new-board-submit"
            disabled={!title.trim() || busy}
            className="h-9 rounded-full bg-white px-4 text-sm font-medium text-black disabled:opacity-40"
          >
            Create
          </button>
        </form>
        <p role="status" aria-live="polite" className="mt-2 min-h-5 text-xs text-muted-foreground">
          {error ? <span className="text-destructive">{error}</span> : savedTo.length ? "Saved." : ""}
        </p>
      </div>
    </div>,
    document.body,
  );
}

function RemoveRows({ source, itemId, disabled, close }: {
  source: RemoveFrom; itemId: string; disabled: boolean; close: () => void;
}) {
  const query = useBoardSaves(source.id);
  const entries = query.data?.filter((s) => s.itemId === itemId);
  return (
    <div className="mb-2 max-h-44 overflow-y-auto border-b border-white/[.06] pb-2 text-sm">
      {query.isFetching ? <p role="status">Loading saves…</p> : query.isError || !entries?.length ? (
        <p role="alert">Could not find this save. <button className="min-h-11 underline" onClick={() => void query.refetch()}>Refresh saves</button></p>
      ) : entries.map((save) => (
        <button
          type="button" key={save.id} disabled={disabled}
          className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-white hover:bg-gray-900 disabled:opacity-40"
          onClick={() => { close(); source.remove(save); }}
        >
          <CircleMinus aria-hidden className="size-4 shrink-0" />
          <span className="[overflow-wrap:anywhere]">Remove {save.part ? `${save.part} ` : entries.length > 1 ? "whole item " : ""}from {source.title}</span>
        </button>
      ))}
    </div>
  );
}
