"use client";
import { appPath, INSPIRATION_ID, InspirationCollectionSchema, type Board, type InspirationCollection, type InspirationResult } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Loader2, SquareMousePointer, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { ApiError, call } from "@/library/api-client";
import { SaveDialogFrame } from "@/library/boards/BatchDialog";
import { useHotkey } from "@/library/hotkeys";
import { BoardPicker } from "@/library/SaveToBoard";
import { selection } from "@/library/stores";
import { FindGrid } from "./FindGrid";
import { useCollectionActions } from "./useCollectionActions";

const button = "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-full px-3 text-sm font-medium transition-colors duration-over hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40";
const pill = cn(button, "bg-gray-900 text-white aria-pressed:bg-white aria-pressed:text-black");

export function Collection({ id }: { id: string }) {
  const valid = INSPIRATION_ID.test(id);
  const query = useQuery({
    queryKey: ["inspiration", id], enabled: valid, retry: false, gcTime: 0,
    queryFn: ({ signal }) => call(appPath(`/api/inspiration/${id}`), InspirationCollectionSchema, { signal }),
  });
  return (
    <div className="pt-4 text-white">
      <Link href="/inspiration" className={cn(button, "-ml-3 text-gray-400 hover:text-white")}><ArrowLeft aria-hidden className="size-4" /> Inspiration</Link>
      {!valid || (query.error instanceof ApiError && query.error.status === 404) ? <h1 className="mt-4 text-3xl">Collection not found</h1>
        : query.data ? <Review collection={query.data} />
        : query.isPending ? <p role="status" className="mt-4 text-muted-foreground">Loading collection…</p>
        : <p role="alert">Could not load this collection. <button className={button} onClick={() => void query.refetch()}>Try again</button></p>}
    </div>
  );
}

function Review({ collection }: { collection: InspirationCollection }) {
  const { results, brief, sources } = collection;
  const [source, setSource] = useState<string | null>(null);
  const counts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of results) counts.set(r.source, (counts.get(r.source) ?? 0) + 1);
    return counts;
  }, [results]);
  const shown = useMemo(() => source === null ? results : results.filter((r) => r.source === source), [results, source]);
  const [selecting, setSelecting] = useState(false), [selected, setSelected] = useState(new Set<number>());
  const anchor = useRef<number | null>(null);
  const [picker, setPicker] = useState<InspirationResult[]>();
  const [deleting, setDeleting] = useState(false);
  const { saving, saveOne, progress, report, run, dismiss } = useCollectionActions(collection);
  const busy = !!progress || saving.size > 0;
  const bar = useRef<HTMLDivElement>(null);
  const showBar = selecting || !!progress || !!report;
  // Both library docks yield to selection mode. Finds are not library item IDs.
  useLayoutEffect(() => {
    if (!showBar) return;
    const previous = selection.get();
    const owner = { active: true, ids: [] };
    selection.set(owner);
    return () => { if (selection.get() === owner) selection.set(previous); };
  }, [showBar]);
  const running = !!progress;
  useEffect(() => { if (running) bar.current?.focus({ preventScroll: true }); }, [running]);
  const picks = shown.filter((row) => selected.has(row.index));
  const clear = () => { setSelected(new Set()); anchor.current = null; };
  const selectShown = () => {
    if (picks.length === shown.length) clear();
    else { anchor.current = null; setSelected(new Set(shown.map((r) => r.index))); }
  };
  const mode = (on: boolean) => { clear(); setSelecting(on); };
  useHotkey("m", () => mode(!selecting), "global", !!results.length && !busy);
  useHotkey("escape", () => mode(false), "global", selecting);
  function toggle(row: InspirationResult, range: boolean) {
    const from = shown.findIndex((r) => r.index === anchor.current);
    anchor.current = row.index;
    setSelected((previous) => {
      const next = new Set(previous);
      if (range && from >= 0) {
        const to = shown.indexOf(row);
        for (const r of shown.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(r.index);
      } else if (next.has(row.index)) next.delete(row.index);
      else next.add(row.index);
      return next;
    });
  }
  function submit(destination: Parameters<typeof run>[0], rows: InspirationResult[], retry = false) {
    setPicker(undefined);
    mode(false);
    void run(destination, rows, retry);
  }

  const status = progress ? `${progress} Keep this page open.` : selecting ? `${picks.length} selected` : report?.message;
  return (
    <>
      <span role="status" className="sr-only">{status && `Collection actions · ${status}`}</span>
      <header className="mt-2 flex flex-wrap items-center justify-between gap-4">
        <h1 className="min-w-0 text-3xl text-white [overflow-wrap:anywhere] sm:text-4xl">{brief}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {!!results.length && <>
            <button type="button" className={pill} disabled={busy} aria-pressed={selecting} aria-keyshortcuts="M" onClick={() => mode(!selecting)}>
              <SquareMousePointer aria-hidden className="size-4" />{selecting ? "Done" : "Select"}
            </button>
            <button type="button" className={cn(button, "bg-white px-4 text-black hover:bg-gray-200")} disabled={busy} aria-haspopup="dialog" onClick={() => setPicker(results)}>Save all to a board</button>
          </>}
          <button type="button" className={cn(button, "text-gray-400 hover:text-rose-300")} disabled={busy} aria-label="Delete collection" aria-haspopup="dialog" onClick={() => setDeleting(true)}><Trash2 aria-hidden className="size-4" /></button>
        </div>
      </header>
      <details className="mt-2 text-sm text-gray-400">
        <summary className="w-fit cursor-pointer rounded-lg py-3 hover:text-white focus-visible:ring-2 focus-visible:ring-ring">Source details · {sources.length}</summary>
        <ul className="mb-4 max-h-72 divide-y divide-gray-800 overflow-auto rounded-xl bg-gray-900 px-4 [overflow-wrap:anywhere]">
          {sources.map((s, i) => <li key={i} className="grid gap-1 py-3 sm:grid-cols-[13rem_6rem_1fr]">
            <span className="text-white">{s.source}</span>
            <span className={s.status === "failed" ? "text-rose-300" : "text-gray-300"}>{s.status === "ok" ? `Read · ${s.count}` : s.status === "empty" ? "No finds" : s.status === "failed" ? "Failed" : "Skipped"}</span>
            <span>{s.detail}</span>
          </li>)}
        </ul>
      </details>
      {!results.length ? <p className="py-10 text-muted-foreground">No finds for this brief. Try another search.</p> : <>
        <div role="group" aria-label="Filter by source" className="my-5 flex flex-wrap gap-2">
          {[[null, results.length] as const, ...counts].map(([name, count]) => (
            <button key={name ?? ""} type="button" className={cn(pill, "max-w-full [overflow-wrap:anywhere]")} aria-pressed={source === name} onClick={() => { if (source !== name) { clear(); setSource(name); } }}>
              <span>{name ?? "All"}</span> <span className="tabular-nums opacity-75">{count}</span>
            </button>
          ))}
        </div>
        <FindGrid rows={shown} collectionId={collection.id} saving={saving} failed={report?.failed} busy={running} selected={selected} selecting={selecting} toggle={toggle} save={saveOne} />
      </>}
      {showBar && <div className="pb-48 sm:pb-32">
        <div ref={bar} tabIndex={-1} role="group" aria-label="Collection actions" className="fixed bottom-4 left-1/2 z-40 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-[28px] border border-white/[.06] bg-gray-950 p-1.5 text-sm text-white shadow-2xl sm:bottom-6">
          {running ? <span className="flex min-h-11 items-center gap-2 px-4 tabular-nums"><Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />{status}</span>
            : selecting ? <>
              <span className="px-3 tabular-nums">{status}</span>
              <button className={button} onClick={selectShown}>{picks.length === shown.length ? "Clear all" : "Select all shown"}</button>
              {!!picks.length && <>
                <button className={button} onClick={() => submit("library", picks)}>Save to library</button>
                <button className={button} aria-haspopup="dialog" onClick={() => setPicker(picks)}>Save to board</button>
                <button className={button} onClick={() => submit("canvas", picks)}>Add to canvas</button>
              </>}
              <button className={cn(button, "text-muted-foreground hover:text-white")} onClick={() => mode(false)}>Cancel</button>
            </> : report && <>
              <span className="min-w-0 px-3 [overflow-wrap:anywhere]">{status}</span>
              {report.failed.length > 0 && <button className={cn(button, "bg-white text-black hover:bg-gray-200")} disabled={busy} onClick={() => submit(report.destination, report.failed, true)}>Retry failed</button>}
              {report.href && <Link href={report.href} className={button}>{report.destination === "canvas" ? "Open canvas" : "Open board"}</Link>}
              <button className={button} aria-label="Dismiss" onClick={dismiss}><X aria-hidden className="size-4" /></button>
            </>}
        </div>
      </div>}
      {picker && <ChooseBoard title={brief} count={picker.length} close={() => setPicker(undefined)} choose={(board) => submit(board, picker)} />}
      {deleting && <DeleteCollection collection={collection} close={() => setDeleting(false)} />}
    </>
  );
}

function ChooseBoard({ title, count, choose, close }: { title: string; count: number; choose: (board: Board) => void; close: () => void }) {
  const [error, setError] = useState(""), [creating, setCreating] = useState(false);
  return (
    <SaveDialogFrame title="Save to board" close={close} busy={creating}>
      <p className="mb-3">{count} {count === 1 ? "find" : "finds"} will also be saved to your library.</p>
      <div className="[&_button]:min-h-11 [&_input]:min-h-11">
        <BoardPicker initialTitle={title.slice(0, 200)} saving={false} choose={choose} setError={setError} onCreating={setCreating} />
      </div>
      {error && <p role="alert" className="mt-3 text-rose-300">{error}</p>}
    </SaveDialogFrame>
  );
}

function DeleteCollection({ collection, close }: { collection: InspirationCollection; close: () => void }) {
  const router = useRouter(), client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => call(appPath(`/api/inspiration/${collection.id}`), z.object({ deleted: z.literal(true) }), { method: "DELETE" }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["inspiration"], exact: true });
      router.replace(appPath("/inspiration"));
    },
  });
  const busy = remove.isPending || remove.isSuccess;
  return (
    <SaveDialogFrame title="Delete collection?" close={close} busy={busy}>
      <p>Delete “{collection.brief}”? Saved items stay in your library.</p>
      <button type="button" className={cn(button, "mt-4 w-full bg-destructive text-black hover:bg-rose-400")} disabled={busy} onClick={() => remove.mutate()}>{busy ? "Deleting…" : "Delete collection"}</button>
      {remove.isError && <p role="alert" className="mt-3 text-rose-300">Could not delete the collection. Try again.</p>}
    </SaveDialogFrame>
  );
}
