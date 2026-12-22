"use client";
import { appPath, MADE_BOARD_ID, PICKED_REFS_MAX, type Board } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { Check, Loader2 } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { domainOf, ExternalLink } from "@/kinds/shared/ui";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { api, keys } from "@/library/api-client";
import { useResearchActions, type ResearchResult } from "./research-results";
import { onEscape, PILL_BTN, PRIMARY_PILL, RING } from "./shared";

function BoardList({ workspace, choose, close }: { workspace: string; choose: (board: Board) => void; close: () => void }) {
  const query = useQuery({
    queryKey: [...keys.boards(), workspace],
    queryFn: ({ signal }) => workspace === appPath("/") ? api.boards(signal) : [],
  });
  const boards = query.data?.filter((b) => b.origin === "user" && b.kind !== "smart" && b.id !== MADE_BOARD_ID);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { root.current?.focus(); }, []);
  return (
    <div role="group" aria-label="Choose a board" tabIndex={-1} ref={root} onKeyDown={onEscape(close)} className="flex flex-col gap-1 rounded-xl bg-gray-950 p-2">
      <div className="flex items-center justify-between pl-2 text-gray-300">Choose a board<button type="button" onClick={close} className={PILL_BTN}>Cancel</button></div>
      {query.isPending ? <p role="status">Loading boards…</p>
        : query.isError ? <button type="button" className={PILL_BTN} onClick={() => void query.refetch()}>Retry loading boards</button>
        : !boards?.length ? <p role="status" className="p-2 text-gray-400">Create a board in the library first.</p>
        : <div className="flex max-h-48 flex-col overflow-y-auto">{boards.map((b) =>
          <button type="button" key={b.id} className={cn(PILL_BTN, "justify-start")} onClick={() => choose(b)}><span className="truncate">{b.title}</span></button>)}</div>}
    </div>
  );
}

type ResultsProps = { results: ResearchResult[]; warnings: string[]; canvasId?: string };

export function ResearchResults(props: ResultsProps) {
  const workspace = appPath("/");
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    window.addEventListener("popstate", refresh);
    return () => window.removeEventListener("popstate", refresh);
  }, []);
  // replaceState can change the address without a navigation event or parent render.
  const inWorkspace = () => {
    if (workspace === appPath("/")) return true;
    refresh();
    return false;
  };
  return <WorkspaceResults key={workspace} {...props} workspace={workspace} inWorkspace={inWorkspace} />;
}

function WorkspaceResults({ results, warnings, canvasId, workspace, inWorkspace }: ResultsProps & { workspace: string; inWorkspace: () => boolean }) {
  const [selected, setSelected] = useState(new Set<string>()), [picking, setPicking] = useState(false);
  const boardButton = useRef<HTMLButtonElement>(null);
  const { run, busy, report, ids, placed, receipt, clearReport } = useResearchActions(inWorkspace, canvasId);
  const available = results.filter((r) => r.savable !== false);
  const picks = available.filter((r) => selected.has(r.url)), disabled = busy || !picks.length;
  const completed = report && report.total - report.failed.length;
  const verb = report?.action === "place" ? "placed" : !report || report.action === "save" ? "saved" : `saved to ${report.action.title}`;
  const close = () => { setPicking(false); boardButton.current?.focus(); };
  function select(next: Set<string>) {
    setSelected(next);
    setPicking(false);
    clearReport();
  }
  return (
    <section aria-label="Web research results" onClickCapture={(e) => { if (!inWorkspace()) { e.stopPropagation(); e.preventDefault(); } }}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-gray-800 bg-gray-900 p-2.5 text-xs">
      {warnings.map((warning, i) => <p className="text-amber-200 [overflow-wrap:anywhere]" key={i}>{warning}</p>)}
      {!results.length ? <p className="text-gray-400">No references available.</p> : <>
        <ul className="grid max-h-[45dvh] grid-cols-2 gap-2 overflow-y-auto overscroll-contain p-1">
          {results.map((r, i) => {
            const checked = selected.has(r.url), id = ids.get(r.url), title = r.title.trim() || domainOf(r.url);
            const failed = report?.failed.some((item) => item.url === r.url);
            return (
              <li key={r.url} className="min-w-0">
                <button type="button" aria-label={`Select ${i + 1}. ${title}`} aria-pressed={checked} disabled={busy || r.savable === false}
                  onClick={() => { const next = new Set(selected); if (checked) next.delete(r.url); else next.add(r.url); select(next); }}
                  className={cn("flex w-full flex-col gap-1 rounded-md text-left", RING)}>
                  <span className={cn("relative grid aspect-[4/3] w-full place-items-center overflow-hidden rounded-md bg-gray-950", checked && "ring-2 ring-white")}>
                    <span className="mt-6 line-clamp-2 px-2 text-left text-gray-400 [overflow-wrap:anywhere]">{r.snippet || r.source}</span>
                    <span aria-hidden className={cn("absolute top-1 left-1 flex h-6 min-w-6 items-center justify-center rounded-full px-1 tabular-nums", checked ? "bg-white text-black" : "bg-black/70 text-white")}>
                      {checked ? <Check className="size-3.5" /> : i + 1}
                    </span>
                  </span>
                  <span className="w-full truncate font-medium text-gray-200" title={r.title}>{title}</span>
                </button>
                <ExternalLink href={r.url} label={`Open source for ${title}`} testId="research-source" className="min-h-7 max-w-full text-gray-400 max-sm:min-h-11 pointer-coarse:min-h-11">
                  <span className="truncate">{domainOf(r.url)} · {r.source}</span>
                </ExternalLink>
                {r.savable === false && <p className="text-gray-400">View only</p>}
                {id && <p className="text-gray-300">{placed.has(id) ? "Placed" : "Saved"}</p>}
                {failed && <p className="text-amber-200">{!id ? "Save failed" : report?.action === "place" ? "Placement unconfirmed" : "Board save failed"}</p>}
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap items-center gap-1">
          <span role="status" className="mr-auto text-gray-300 tabular-nums">{picks.length} selected</span>
          <button type="button" className={PILL_BTN} disabled={busy || !available.length} onClick={() => select(new Set(picks.length ? [] : available.map((r) => r.url)))}>{picks.length ? "Clear" : "Select all"}</button>
        </div>
        <div className="flex flex-wrap gap-1">
          <button type="button" disabled={disabled || picks.every((r) => ids.has(r.url))} className={PILL_BTN} onClick={() => { setPicking(false); void run("save", picks); }}>Save</button>
          <button type="button" ref={boardButton} disabled={disabled} aria-expanded={picking} className={PILL_BTN} onClick={() => setPicking(!picking)}>Save to board</button>
          <button type="button" disabled={disabled || picks.length > PICKED_REFS_MAX || picks.every((r) => placed.has(ids.get(r.url) ?? ""))}
            className={PRIMARY_PILL} onClick={() => { setPicking(false); void run("place", picks); }}>Place selected</button>
        </div>
        {picking && <BoardList workspace={workspace} choose={(b) => { close(); void run(b, picks); }} close={close} />}
        <p className="text-gray-400">{picks.length > PICKED_REFS_MAX ? `Select up to ${PICKED_REFS_MAX} to place at once.`
          : `Save to your library and place on ${canvasId ? "this canvas" : receipt?.registered ? "Web references" : "a new canvas"}.`}</p>
        <div className="flex flex-wrap items-center gap-1 empty:hidden">
          {busy && <p role="status" className="flex items-center gap-1"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />Working…</p>}
          {report && <p role="status" className="mr-auto text-gray-200 [overflow-wrap:anywhere]">{completed} of {report.total} {verb}{report.failed.length ? ` · ${report.failed.length} failed` : ""}</p>}
          {!!report?.failed.length && <button type="button" className={PILL_BTN} onClick={() => { setPicking(false); void run(report.action, report.failed); }}>Retry failed</button>}
          {receipt?.registered && <Link className={PILL_BTN} href={`/canvas/${receipt.canvasId}`}>Open canvas</Link>}
        </div>
      </>}
    </section>
  );
}
