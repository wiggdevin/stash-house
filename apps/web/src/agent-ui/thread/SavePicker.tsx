"use client";
/**
 * The board picker under result cards (slice 2G; DESIGN.md "Board picker": 240 wide, r16, #151515, search 36px, rows
 * 38px on a 40px pitch, New board footer r10). It sits in the thread, not in a portal, so the dock's focus trap and
 * outside-click rule keep working; Esc closes only the picker (it fades out under the host's AnimatePresence) and focus
 * goes back to what opened it. Saves go to user
 * boards only. A board that already holds every item shows a check and sends nothing.
 */
import { Check, Plus } from "lucide-react";
import { motion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { Board } from "@stash/schema";
import { api } from "@/library/api-client";
import { useInvalidateLibrary, useUserBoards } from "@/library/queries";
import { cn } from "@/lib/cn";
import { markSaved, refreshSaved, savedTo, useSaved } from "./saved";

const OUT = [0.23, 1, 0.32, 1] as const;

export function SavePicker({
  itemIds,
  newOnly = false,
  label,
  reduced,
  onClose,
}: {
  itemIds: readonly string[];
  newOnly?: boolean;
  /** What is being saved, for the dialog name: an item title or "3 items". */
  label: string;
  reduced: boolean;
  onClose: () => void;
}) {
  const boards = useUserBoards();
  const saved = useSaved();
  const invalidate = useInvalidateLibrary();
  const [query, setQuery] = useState("");
  const [created, setCreated] = useState<Board | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // The picker opens under the cards, often below the fold of the thread: bring all of it into view, then focus the
  // search without a second jump.
  useEffect(() => {
    rootRef.current?.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
    searchRef.current?.focus({ preventScroll: true });
  }, [reduced]);


  // The boards that hold these items may have changed since the cards mounted (a save removed elsewhere): ask again.
  const idsKey = itemIds.join("\n");
  useEffect(() => {
    void refreshSaved(idsKey.split("\n"));
  }, [idsKey]);

  const list = useMemo(() => {
    const all = boards.data ?? [];
    const q = query.trim().toLowerCase();
    return q ? all.filter((b) => b.title.toLowerCase().includes(q)) : all;
  }, [boards.data, query]);

  // A save adds the status line under the rows, and a new board adds a row when the list comes back: keep the grown
  // picker in view so the line is not cut at the thread bottom.
  const rows = list.length;
  useEffect(() => {
    if (status || error) rootRef.current?.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
  }, [status, error, rows, reduced]);

  const save = async (board: Board) => {
    if (board.origin !== "user" || busy || savedTo(saved, board.id, itemIds)) return;
    setBusy(board.id);
    setError(null);
    try {
      await api.save(board.id, [...itemIds], null);
      markSaved(board.id, itemIds);
      setStatus(`Saved to ${board.title}.`);
      invalidate();
    } catch (e) {
      setError(`Could not save to ${board.title}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const title = query.trim();
    if (!title || busy) return;
    if (exact) {
      // Enter on an existing board's exact name saves there; it never makes a second board with that name.
      const match = list.find((b) => b.title.toLowerCase() === title.toLowerCase());
      if (!newOnly && match) void save(match);
      return;
    }
    setBusy("new");
    setError(null);
    try {
      const board = await api.createBoard({ title });
      if (newOnly) setCreated(board);
      setQuery("");
      setBusy(null);
      await save(board);
    } catch (err) {
      setError(`Could not create ${title}: ${err instanceof Error ? err.message : String(err)}`);
      setBusy(null);
    }
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };

  const exact = list.some((b) => b.title.toLowerCase() === query.trim().toLowerCase());
  return (
    <motion.div
      ref={rootRef}
      role="dialog"
      aria-label={`Save ${label} to a board`}
      data-testid="agent-save-picker"
      onKeyDown={onKey}
      initial={{ opacity: 0, y: reduced ? 0 : -4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: reduced ? 0 : -4, transition: reduced ? { duration: 0.12, ease: "linear" } : { duration: 0.15, ease: OUT } }}
      transition={reduced ? { duration: 0.12, ease: "linear" } : { duration: 0.18, ease: OUT }}
      className="w-60 max-w-full scroll-mb-3 overflow-hidden rounded-2xl bg-[#151515] p-1.5 shadow-2xl ring-1 ring-white/5 max-sm:w-full"
    >
      {created ? (
        !status && <button type="button" disabled={!!busy} className="min-h-11 rounded-full px-3 text-sm text-white focus-visible:outline-2" onClick={() => void save(created)}>
          {busy ? "Saving…" : "Retry saving"}
        </button>
      ) : <form onSubmit={create}>
        <input
          ref={searchRef}
          data-testid="agent-save-search"
          aria-label={newOnly ? "New board name" : "Find or name a board"}
          placeholder={newOnly ? "New board name" : "Find or create a board"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="h-9 w-full rounded-[10px] bg-transparent px-2 text-sm text-[#e5e5e5] placeholder:text-gray-500 focus:outline-none focus-visible:bg-white/5 max-sm:h-11"
        />
        {!newOnly && <ul aria-label="Your boards" className="max-h-[288px] overflow-y-auto">
          {boards.isPending ? <li className="px-2.5 py-2 text-sm text-gray-400">Loading boards…</li> : null}
          {!boards.isPending && !list.length && !query.trim() ? <li className="px-2.5 py-2 text-sm text-gray-400">No boards yet. Type a name to make one.</li> : null}
          {list.map((b) => {
            const done = savedTo(saved, b.id, itemIds);
            return (
              <li key={b.id} className="py-px">
                <button
                  type="button"
                  data-testid="agent-save-board"
                  data-board-title={b.title}
                  aria-label={done ? `Saved to ${b.title}` : `Save to ${b.title}`}
                  aria-disabled={done || !!busy}
                  onClick={() => void save(b)}
                  className={cn(
                    "flex h-[38px] w-full items-center justify-between gap-2 rounded-[10px] px-2.5 text-left text-sm text-[#fdfdfd] transition-colors duration-100 hover:bg-white/5 focus-visible:bg-white/10 focus-visible:outline-none max-sm:h-11",
                    b.parentId && "pl-6",
                  )}
                >
                  <span className="truncate">{b.title}</span>
                  {done ? <Check aria-hidden className="size-4 shrink-0" /> : busy === b.id ? <span className="text-xs text-gray-400">Saving…</span> : null}
                </button>
              </li>
            );
          })}
        </ul>}
        {newOnly && exact && <p className="px-2 text-xs text-gray-400">You already have a board with this name.</p>}
        {query.trim() && !exact ? (
          <button
            type="submit"
            data-testid="agent-save-new"
            disabled={!!busy}
            className="mt-1 flex h-[38px] w-full items-center gap-2 rounded-[10px] bg-white/5 px-2.5 text-sm text-[#fdfdfd] transition-colors duration-150 hover:bg-white/10 disabled:opacity-50 max-sm:h-11"
          >
            <Plus aria-hidden className="size-4" />
            <span className="truncate">New board “{query.trim()}”</span>
          </button>
        ) : null}
      </form>}
      <p role="status" aria-live="polite" className="min-h-0 px-2.5 text-xs text-gray-400 empty:hidden">
        {error ? <span className="text-destructive">{error}</span> : status}
      </p>
    </motion.div>
  );
}
