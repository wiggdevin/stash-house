"use client";
import { BookmarkPlus, Check, CircleMinus, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { Board } from "@stash/schema";
import { cn } from "@/lib/cn";
import { Button, focusRing, IconButton, Row, Tooltip } from "@/ui";
import { api } from "./api-client";
import { useBoardSaves, type RemoveFrom } from "./boards/board-saves";
import { useFocusTrap } from "./focus-trap";
import { useHotkey, useHotkeyScope } from "./hotkeys";
import { useInvalidateLibrary, useLatestMutation, useUserBoards } from "./queries";
import { showToast } from "./Toast";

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
  const tile = {
    "data-testid": "save-button", "aria-haspopup": "dialog",
    onClick: (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); setOpen(true); },
  } as const;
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
      ) : compact ? <IconButton {...tile} variant="primary" icon={BookmarkPlus} label={name} className={className} />
        : <Button {...tile} size="sm" aria-label={name} className={cn("max-sm:px-0 pointer-coarse:px-0", className)}>{label}</Button>}
      {open && <SaveDialog itemIds={itemIds} part={part} removeFrom={removeFrom} wholeItems={wholeItems} onClose={() => { setOpen(false); onDone?.(); }} />}
    </>
  );
}

function SaveDialog({ itemIds, part, removeFrom, wholeItems, onClose }: { itemIds: string[]; removeFrom?: RemoveFrom; wholeItems?: boolean; part: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null), router = useRouter(), invalidate = useInvalidateLibrary();
  const [savedTo, setSavedTo] = useState<string[]>([]), [error, setError] = useState<string | null>(null), [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useHotkeyScope("save-dialog", { blocking: true }); useHotkey("escape", onClose, "save-dialog"); useFocusTrap(ref, mounted);

  // Closing the dialog does not cancel a save, so a late failure needs a toast.
  const report = (message: string) => { if (ref.current) setError(message); else showToast({ message, tone: "error", durationMs: 8000 }); };
  const save = useLatestMutation(async ({ board, created }: { board: Board; created: boolean }) => {
    try { await api.save(board.id, itemIds, part); } catch (err) {
      report(`${created ? `Created "${board.title}" but could not save to it` : `Could not save to "${board.title}"`}: ${(err as Error).message}`);
      throw err;
    }
    return board;
  }, (b) => { setSavedTo((s) => [...s, b.id]); setError(null); invalidate(); router.refresh(); });
  const [creating, setCreating] = useState(false);
  const choose = (board: Board, created: boolean) => save.mutate({ board, created });
  if (!mounted) return null;
  return createPortal(
    <div className="fixed inset-0 z-[100] grid place-items-center bg-black/60 p-page" onClick={onClose} data-testid="save-dialog-backdrop">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="save-dialog-title" tabIndex={-1} data-testid="save-dialog" onClick={(e) => e.stopPropagation()} className="max-h-[90dvh] w-full max-w-sm animate-chip-in overflow-y-auto rounded-panel border border-white/10 bg-surface p-panel shadow-2xl outline-none">
        <div className="mb-2 flex items-center justify-between">
          <h2 id="save-dialog-title" className="text-base font-medium text-white">{itemIds.length > 1 ? `Save ${itemIds.length} items` : "Save to board"}</h2>
          <IconButton label="Close" icon={X} shortcut="Escape" data-testid="save-dialog-close" className="-mr-2" onClick={onClose} />
        </div>
        {wholeItems && <p className="mb-2 text-sm text-muted-foreground">Save adds whole items. Use Copy to keep the selected parts.</p>}
        {removeFrom && itemIds.length === 1 && <RemoveRows source={removeFrom} itemId={itemIds[0]!} disabled={save.isPending || creating} close={onClose} />}
        <BoardPicker onCreating={setCreating} saving={save.isPending} savedTo={savedTo} setError={report} choose={choose} />
        <div className="mt-2 min-h-5 text-xs text-muted-foreground">
          {error && <p role="alert" className="text-destructive">{error}</p>}
          <p role="status" aria-live="polite">{!error && savedTo.length ? "Saved." : ""}</p>
        </div>
      </div>
    </div>, document.body,
  );
}

function RemoveRows({ source, itemId, disabled, close }: { source: RemoveFrom; itemId: string; disabled: boolean; close: () => void }) {
  const query = useBoardSaves(source.id), entries = query.data?.filter((s) => s.itemId === itemId);
  return (
    <div className="mb-2 max-h-44 overflow-y-auto border-b border-white/10 pb-2 text-sm">
      {query.isFetching ? <p role="status">Loading saves…</p> : query.isError || !entries?.length ? <p role="alert">Could not find this save. <Button variant="quiet" size="sm" onClick={() => void query.refetch()}>Refresh saves</Button></p>
        : entries.map((save) => <Row key={save.id} disabled={disabled} onClick={() => { close(); source.remove(save); }}><CircleMinus aria-hidden className="size-4 shrink-0" /><span className="min-w-0 wrap-anywhere">Remove {save.part ? `${save.part} ` : entries.length > 1 ? "whole item " : ""}from {source.title}</span></Row>)}
    </div>
  );
}

export function BoardPicker({ initialTitle = "", saving, savedTo = [], choose, setError, onCreating }: {
  initialTitle?: string; saving: boolean; savedTo?: string[]; choose: (board: Board, created: boolean) => void;
  setError: (error: string) => void; onCreating: (busy: boolean) => void;
}) {
  const boards = useUserBoards(), invalidate = useInvalidateLibrary();
  const [title, setTitle] = useState(initialTitle);
  // Focusing the field on touch would open the keyboard over the board list.
  const [touch] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)").matches);
  const create = useLatestMutation(async (t: string) => {
    try { return await api.createBoard({ title: t }); } catch (err) { setError((err as Error).message); throw err; }
  }, (b) => { setTitle(""); choose(b, true); invalidate(); });
  const busy = create.isPending || saving;
  const ordered = useMemo(() => { const list = boards.data ?? []; return list.filter((b) => !b.parentId).flatMap((b) => [b, ...list.filter((c) => c.parentId === b.id)]); }, [boards.data]);
  const onCreate = (e: FormEvent) => { e.preventDefault(); const t = title.trim(); if (t && !busy) create.mutate(t); };

  useEffect(() => onCreating(create.isPending), [create.isPending, onCreating]);
  return (
    <>
      <ul className="-mx-4 max-h-72 overflow-y-auto p-1" aria-label="Your boards">
        {boards.isPending && <li className="py-2 text-sm text-muted-foreground">Loading boards…</li>}
        {boards.isError && !boards.data && <li role="alert" data-testid="save-boards-error" className="flex items-center gap-2 py-2 text-sm text-destructive">Could not load your boards. <Button variant="quiet" size="sm" onClick={() => void boards.refetch()}>Try again</Button></li>}
        {boards.isSuccess && ordered.length === 0 && <li className="py-2 text-sm text-muted-foreground">No boards yet.</li>}
        {ordered.map((b) => (
          <li key={b.id}>
            <Row data-testid={`save-to-${b.id}`} aria-label={`Save to ${b.title}`} disabled={busy} onClick={() => choose(b, false)} className={cn("justify-between", b.parentId && "pl-7")}>
              <span className="truncate">{b.title}</span>
              <span className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">{b.itemCount}{savedTo.includes(b.id) && <Check aria-label="Saved" className="size-4 text-white" />}</span>
            </Row>
          </li>
        ))}
      </ul>
      <form onSubmit={onCreate} className="mt-3 flex gap-2 border-t border-white/10 pt-3">
        <input data-autofocus={touch ? undefined : ""} data-testid="new-board-title" aria-label="New board name" placeholder="New board" maxLength={initialTitle ? 200 : undefined} value={title} onChange={(e) => setTitle(e.target.value)} className={cn("min-h-control min-w-0 flex-1 rounded-control border border-white/10 bg-field px-4 text-base text-white placeholder:text-muted-foreground max-sm:min-h-11 sm:text-sm pointer-coarse:min-h-11", focusRing)} />
        <Button type="submit" data-testid="new-board-submit" disabled={!title.trim() || busy}>Create</Button>
      </form>
    </>
  );
}
