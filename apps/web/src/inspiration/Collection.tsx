"use client";
import { appPath, INSPIRATION_ID, INSPIRATION_RESULTS_MAX, InspirationCollectionSchema, type Board, type InspirationCollection, type InspirationResult } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CircleAlert, Loader2, SquareMousePointer, Trash2, X } from "lucide-react";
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
import { focus, press, primary } from "./styles";
import { useCollectionActions } from "./useCollectionActions";
import { useTasteOrder } from "./useTasteOrder";

const button = cn(focus, press, "inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-full px-3 text-sm font-medium hover:bg-gray-800 disabled:opacity-40");
const pill = cn(button, "bg-gray-900 text-white aria-pressed:bg-white aria-pressed:text-black");

export function Collection({ id }: { id: string }) {
  const valid = INSPIRATION_ID.test(id);
  const [scrollAtToggle, setScrollAtToggle] = useState<number | null>(null);
  const closest = scrollAtToggle !== null;
  const query = useQuery<InspirationCollection>({
    queryKey: ["inspiration", id], enabled: valid, retry: false, gcTime: 0,
    refetchInterval: ({ state }) => closest && state.status === "success" && state.data && state.data.results.length < INSPIRATION_RESULTS_MAX ? 30_000 : false,
    refetchOnWindowFocus: closest && "always",
    queryFn: ({ signal }) => call(appPath(`/api/inspiration/${id}`), InspirationCollectionSchema, { signal }),
  });
  return (
    <div className="inspiration pt-4 text-white">
      <Link href="/inspiration" className={cn(button, "-ml-3 text-gray-400 hover:text-white")}><ArrowLeft aria-hidden className="size-4" /> Inspiration</Link>
      {!valid || (query.error instanceof ApiError && query.error.status === 404) ? <h1 className="mt-4 text-3xl font-medium">Collection not found</h1>
        : query.data ? <Review collection={query.data} scrollAtToggle={scrollAtToggle} setScrollAtToggle={setScrollAtToggle} />
        : query.isPending ? <p role="status" className="mt-4 text-gray-400">Loading collection…</p>
        : <p role="alert">Could not load this collection. <button type="button" className={button} onClick={() => void query.refetch()}>Try again</button></p>}
    </div>
  );
}

function Review({ collection, scrollAtToggle, setScrollAtToggle }: {
  collection: InspirationCollection; scrollAtToggle: number | null; setScrollAtToggle: (value: number | null) => void;
}) {
  const closest = scrollAtToggle !== null;
  const sortButton = useRef<HTMLButtonElement>(null);
  const { results, brief, sources } = collection;
  const [source, setSource] = useState<string | null>(null);
  const counts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of results) counts.set(r.source, (counts.get(r.source) ?? 0) + 1);
    return counts;
  }, [results]);
  const [selecting, setSelecting] = useState(false), [selected, setSelected] = useState(new Set<number>());
  const anchor = useRef<number | null>(null);
  const [picker, setPicker] = useState<InspirationResult[]>();
  const [deleting, setDeleting] = useState(false);
  const { saving, saveOne, progress, report, run, dismiss } = useCollectionActions(collection);
  const busy = !!progress || saving.size > 0;
  const taste = useTasteOrder(collection, scrollAtToggle, selecting || !!picker || deleting || busy);
  const shown = useMemo(() => source === null ? taste.rows : taste.rows.filter((r) => r.source === source), [taste.rows, source]);
  const bar = useRef<HTMLFieldSetElement>(null);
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
      <span role="status" aria-label="Find order" className="sr-only">{taste.announcement && `Find order · ${taste.announcement}`}</span>
      <header className="mt-2 flex flex-wrap items-center justify-between gap-4">
        <h1 className="min-w-0 text-3xl font-medium text-white [overflow-wrap:anywhere] sm:text-4xl">{brief}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {!!results.length && <>
            <button type="button" className={pill} disabled={busy} aria-pressed={selecting} aria-keyshortcuts="M" onClick={() => mode(!selecting)}>
              <SquareMousePointer aria-hidden className="size-4" />{selecting ? "Done" : "Select"}
            </button>
            <button type="button" className={cn(button, "px-4", selecting ? "bg-gray-900 text-white" : primary)} disabled={busy} aria-haspopup="dialog" onClick={() => setPicker(results)}>Save all to a board</button>
          </>}
          <button type="button" className={cn(button, "text-gray-400 hover:bg-gray-900 hover:text-destructive motion-safe:active:scale-[0.92]")} disabled={busy} aria-label="Delete collection" aria-haspopup="dialog" onClick={() => setDeleting(true)}><Trash2 aria-hidden className="size-4" /></button>
        </div>
      </header>
      <details className="mt-2 text-sm text-gray-400">
        <summary className={cn(focus, press, "w-fit cursor-pointer rounded-lg py-3 hover:text-white")}>Source details · {sources.length}</summary>
        <ul className="mb-4 max-h-72 divide-y divide-gray-800 overflow-auto rounded-xl bg-gray-900 px-4 [overflow-wrap:anywhere]">
          {sources.map((s) => <li key={s.source} className="grid gap-1 py-3 sm:grid-cols-[13rem_6rem_1fr]">
            <span className="text-white">{s.source}</span>
            <span className={s.status === "failed" ? "text-destructive" : "text-gray-300"}>{s.status === "ok" ? `Read · ${s.count}` : s.status === "empty" ? "No finds" : s.status === "failed" ? "Failed" : "Skipped"}</span>
            <span>{s.detail}</span>
          </li>)}
        </ul>
      </details>
      {!results.length ? <p className="py-10 text-gray-400">No finds for this brief. Try another search.</p> : <>
        <fieldset aria-label="Sort finds and filter by source" className="my-4 -mx-1 flex min-w-0 items-center gap-2 p-1 max-sm:overflow-x-auto max-sm:overscroll-x-contain sm:my-5 sm:flex-wrap">
          <button ref={sortButton} type="button" className={cn(pill, "shrink-0")} aria-pressed={closest} aria-busy={taste.loading}
            onClick={() => setScrollAtToggle(closest ? null : Math.max(0, window.scrollY))}>
            {taste.loading && <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />}
            Closest to your saves
          </button>
          <span aria-hidden className="mx-1 h-5 shrink-0 border-l border-border" />
          {[[null, results.length] as const, ...counts].map(([name, count]) => (
            <button key={name ?? ""} type="button" className={cn(pill, "max-w-full shrink-0")} aria-pressed={source === name} onClick={() => { if (source !== name) { clear(); setSource(name); } }}>
              <span className="truncate">{name ?? "All"}</span> <span className="tabular-nums opacity-75">{count}</span>
            </button>
          ))}
        </fieldset>
        {taste.message && <p className="mb-4 flex items-center gap-2 text-sm text-gray-400">
          {taste.message}
          {taste.retry && <button type="button" className={cn(button, "text-white underline")} disabled={taste.loading} onClick={() => {
            sortButton.current?.focus({ preventScroll: true });
            void taste.retry?.();
          }}>Retry</button>}
        </p>}
        <FindGrid gridRef={taste.gridRef} rows={shown} near={taste.near} collectionId={collection.id} saving={saving} failed={report?.failed} busy={running} selected={selected} selecting={selecting} toggle={toggle} save={saveOne} />
      </>}
      {showBar && <div className="pb-48 sm:pb-32">
        <fieldset ref={bar} tabIndex={-1} aria-label="Collection actions" className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-40 flex w-max min-w-0 max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-[28px] border border-white/[.06] bg-gray-950 p-1.5 text-sm text-white shadow-2xl sm:bottom-[max(1.5rem,env(safe-area-inset-bottom))]">
          {running ? <span className="flex min-h-11 items-center gap-2 px-4 tabular-nums"><Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />{status}</span>
            : selecting ? <>
              <span className="border-r border-border px-3 tabular-nums">{status}</span>
              <button type="button" className={button} onClick={selectShown}>{picks.length === shown.length ? "Clear all" : "Select all shown"}</button>
              {!!picks.length && <>
                <button type="button" className={button} onClick={() => submit("library", picks)}>Save to library</button>
                <button type="button" className={cn(button, primary)} aria-haspopup="dialog" onClick={() => setPicker(picks)}>Save to board</button>
                <button type="button" className={button} onClick={() => submit("canvas", picks)}>Add to canvas</button>
              </>}
              <button type="button" className={cn(button, "text-gray-400 hover:text-white")} onClick={() => mode(false)}>Cancel</button>
            </> : report && <>
              <span className="flex min-w-0 items-center gap-2 px-3 [overflow-wrap:anywhere]">
                {!!report.failed.length && <CircleAlert aria-hidden className="size-4 shrink-0 text-destructive" />}
                {status}
              </span>
              {report.failed.length > 0 && <button type="button" className={cn(button, primary)} disabled={busy} onClick={() => submit(report.destination, report.failed, true)}>Retry failed</button>}
              {report.href && <Link href={report.href} className={cn(button, !report.failed.length && primary)}>{report.destination === "canvas" ? "Open canvas" : "Open board"}</Link>}
              <button type="button" className={cn(button, "motion-safe:active:scale-[0.92]")} aria-label="Dismiss" onClick={dismiss}><X aria-hidden className="size-4" /></button>
            </>}
        </fieldset>
      </div>}
      {picker && <ChooseBoard title={brief} count={picker.length} close={() => setPicker(undefined)} choose={(board) => submit(board, picker)} />}
      {deleting && <DeleteCollection collection={collection} close={() => setDeleting(false)} />}
    </>
  );
}

function ChooseBoard({ title, count, choose, close }: { title: string; count: number; choose: (board: Board) => void; close: () => void }) {
  const [error, setError] = useState(""), [creating, setCreating] = useState(false);
  return (
    <SaveDialogFrame className="inspiration" title="Save to board" close={close} busy={creating}>
      <p className="mb-3">{count} {count === 1 ? "find" : "finds"} will also be saved to your library.</p>
      <div className="[&_button]:min-h-11 [&_input]:min-h-11">
        <BoardPicker initialTitle={title.slice(0, 200)} saving={false} choose={choose} setError={setError} onCreating={setCreating} />
      </div>
      {error && <p role="alert" className="mt-3 text-destructive">{error}</p>}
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
    <SaveDialogFrame className="inspiration" title="Delete collection?" close={close} busy={busy}>
      <p>Delete “{collection.brief}”? Saved items stay in your library.</p>
      <button type="button" className={cn(button, "mt-4 w-full bg-destructive text-black hover:bg-destructive hover:ring-2 hover:ring-destructive/40")} disabled={busy} onClick={() => remove.mutate()}>{busy ? "Deleting…" : "Delete collection"}</button>
      {remove.isError && <p role="alert" className="mt-3 text-destructive">Could not delete the collection. Try again.</p>}
    </SaveDialogFrame>
  );
}
