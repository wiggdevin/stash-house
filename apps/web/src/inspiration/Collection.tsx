"use client";
import { appPath, INSPIRATION_ID, INSPIRATION_RESULTS_MAX, InspirationCollectionSchema, type Board, type InspirationCollection, type InspirationResult } from "@stash/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BookmarkPlus, CircleAlert, Ellipsis, LayoutDashboard, Loader2, SquareMousePointer, Trash2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { ApiError, call } from "@/library/api-client";
import { SaveDialogFrame } from "@/library/boards/BatchDialog";
import { useFocusTrap } from "@/library/focus-trap";
import { useHotkey } from "@/library/hotkeys";
import { Popover } from "@/library/Popover";
import { BoardPicker } from "@/library/SaveToBoard";
import { selection } from "@/library/stores";
import { Button, control, FilterChip, FilterRow, focusRing, IconButton, Row, Surface } from "@/ui";
import { FindGrid } from "./FindGrid";
import { useCollectionActions } from "./useCollectionActions";
import { useTasteOrder } from "./useTasteOrder";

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
      <Link href="/inspiration" className={cn(control("quiet", "md"), "-ml-4")}><ArrowLeft aria-hidden className="size-4" /> Inspiration</Link>
      {!valid || (query.error instanceof ApiError && query.error.status === 404) ? <h1 className="mt-4 text-3xl font-medium">Collection not found</h1>
        : query.data ? <Review collection={query.data} scrollAtToggle={scrollAtToggle} setScrollAtToggle={setScrollAtToggle} />
        : query.isPending ? <p role="status" className="mt-4 text-muted-foreground">Loading collection…</p>
        : <p role="alert">Could not load this collection. <Button variant="quiet" onClick={() => void query.refetch()}>Try again</Button></p>}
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
      <span role="status" aria-label="Find order" className="sr-only">{taste.announcement && `Find order · ${taste.announcement}`}</span>
      <header className="mt-2 flex flex-wrap items-center justify-between gap-4">
        <h1 className="min-w-0 text-3xl font-medium text-white [overflow-wrap:anywhere] sm:text-4xl">{brief}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {!!results.length && <>
            <Button variant="secondary" pressed={selecting} icon={SquareMousePointer} disabled={busy} aria-keyshortcuts="M" onClick={() => mode(!selecting)}>
              {selecting ? "Done" : "Select"}
            </Button>
            {!selecting && <Button disabled={busy} aria-haspopup="dialog" onClick={() => setPicker(results)}>Save all to a board</Button>}
          </>}
          <IconButton label="Delete collection" icon={Trash2} size="md" className="actionable:hover:text-destructive" disabled={busy} aria-haspopup="dialog" onClick={() => setDeleting(true)} />
        </div>
      </header>
      <details className="mt-2 text-sm text-muted-foreground">
        <summary className={cn(focusRing, "w-fit cursor-pointer rounded-row py-3 hover:text-white")}>Source details · {sources.length}</summary>
        <ul className="mb-4 max-h-72 divide-y divide-border overflow-auto rounded-row bg-surface px-4 [overflow-wrap:anywhere]">
          {sources.map((s) => <li key={s.source} className="grid gap-1 py-3 sm:grid-cols-[13rem_6rem_1fr]">
            <span className="text-white">{s.source}</span>
            <span className={s.status === "failed" ? "text-destructive" : "text-foreground"}>{s.status === "ok" ? `Read · ${s.count}` : s.status === "empty" ? "No finds" : s.status === "failed" ? "Failed" : "Skipped"}</span>
            <span>{s.detail}</span>
          </li>)}
        </ul>
      </details>
      {!results.length ? <p className="py-10 text-muted-foreground">No finds for this brief. Try another search.</p> : <>
        <div className="-mx-1 my-3 sm:my-4">
          <FilterRow label="Sort finds and filter by source">
            <FilterChip ref={sortButton} selected={closest} aria-busy={taste.loading} onClick={() => setScrollAtToggle(closest ? null : Math.max(0, window.scrollY))}>
              {taste.loading && <Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />}
              Closest to your saves
            </FilterChip>
            <span aria-hidden className="mx-1 h-5 shrink-0 self-center border-l border-border" />
            {[[null, results.length] as const, ...counts].map(([name, count]) => (
              <FilterChip key={name ?? ""} selected={source === name} className="max-w-[80vw]" onClick={() => { if (source !== name) { clear(); setSource(name); } }}>
                <span className="truncate">{name ?? "All"}</span> <span className="tabular-nums opacity-75">{count}</span>
              </FilterChip>
            ))}
          </FilterRow>
        </div>
        {taste.message && <p className="mb-4 flex items-center gap-2 text-sm text-muted-foreground">
          {taste.message}
          {taste.retry && <Button variant="quiet" disabled={taste.loading} onClick={() => {
            sortButton.current?.focus({ preventScroll: true });
            void taste.retry?.();
          }}>Retry</Button>}
        </p>}
        <FindGrid gridRef={taste.gridRef} rows={shown} near={taste.near} collectionId={collection.id} saving={saving} failed={report?.failed} busy={running} selected={selected} selecting={selecting} toggle={toggle} save={saveOne} />
      </>}
      {showBar && <div className="pb-48 sm:pb-32">
        <Surface ref={bar} tabIndex={-1} role="group" aria-label="Collection actions" className="fixed bottom-(--library-bottom) left-1/2 z-40 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-panel p-1.5 text-sm text-white max-sm:[&_.ui-control:not(.ui-icon)]:px-3">
          {running ? <span className="flex min-h-11 items-center gap-2 px-4 tabular-nums"><Loader2 aria-hidden className="size-4 motion-safe:animate-spin" />{status}</span>
            : selecting ? <>
              <span className="px-2 text-muted-foreground tabular-nums sm:px-3">{picks.length} <span className="max-sm:sr-only">selected</span></span>
              <Button variant="quiet" onClick={selectShown}>{picks.length === shown.length ? "Clear all" : <span>Select all <span className="max-sm:sr-only">shown</span></span>}</Button>
              {!!picks.length && <>
                <Button aria-haspopup="dialog" onClick={() => setPicker(picks)}>Save to board</Button>
                <MoreActions save={() => submit("library", picks)} place={() => submit("canvas", picks)} />
              </>}
              <IconButton size="md" label="Cancel" icon={X} onClick={() => mode(false)} />
            </> : report && <>
              <span className={cn("flex min-w-0 items-center gap-2 px-3 [overflow-wrap:anywhere]", report.failed.length > 0 && "max-sm:basis-full max-sm:justify-center max-sm:py-2")}>
                {!!report.failed.length && <CircleAlert aria-hidden className="size-4 shrink-0 text-destructive" />}
                {status}
              </span>
              {report.failed.length > 0 && <Button disabled={busy} onClick={() => submit(report.destination, report.failed, true)}>Retry failed</Button>}
              {report.href && <Link href={report.href} className={control(report.failed.length ? "quiet" : "primary", "md")}>{report.destination === "canvas" ? "Open canvas" : "Open board"}</Link>}
              <IconButton label="Dismiss" icon={X} size="md" onClick={dismiss} />
            </>}
        </Surface>
      </div>}
      {picker && <ChooseBoard title={brief} count={picker.length} close={() => setPicker(undefined)} choose={(board) => submit(board, picker)} />}
      {deleting && <DeleteCollection collection={collection} close={() => setDeleting(false)} />}
    </>
  );
}

function MoreActions({ save, place }: { save: () => void; place: () => void }) {
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null), rows = useRef<HTMLDivElement>(null);
  useFocusTrap(rows, open, more);
  useEffect(() => { if (open) rows.current?.querySelector("button")?.focus({ preventScroll: true }); }, [open]);
  return (
    <div className="flex sm:relative">
      <IconButton ref={more} label="More" icon={Ellipsis} size="md" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)} />
      <Popover open={open} trigger={more} onClose={() => setOpen(false)} label="Selection actions"
        className="top-auto bottom-full mt-0 mb-2 w-56 rounded-card border-0 bg-raised inner-rim max-sm:right-1.5 sm:mb-3.5">
        <div ref={rows} tabIndex={-1}>
          <Row onClick={save}><BookmarkPlus aria-hidden className="size-4" />Save to library</Row>
          <Row onClick={place}><LayoutDashboard aria-hidden className="size-4" />Add to canvas</Row>
        </div>
      </Popover>
    </div>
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
      <Button variant="danger" className="mt-4 w-full" disabled={busy} onClick={() => remove.mutate()}>{busy ? "Deleting…" : "Delete collection"}</Button>
      {remove.isError && <p role="alert" className="mt-3 text-destructive">Could not delete the collection. Try again.</p>}
    </SaveDialogFrame>
  );
}
