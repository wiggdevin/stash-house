"use client";
import { appPath } from "@stash/schema";
/**
 * Board tools on /b/[id] (Maker-B): the sort popup (custom / newest / oldest / random, with reshuffle) for any board,
 * and for user boards Duplicate and "Merge boards into this one" with an impact preview before anything changes.
 * Popup after DESIGN.md: 198px wide, p6, r16, blur 24. Board picker: 240x364, r16.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownUp, Check, Copy, Merge, MoreHorizontal, Shuffle } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useState } from "react";
import { BOARD_SORTS, type Board, type DuplicateImpact, type MergeImpact } from "@stash/schema";
import { cn } from "@/lib/cn";
import { api, keys } from "../api-client";
import { makerApi, makerKeys } from "../maker-api";
import { menuRow } from "../pills/pill-style";
import { Popover } from "../Popover";
import { useInvalidateLibrary } from "../queries";
import { ConfirmDialog } from "./ConfirmDialog";

type Sort = (typeof BOARD_SORTS)[number];
const SORT_LABEL: Record<Sort, string> = { custom: "Custom", newest: "Newest", oldest: "Oldest", random: "Random" };
const panel = "w-[198px] rounded-2xl border-0 bg-[#151515]/90 p-1.5 backdrop-blur-[24px]";
const trigger = "inline-flex h-10 items-center gap-2 rounded-full bg-gray-900 px-4 text-sm text-white transition-colors duration-over hover:bg-gray-800";
const n = (x: number) => x.toLocaleString("en-US");

export function BoardTools({ board }: { board: Pick<Board, "id" | "title" | "origin" | "itemCount"> }) {
  const router = useRouter();
  const qc = useQueryClient();
  const invalidate = useInvalidateLibrary();
  const [open, setOpen] = useState<"sort" | "more" | "pick" | null>(null);
  const close = useCallback(() => setOpen(null), []);
  const prefs = useQuery({ queryKey: makerKeys.prefs(board.id), queryFn: ({ signal }) => makerApi.boardPrefs(board.id, signal), retry: false });
  const setSort = useMutation({
    mutationFn: ({ sort, seed }: { sort: Sort; seed?: number }) => makerApi.setBoardPrefs(board.id, sort, seed),
    onSuccess: (p) => {
      qc.setQueryData(makerKeys.prefs(board.id), p);
      invalidate();
      router.refresh();
    },
  });
  const current = prefs.data?.sort ?? "custom";
  const mine = board.origin === "user";

  // Duplicate and merge: preview first, then confirm.
  const [dup, setDup] = useState<DuplicateImpact | null>(null);
  const [merge, setMerge] = useState<{ sources: Board[]; impact: MergeImpact } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const dupPreview = useMutation({ mutationFn: () => makerApi.duplicateBoard(board.id, true), onSuccess: (r) => (setErr(null), setDup(r.impact)) });
  const dupRun = useMutation({
    mutationFn: () => makerApi.duplicateBoard(board.id, false),
    onSuccess: (r) => {
      setDup(null);
      invalidate();
      if (r.board) router.push(appPath(`/b/${encodeURIComponent(r.board.id)}`));
    },
    onError: (e: Error) => setErr(e.message),
  });
  const mergePreview = useMutation({
    mutationFn: (sources: Board[]) => makerApi.mergeBoards(board.id, sources.map((s) => s.id), true).then((r) => ({ sources, impact: r.impact })),
    onSuccess: (m) => (setErr(null), setMerge(m)),
  });
  const mergeRun = useMutation({
    mutationFn: (m: { sources: Board[] }) => makerApi.mergeBoards(board.id, m.sources.map((s) => s.id), false),
    onSuccess: () => {
      setMerge(null);
      invalidate();
      router.refresh();
    },
    onError: (e: Error) => setErr(e.message),
  });
  const previewError = dupPreview.error ?? mergePreview.error;

  return (
    <>
      <div className="relative">
        <button type="button" data-testid="board-sort" aria-label={`Sort: ${SORT_LABEL[current]}`} aria-haspopup="dialog" aria-expanded={open === "sort"} onClick={() => setOpen(open === "sort" ? null : "sort")} className={trigger}>
          <ArrowDownUp aria-hidden className="size-4" />
          <span className="hidden sm:inline">{SORT_LABEL[current]}</span>
        </button>
        <Popover open={open === "sort"} onClose={close} label="Sort board" testId="board-sort-menu" className={panel}>
          <div role="radiogroup" aria-label="Sort">
            {BOARD_SORTS.map((s) => (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={current === s}
                data-testid={`board-sort-${s}`}
                className={menuRow}
                onClick={() => (setSort.mutate({ sort: s }), close())}
              >
                <span className="flex-1">{SORT_LABEL[s]}</span>
                {current === s ? <Check aria-hidden className="size-4" /> : null}
              </button>
            ))}
          </div>
          {current === "random" ? (
            <>
              <div className="my-1 h-px bg-white/[.07]" />
              <button type="button" data-testid="board-sort-reshuffle" className={menuRow} onClick={() => setSort.mutate({ sort: "random" })}>
                <Shuffle aria-hidden className="size-4" /> Reshuffle
              </button>
            </>
          ) : null}
        </Popover>
      </div>
      {mine ? (
        <div className="relative">
          <button type="button" data-testid="board-more" aria-label="More board actions" aria-haspopup="dialog" aria-expanded={open === "more" || open === "pick"} onClick={() => setOpen(open ? null : "more")} className={cn(trigger, "w-10 justify-center px-0")}>
            <MoreHorizontal aria-hidden className="size-4" />
          </button>
          <Popover open={open === "more"} onClose={close} label="Board actions" testId="board-more-menu" className="w-[240px] border-0 bg-[#151515] p-1.5">
            <button type="button" data-testid="board-duplicate" className={menuRow} onClick={() => (close(), dupPreview.mutate())}>
              <Copy aria-hidden className="size-4" /> Duplicate
            </button>
            <button type="button" data-testid="board-merge" className={menuRow} onClick={() => setOpen("pick")}>
              <Merge aria-hidden className="size-4" /> Merge boards into this one
            </button>
          </Popover>
          <Popover open={open === "pick"} onClose={close} label="Merge boards into this one" testId="board-merge-picker" className="w-[240px] border-0 bg-[#151515] p-1.5">
            {open === "pick" ? <BoardPicker targetId={board.id} onPick={(sources) => (close(), mergePreview.mutate(sources))} /> : null}
          </Popover>
        </div>
      ) : null}
      {previewError ? (
        <p role="alert" className="text-[13px] text-red-300">
          {previewError.message}
        </p>
      ) : null}
      {dup ? (
        <ConfirmDialog
          testId="board-duplicate-dialog"
          title={`Duplicate "${board.title}"?`}
          confirm="Duplicate"
          busy={dupRun.isPending}
          error={err}
          onConfirm={() => dupRun.mutate()}
          onCancel={() => (setDup(null), setErr(null))}
        >
          A new board, <span className="text-white">{dup.title}</span>, gets {n(dup.items)} {dup.items === 1 ? "save" : "saves"} in the same order. This board stays as it is.
        </ConfirmDialog>
      ) : null}
      {merge ? (
        <ConfirmDialog
          testId="board-merge-dialog"
          title={`Merge ${merge.sources.length === 1 ? `"${merge.sources[0]!.title}"` : `${merge.sources.length} boards`} into "${board.title}"?`}
          confirm="Merge"
          busy={mergeRun.isPending}
          error={err}
          onConfirm={() => mergeRun.mutate(merge)}
          onCancel={() => (setMerge(null), setErr(null))}
        >
          <p data-testid="board-merge-impact">
            {n(merge.impact.moved)} {merge.impact.moved === 1 ? "save moves" : "saves move"} here
            {merge.impact.duplicates ? `, ${n(merge.impact.duplicates)} already here ${merge.impact.duplicates === 1 ? "is" : "are"} skipped` : ""}. This board then has {n(merge.impact.totalAfter)}.
          </p>
          {merge.impact.deletedBoards.length ? (
            <p className="mt-2 text-[#a3a3a3]">
              {merge.impact.deletedBoards.length === 1 ? "The merged board is deleted." : `The ${merge.impact.deletedBoards.length} merged boards are deleted.`} The library itself is not changed.
            </p>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </>
  );
}

/** Pick one or more of your other boards (240x364 panel; rows 34px). Library boards cannot merge. */
export function BoardPicker({ targetId, onPick }: { targetId: string; onPick: (boards: Board[]) => void }) {
  const boards = useQuery({ queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal), retry: false });
  const [chosen, setChosen] = useState<string[]>([]);
  const list = (boards.data ?? []).filter((b) => b.origin === "user" && b.id !== targetId);
  return (
    <div className="flex h-[352px] flex-col">
      <p className="px-2.5 pt-1 pb-2 text-[13px] font-medium text-[#a3a3a3]">Choose boards to merge</p>
      <ul aria-label="Your boards" className="min-h-0 flex-1 overflow-y-auto">
        {boards.isLoading ? <li className="px-2.5 py-2 text-[13px] text-[#737373]">Loading</li> : null}
        {!boards.isLoading && !list.length ? <li className="px-2.5 py-2 text-[13px] text-[#737373]">No other boards of yours</li> : null}
        {list.map((b) => {
          const on = chosen.includes(b.id);
          return (
            <li key={b.id}>
              <button
                type="button"
                role="checkbox"
                aria-checked={on}
                data-testid={`board-merge-pick-${b.id}`}
                className={menuRow}
                onClick={() => setChosen((c) => (on ? c.filter((x) => x !== b.id) : c.length < 20 ? [...c, b.id] : c))}
              >
                <span className={cn("grid size-4 shrink-0 place-items-center rounded border", on ? "border-white bg-white text-black" : "border-[#4f4f4f]")}>{on ? <Check aria-hidden className="size-3" /> : null}</span>
                <span className="min-w-0 flex-1 truncate">{b.title}</span>
                <span className="text-[13px] text-[#737373] tabular-nums">{n(b.itemCount)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        data-testid="board-merge-next"
        disabled={!chosen.length}
        onClick={() => onPick(list.filter((b) => chosen.includes(b.id)))}
        className="mt-1.5 h-10 rounded-full bg-[#fdfdfd] text-[14px] font-medium text-[#0e0e0e] transition-opacity duration-150 disabled:opacity-40"
      >
        {chosen.length ? `Preview merge (${chosen.length})` : "Preview merge"}
      </button>
    </div>
  );
}
