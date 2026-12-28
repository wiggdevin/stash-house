"use client";
import { acceptsSaves } from "@/library/types";
import { appPath, PICKED_REFS_MAX, type Board } from "@stash/schema";
import { useQuery } from "@tanstack/react-query";
import { Check, Loader2 } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import { domainOf, ExternalLink } from "@/kinds/shared/ui";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { api, keys } from "@/library/api-client";
import { Badge, Button, control, EmptyState, MediaFrame, Row, SectionHeader, Surface } from "@/ui";
import { useResearchActions, type ResearchResult } from "./research-results";
import { onEscape } from "./shared";

function BoardList({ workspace, choose, close }: { workspace: string; choose: (board: Board) => void; close: () => void }) {
  const query = useQuery({
    queryKey: [...keys.boards(), workspace],
    queryFn: ({ signal }) => workspace === appPath("/") ? api.boards(signal) : [],
  });
  const boards = query.data?.filter(acceptsSaves);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { root.current?.focus(); }, []);
  return (
    <div role="group" aria-label="Choose a board" tabIndex={-1} ref={root} onKeyDown={onEscape(close)} className="flex flex-col gap-1 rounded-row bg-raised p-2">
      <div className="pl-3"><SectionHeader action={<Button size="sm" variant="quiet" onClick={close}>Cancel</Button>}>Choose a board</SectionHeader></div>
      {query.isPending ? <p role="status" className="px-3 py-2 text-muted-foreground">Loading boards…</p>
        : query.isError ? <Button size="sm" variant="secondary" onClick={() => void query.refetch()}>Retry loading boards</Button>
        : !boards?.length ? <p role="status" className="px-3 py-2 text-muted-foreground">Create a board in the library first.</p>
        : <div className="flex max-h-48 flex-col overflow-y-auto overscroll-contain p-1">{boards.map((b) =>
          <Row key={b.id} className="shrink-0" onClick={() => choose(b)}><span className="truncate">{b.title}</span></Row>)}</div>}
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
    <Surface role="region" aria-label="Web research results" onClickCapture={(e) => { if (!inWorkspace()) { e.stopPropagation(); e.preventDefault(); } }}
      className="flex min-w-0 flex-col gap-2 p-2.5 text-xs">
      {warnings.map((warning, i) => <p className="text-foreground [overflow-wrap:anywhere]" key={i}>{warning}</p>)}
      {!results.length ? <EmptyState>No references available.</EmptyState> : <>
        <ul className="grid max-h-[45dvh] grid-cols-2 gap-2 overflow-y-auto overscroll-contain p-1">
          {results.map((r, i) => {
            const checked = selected.has(r.url), id = ids.get(r.url), title = r.title.trim() || domainOf(r.url);
            const failed = report?.failed.some((item) => item.url === r.url);
            return (
              <li key={r.url} className="min-w-0">
                <Row aria-label={`Select ${i + 1}. ${title}`} aria-pressed={checked} disabled={busy || r.savable === false}
                  onClick={() => { const next = new Set(selected); if (checked) next.delete(r.url); else next.add(r.url); select(next); }}
                  className="flex-col gap-1 rounded-card p-0 text-xs aria-pressed:bg-transparent">
                  <MediaFrame className={cn("relative grid aspect-[4/3] place-items-center", checked && "ring-2 ring-white")}>
                    <span className="mt-6 line-clamp-2 px-2 text-left text-muted-foreground [overflow-wrap:anywhere]">{r.snippet || r.source}</span>
                    <Badge aria-hidden className={cn("absolute top-1 left-1 tabular-nums", checked && "bg-white text-black")}>
                      {checked ? <Check className="size-4" /> : i + 1}
                    </Badge>
                  </MediaFrame>
                  <span className="line-clamp-2 w-full px-1 font-medium text-foreground [overflow-wrap:anywhere]">{title}</span>
                </Row>
                <ExternalLink href={r.url} label={`Open source for ${title}`} testId="research-source" className="min-h-7 max-w-full px-1 text-muted-foreground max-sm:min-h-11 pointer-coarse:min-h-11">
                  <span className="truncate">{domainOf(r.url)} · {r.source}</span>
                </ExternalLink>
                {r.savable === false && <p className="px-1 text-muted-foreground">View only</p>}
                {id && <p className="px-1 text-foreground">{placed.has(id) ? "Placed" : "Saved"}</p>}
                {failed && <p className="px-1 text-destructive">{!id ? "Save failed" : report?.action === "place" ? "Placement unconfirmed" : "Board save failed"}</p>}
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap items-center gap-1">
          <span role="status" className="mr-auto text-muted-foreground tabular-nums">{picks.length} selected</span>
          <Button size="sm" variant="quiet" disabled={busy || !available.length} onClick={() => select(new Set(picks.length ? [] : available.map((r) => r.url)))}>{picks.length ? "Clear" : "Select all"}</Button>
        </div>
        <div className="flex flex-wrap gap-1">
          <Button size="sm" disabled={disabled || picks.length > PICKED_REFS_MAX || picks.every((r) => placed.has(ids.get(r.url) ?? ""))}
            onClick={() => { setPicking(false); void run("place", picks); }}>Place selected</Button>
          <Button size="sm" variant="quiet" disabled={disabled || picks.every((r) => ids.has(r.url))} onClick={() => { setPicking(false); void run("save", picks); }}>Save</Button>
          <Button ref={boardButton} size="sm" variant="quiet" disabled={disabled} aria-expanded={picking} onClick={() => setPicking(!picking)}>Save to board</Button>
        </div>
        {picking && <BoardList workspace={workspace} choose={(b) => { close(); void run(b, picks); }} close={close} />}
        <p className={picks.length > PICKED_REFS_MAX ? "text-foreground" : "text-muted-foreground"}>{picks.length > PICKED_REFS_MAX ? `Select up to ${PICKED_REFS_MAX} to place at once.`
          : `Save to your library and place on ${canvasId ? "this canvas" : receipt?.registered ? "Web references" : "a new canvas"}.`}</p>
        <div className="flex flex-wrap items-center gap-1 empty:hidden">
          {busy && <p role="status" className="flex items-center gap-1"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />Working…</p>}
          {report && <p role="status" className="mr-auto text-foreground [overflow-wrap:anywhere]">{completed} of {report.total} {verb}{report.failed.length ? ` · ${report.failed.length} failed` : ""}</p>}
          {!!report?.failed.length && <Button size="sm" variant="secondary" onClick={() => { setPicking(false); void run(report.action, report.failed); }}>Retry failed</Button>}
          {receipt?.registered && <Link className={control("secondary", "sm")} href={`/canvas/${receipt.canvasId}`}>Open canvas</Link>}
        </div>
      </>}
    </Surface>
  );
}
