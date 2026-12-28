"use client";
import { acceptsSaves } from "@/library/types";
import { appPath, BOARD_SORTS, type Board, type DuplicateImpact, type MergeImpact } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownUp, Check, Circle, Copy, FolderPlus, ListFilter, Merge, MoreHorizontal, Pencil, Shuffle, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Button, IconButton, Row } from "@/ui";
import { BoardActionForm } from "../BoardActions";
import { DeletePanel } from "./Deletions";
import { SmartRule } from "./Smart";
import { api, keys } from "../api-client";
import { makerApi, makerKeys } from "../maker-api";
import { Popover } from "../Popover";
import { useInvalidateLibrary } from "../queries";
import { showToast } from "../Toast";
import { ConfirmDialog } from "./ConfirmDialog";

type Sort = (typeof BOARD_SORTS)[number];
const SORT_LABEL: Record<Sort, string> = { custom: "Custom", newest: "Newest", oldest: "Oldest", random: "Random" };
const n = (x: number) => x.toLocaleString("en-US");

type Panel = "more" | "sort" | "pick" | "rename" | "sub" | "delete" | "edit";

export function BoardTools({ board, canDelete, children }: { board: Board; canDelete: boolean; children?: ReactNode }) {
  const router = useRouter(), qc = useQueryClient(), invalidate = useInvalidateLibrary();
  const smart = board.kind === "smart", own = board.origin === "user";
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<Panel | null>(null);
  const expanded = open === "more" || open === "sort" || open === "pick";
  const show = useCallback((panel: Panel | null) => {
    trigger.current?.focus({ preventScroll: true });
    setOpen(panel);
  }, []);
  const close = useCallback(() => show(null), [show]);
  const prefs = useQuery({ queryKey: makerKeys.prefs(board.id), enabled: !smart, queryFn: ({ signal }) => makerApi.boardPrefs(board.id, signal), retry: false });
  const setSort = useMutation({ mutationFn: ({ sort, seed }: { sort: Sort; seed?: number }) => makerApi.setBoardPrefs(board.id, sort, seed), onSuccess: (p) => { qc.setQueryData(makerKeys.prefs(board.id), p); invalidate(); router.refresh(); }, onError: () => showToast({ message: "Couldn’t change the sort. Try again.", tone: "error" }) });
  const current = prefs.data?.sort ?? "custom";
  const [dup, setDup] = useState<DuplicateImpact | null>(null), [merge, setMerge] = useState<{ sources: Board[]; impact: MergeImpact } | null>(null), [err, setErr] = useState<string | null>(null);
  const dupPreview = useMutation({ mutationFn: () => makerApi.duplicateBoard(board.id, true), onSuccess: (r) => { setErr(null); setDup(r.impact); } });
  const dupRun = useMutation({ mutationFn: () => makerApi.duplicateBoard(board.id, false), onSuccess: (r) => { setDup(null); invalidate(); if (r.board) router.push(appPath(`/b/${encodeURIComponent(r.board.id)}`)); }, onError: (e: Error) => setErr(e.message) });
  const mergePreview = useMutation({ mutationFn: (sources: Board[]) => makerApi.mergeBoards(board.id, sources.map((s) => s.id), true).then((r) => ({ sources, impact: r.impact })), onSuccess: (m) => { setErr(null); setMerge(m); } });
  const mergeRun = useMutation({ mutationFn: (m: { sources: Board[] }) => makerApi.mergeBoards(board.id, m.sources.map((s) => s.id), false), onSuccess: () => { setMerge(null); invalidate(); router.refresh(); }, onError: (e: Error) => setErr(e.message) });
  const previewError = dupPreview.error ?? mergePreview.error;

  return (
    <>
      <div className="flex items-center gap-1 justify-self-end sm:gap-float max-sm:[&>.ui-control>svg]:hidden max-sm:[&>.ui-control]:px-2
        max-sm:[&>.ui-control]:border-y-6 max-sm:[&>.ui-control]:border-transparent max-sm:[&>.ui-control]:bg-clip-padding" role="group" aria-label="Board controls">
        {children}
        <div className="relative">
          <IconButton ref={trigger} data-testid="board-more" label="More board actions" icon={MoreHorizontal}
            aria-haspopup="dialog" aria-expanded={expanded} onClick={() => show(expanded ? null : "more")} />
          <Popover open={open === "more"} onClose={close} label="Board actions" testId="board-more-menu" className="w-64 border-0 bg-raised">
            {smart ? <Row onClick={() => show("edit")}><ListFilter aria-hidden className="size-4" />Edit rule</Row> :
              <Row data-testid="board-sort" aria-label={`Sort: ${SORT_LABEL[current]}`} aria-haspopup="dialog" onClick={() => show("sort")}>
                <ArrowDownUp aria-hidden className="size-4" />Sort<span className="ml-auto text-muted-foreground">{SORT_LABEL[current]}</span>
              </Row>}
            {own && <>
              <Row data-testid="board-rename" aria-label="Rename board" onClick={() => show("rename")}><Pencil aria-hidden className="size-4" />Rename</Row>
              {!board.parentId && <Row data-testid="board-new-sub" aria-label="New sub-board" onClick={() => show("sub")}><FolderPlus aria-hidden className="size-4" />Sub-board</Row>}
              {!smart && <>
                <Row data-testid="board-duplicate" onClick={() => { close(); dupPreview.mutate(); }}><Copy aria-hidden className="size-4" />Duplicate</Row>
                <Row data-testid="board-merge" onClick={() => show("pick")}><Merge aria-hidden className="size-4" />Merge boards</Row>
              </>}
              {canDelete && <>
                <hr className="my-1 border-white/10" />
                <Row data-testid="board-delete" className="text-destructive" onClick={() => show("delete")}><Trash2 aria-hidden className="size-4" />Delete board</Row>
              </>}
            </>}
          </Popover>
          <Popover open={open === "sort"} onClose={close} label="Sort board" testId="board-sort-menu" className="w-52 border-0 bg-raised">
            <div role="radiogroup" aria-label="Sort">
              {BOARD_SORTS.map(s => <Row key={s} role="radio" aria-checked={current === s} data-testid={`board-sort-${s}`}
                onClick={() => { setSort.mutate({ sort: s }); close(); }}>
                <span className="flex-1">{SORT_LABEL[s]}</span>{current === s && <Check aria-hidden className="size-4" />}
              </Row>)}
            </div>
            {current === "random" && <Row data-testid="board-sort-reshuffle" onClick={() => setSort.mutate({ sort: "random" })}><Shuffle aria-hidden className="size-4" />Reshuffle</Row>}
          </Popover>
          <Popover open={open === "pick"} onClose={close} label="Merge boards" testId="board-merge-picker" className="w-64 border-0 bg-raised">
            {open === "pick" && <BoardPicker targetId={board.id} onPick={sources => { close(); mergePreview.mutate(sources); }} />}
          </Popover>
        </div>
      </div>
      {smart && <SmartRule id={board.id} open={open === "edit"} close={close} />}
      {own && (open === "rename" || open === "sub") && <BoardActionForm board={board} mode={open} close={close} />}
      {own && canDelete && open === "delete" && <DeletePanel boards={[board]} close={close} done={() => {
        close();
        router.push(appPath(board.parentId ? `/b/${encodeURIComponent(board.parentId)}` : "/boards"));
      }} />}
      {previewError && <p role="alert" className="col-span-full text-sm break-words text-destructive">{previewError.message}</p>}
      {dup && <ConfirmDialog testId="board-duplicate-dialog" title={`Duplicate "${board.title}"?`} confirm="Duplicate" busy={dupRun.isPending} error={err} onConfirm={() => dupRun.mutate()} onCancel={() => { setDup(null); setErr(null); }}>A new board, <span className="text-white">{dup.title}</span>, gets {n(dup.items)} {dup.items === 1 ? "save" : "saves"} in the same order. This board stays as it is.</ConfirmDialog>}
      {merge && (
        <ConfirmDialog testId="board-merge-dialog" title={`Merge ${merge.sources.length === 1 ? `"${merge.sources[0]!.title}"` : `${merge.sources.length} boards`} into "${board.title}"?`} confirm="Merge" danger={merge.impact.deletedBoards.length > 0} busy={mergeRun.isPending} error={err} onConfirm={() => mergeRun.mutate(merge)} onCancel={() => { setMerge(null); setErr(null); }}>
          <p data-testid="board-merge-impact">{n(merge.impact.moved)} {merge.impact.moved === 1 ? "save moves" : "saves move"} here{merge.impact.duplicates ? `, ${n(merge.impact.duplicates)} already here ${merge.impact.duplicates === 1 ? "is" : "are"} skipped` : ""}. This board then has {n(merge.impact.totalAfter)}.</p>
          {merge.impact.deletedBoards.length > 0 && <p className="mt-2 text-muted-foreground">{merge.impact.deletedBoards.length === 1 ? "The merged board is deleted." : `The ${merge.impact.deletedBoards.length} merged boards are deleted.`} The library itself is not changed.</p>}
        </ConfirmDialog>
      )}
    </>
  );
}

const MERGE_MAX = 20;
function BoardPicker({ targetId, onPick }: { targetId: string; onPick: (boards: Board[]) => void }) {
  const boards = useQuery({ queryKey: keys.boards(), queryFn: ({ signal }) => api.boards(signal), retry: false });
  const [chosen, setChosen] = useState<string[]>([]);
  const list = (boards.data ?? []).filter((b) => acceptsSaves(b) && b.id !== targetId), full = chosen.length >= MERGE_MAX;
  const note = "px-3 py-2 text-sm text-muted-foreground";
  return (
    <div className="flex max-h-88 flex-col">
      <p role="status" className={note}>{full ? `Up to ${MERGE_MAX} boards at a time` : "Choose boards to merge"}</p>
      {boards.isError && !boards.data ? <div role="alert" className={note}>Couldn’t load your boards. <Button variant="secondary" className="mt-2" busy={boards.isFetching} onClick={() => void boards.refetch()}>Try again</Button></div> : <>
        <ul aria-label="Your boards" className="min-h-0 flex-1 overflow-y-auto p-1">
          {boards.isPending && <li className={note}>Loading…</li>}
          {!boards.isPending && !list.length && <li className={note}>No other boards of yours</li>}
          {list.map((b) => {
            const on = chosen.includes(b.id);
            return <li key={b.id}><Row role="checkbox" aria-checked={on} disabled={full && !on} data-testid={`board-merge-pick-${b.id}`}
              onClick={() => setChosen((c) => on ? c.filter((x) => x !== b.id) : [...c, b.id])}>
              <span className="min-w-0 flex-1 truncate">{b.title}</span>
              <span className="text-sm text-muted-foreground tabular-nums">{n(b.itemCount)}</span>
              {on ? <Check aria-hidden className="size-4 shrink-0 text-white" /> : <Circle aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
            </Row></li>;
          })}
        </ul>
        <Button data-testid="board-merge-next" disabled={!chosen.length} onClick={() => onPick(list.filter((b) => chosen.includes(b.id)))} className="mt-1.5">{chosen.length ? `Preview merge (${chosen.length})` : "Preview merge"}</Button>
      </>}
    </div>
  );
}
