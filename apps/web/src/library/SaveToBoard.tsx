"use client";
import { BookmarkPlus, Check, CircleMinus, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { Board } from "@stash/schema";
import { cn } from "@/lib/cn";
import { Button, Row, Tooltip } from "@/ui";
import { api } from "./api-client";
import { useBoardSaves, type RemoveFrom } from "./boards/board-saves";
import { useFocusTrap } from "./focus-trap";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { useInvalidateLibrary, useLatestMutation, useUserBoards } from "./queries";

export function SaveButton({ itemIds, itemTitle, part = null, compact = false, className, hotkey = false, onDone, removeFrom, wholeItems, selection }: {
  selection?: "bar" | "menu"; itemIds: string[]; itemTitle?: string; part?: string | null; compact?: boolean; className?: string; hotkey?: boolean; onDone?: () => void; removeFrom?: RemoveFrom; wholeItems?: boolean;
}) {
  const [open, setOpen] = useState(false);
  useHotkey("s", () => setOpen(true), "detail", hotkey);
  const label = wholeItems ? `Save whole item${itemIds.length > 1 ? "s" : ""}` : itemIds.length > 1 ? `Save ${itemIds.length} items` : "Save";
  const menuLabel = "Save to…";
  const menuName = wholeItems || itemIds.length > 1
    ? `${menuLabel} · ${itemIds.length} ${wholeItems ? "whole " : ""}item${itemIds.length === 1 ? "" : "s"}` : menuLabel;
  const name = itemTitle ? `${label} · ${itemTitle}` : label;
  return (
    <>
      {selection === "bar" ? (
        <Button size="lg" className="px-3 text-sm focus-visible:outline-black max-sm:mx-1 sm:px-5" data-testid="save-button" aria-label={name} aria-haspopup="dialog" onClick={() => setOpen(true)}>Save</Button>
      ) : selection === "menu" ? (
        <Row data-testid="save-button" aria-label={menuName} aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <BookmarkPlus aria-hidden className="size-4" />{menuLabel}
        </Row>
      ) : hotkey ? (
        <Tooltip instant label={name} shortcut="S" muted={open}>
          <Button size="lg" className="text-sm" data-testid="save-button" aria-haspopup="dialog" onClick={() => setOpen(true)}>{label}</Button>
        </Tooltip>
      ) : <button type="button" data-testid="save-button" aria-label={name} aria-haspopup="dialog" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(true); }} className={cn("inline-flex h-9 items-center gap-1.5 rounded-full bg-white px-4 text-sm font-medium text-black transition-colors duration-over hover:bg-gray-200", compact && "h-8 w-8 justify-center px-0", className)}>
        {compact ? <Plus aria-hidden className="size-4" /> : label}
      </button>}
      {open && <SaveDialog itemIds={itemIds} part={part} removeFrom={removeFrom} wholeItems={wholeItems} selection={selection} onClose={() => { setOpen(false); onDone?.(); }} />}
    </>
  );
}

function SaveDialog({ itemIds, part, removeFrom, wholeItems, selection, onClose }: { selection?: "bar" | "menu"; itemIds: string[]; removeFrom?: RemoveFrom; wholeItems?: boolean; part: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null), router = useRouter(), invalidate = useInvalidateLibrary();
  const [savedTo, setSavedTo] = useState<string[]>([]), [error, setError] = useState<string | null>(null), [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useHotkeyScope("save-dialog", { blocking: true }); useHotkey("escape", onClose, "save-dialog"); useFocusTrap(ref, mounted);

  const save = useLatestMutation(async (b: Board) => { await api.save(b.id, itemIds, part); return b; }, (b) => { setSavedTo((s) => [...s, b.id]); setError(null); invalidate(); router.refresh(); });
  const [creating, setCreating] = useState(false);
  const choose = (board: Board, created: boolean) => save.mutate(board, {
    onError: (err) => setError(created ? `Created "${board.title}" but could not save to it: ${err.message}` : err.message),
  });
  if (!mounted) return null;
  return createPortal(
    <div className="fixed inset-0 z-[100] grid place-items-center bg-black/60 p-page max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11 pointer-coarse:[&_button]:min-h-11" onClick={onClose} data-testid="save-dialog-backdrop">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="save-dialog-title" tabIndex={-1} data-testid="save-dialog" onClick={(e) => e.stopPropagation()} className={cn("w-full max-w-sm animate-chip-in rounded-2xl border border-border bg-popover p-4 shadow-2xl outline-none", (selection || wholeItems || removeFrom) && "max-h-[90dvh] overflow-y-auto")}>
        <div className="mb-3 flex items-center justify-between">
          <h2 id="save-dialog-title" className="text-base font-medium text-white">{itemIds.length > 1 ? `Save ${itemIds.length} items` : "Save to board"}</h2>
          <button type="button" onClick={onClose} data-testid="save-dialog-close" aria-label="Close" className="text-sm text-muted-foreground hover:text-white">Esc</button>
        </div>
        {wholeItems && <p className="mb-2 text-sm text-muted-foreground">Save adds whole items. Use Copy to keep the selected parts.</p>}
        {removeFrom && itemIds.length === 1 && <RemoveRows source={removeFrom} itemId={itemIds[0]!} disabled={save.isPending || creating} close={onClose} />}
        <BoardPicker onCreating={setCreating} saving={save.isPending} savedTo={savedTo} setError={setError} choose={choose} />
        <p role="status" aria-live="polite" className="mt-2 min-h-5 text-xs text-muted-foreground">{error ? <span className="text-destructive">{error}</span> : savedTo.length ? "Saved." : ""}</p>
      </div>
    </div>, document.body,
  );
}

function RemoveRows({ source, itemId, disabled, close }: { source: RemoveFrom; itemId: string; disabled: boolean; close: () => void }) {
  const query = useBoardSaves(source.id), entries = query.data?.filter((s) => s.itemId === itemId);
  return (
    <div className="mb-2 max-h-44 overflow-y-auto border-b border-white/[.06] pb-2 text-sm">
      {query.isFetching ? <p role="status">Loading saves…</p> : query.isError || !entries?.length ? <p role="alert">Could not find this save. <button className="min-h-11 underline" onClick={() => void query.refetch()}>Refresh saves</button></p>
        : entries.map((save) => <button type="button" key={save.id} disabled={disabled} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-white hover:bg-gray-900 disabled:opacity-40" onClick={() => { close(); source.remove(save); }}><CircleMinus aria-hidden className="size-4 shrink-0" /><span className="[overflow-wrap:anywhere]">Remove {save.part ? `${save.part} ` : entries.length > 1 ? "whole item " : ""}from {source.title}</span></button>)}
    </div>
  );
}

const pickerFocus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover";
const pickerButton = cn(pickerFocus, "transition duration-over motion-safe:active:scale-[0.97]");

export function BoardPicker({ initialTitle = "", saving, savedTo = [], choose, setError, onCreating }: {
  initialTitle?: string; saving: boolean; savedTo?: string[]; choose: (board: Board, created: boolean) => void;
  setError: (error: string) => void; onCreating: (busy: boolean) => void;
}) {
  const boards = useUserBoards(), invalidate = useInvalidateLibrary();
  const [title, setTitle] = useState(initialTitle);
  const create = useLatestMutation((t: string) => api.createBoard({ title: t }), (b) => { setTitle(""); choose(b, true); invalidate(); });
  const busy = create.isPending || saving;
  const ordered = useMemo(() => { const list = boards.data ?? []; return list.filter((b) => !b.parentId).flatMap((b) => [b, ...list.filter((c) => c.parentId === b.id)]); }, [boards.data]);
  const onCreate = (e: FormEvent) => { e.preventDefault(); const t = title.trim(); if (t && !busy) create.mutate(t, { onError: (err) => setError(err.message) }); };

  useEffect(() => onCreating(create.isPending), [create.isPending, onCreating]);
  return (
    <>
      <ul className="-mx-1 max-h-72 space-y-1 overflow-y-auto p-1" aria-label="Your boards">
        {boards.isPending && <li className="py-2 text-sm text-gray-400">Loading boards…</li>}
        {boards.isError && !boards.data && <li role="alert" data-testid="save-boards-error" className="flex items-center gap-2 py-2 text-sm text-destructive">Could not load your boards. <button type="button" onClick={() => void boards.refetch()} className={cn(pickerButton, "text-gray-400 underline hover:text-white")}>Try again</button></li>}
        {boards.isSuccess && ordered.length === 0 && <li className="py-2 text-sm text-gray-400">No boards yet. Library boards are read-only; make your own below.</li>}
        {ordered.map((b) => (
          <li key={b.id}>
            <button type="button" data-testid={`save-to-${b.id}`} aria-label={`Save to ${b.title}`} disabled={busy} onClick={() => choose(b, false)} className={cn(pickerButton, "flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-foreground hover:bg-gray-900", b.parentId && "pl-7")}>
              <span className="truncate">{b.title}</span>
              <span className="flex items-center gap-2 text-xs text-gray-400">{b.itemCount}{savedTo.includes(b.id) && <Check aria-label="Saved" className="size-4 text-white" />}</span>
            </button>
          </li>
        ))}
      </ul>
      <form onSubmit={onCreate} className="mt-3 flex gap-2 border-t border-border pt-3">
        <input data-autofocus data-testid="new-board-title" aria-label="New board name" placeholder="New board" maxLength={initialTitle ? 200 : undefined} value={title} onChange={(e) => setTitle(e.target.value)} className={cn(pickerFocus, "h-9 min-w-0 flex-1 rounded-full border border-input bg-gray-900 px-4 text-sm text-white placeholder:text-gray-400")} />
        <button type="submit" data-testid="new-board-submit" disabled={!title.trim() || busy} className={cn(pickerButton, "h-9 rounded-full bg-white px-4 text-sm font-medium text-black hover:bg-gray-200 disabled:opacity-40")}>Create</button>
      </form>
    </>
  );
}
