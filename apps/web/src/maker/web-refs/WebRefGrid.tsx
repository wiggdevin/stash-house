"use client";
import type { WebRefResult, WebRefSet } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { BookmarkPlus, Check, Loader2, RotateCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "@/lib/auth/scoped-link";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { Badge, Button, control, IconButton, MediaFrame, Tooltip } from "@/ui";
import { thumbUrl, webRefApi } from "./client";

type SaveState = { status: "idle" } | { status: "saving" } | { status: "saved"; itemId: string } | { status: "error"; message: string };
const SOURCE_LABEL = { awwwards: "Awwwards", inspo: "Inspo catalogue", "21st": "21st.dev" } as const;
const COVERAGE_LABEL = { exact: "matches all filters", approximate: "closest matches, some filters not applied", none: "no match" } as const;

export function WebRefGrid({ setId }: { setId: string }) {
  const qc = useQueryClient(), [set, setSet] = useState<WebRefSet | null>(null), [loadError, setLoadError] = useState<string | null>(null);
  const [saves, setSaves] = useState<Record<number, SaveState>>({}), savingAll = useRef(false), [allBusy, setAllBusy] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    webRefApi.set(setId, ac.signal).then(
      (s) => { setSet(s); setSaves(Object.fromEntries(s.results.filter((r) => r.savedItemId).map((r) => [r.index, { status: "saved", itemId: r.savedItemId! }]))); },
      (e: unknown) => !ac.signal.aborted && setLoadError(e instanceof Error ? e.message : "Could not load the references."),
    );
    return () => ac.abort();
  }, [setId]);
  const save = useCallback(async (index: number) => {
    setSaves((s) => ({ ...s, [index]: { status: "saving" } }));
    try {
      const out = await webRefApi.save(setId, index);
      setSaves((s) => ({ ...s, [index]: { status: "saved", itemId: out.itemId } }));
      void qc.invalidateQueries({ queryKey: ["items"] });
      return true;
    } catch (e) { setSaves((s) => ({ ...s, [index]: { status: "error", message: e instanceof Error ? e.message : "Could not save." } })); return false; }
  }, [qc, setId]);
  const saveAll = useCallback(async () => {
    if (!set || savingAll.current) return;
    savingAll.current = true; setAllBusy(true);
    try { for (const r of set.results) { const st = saves[r.index]?.status; if (st !== "saved" && st !== "saving" && !(await save(r.index))) break; } }
    finally { savingAll.current = false; setAllBusy(false); }
  }, [save, saves, set]);
  if (loadError) return <p data-testid="webref-error" role="alert" className="text-xs text-destructive">{loadError}</p>;
  if (!set) return <p data-testid="webref-loading" className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-4 motion-safe:animate-spin" aria-hidden /> Loading references</p>;
  const local = set.source === "inspo", left = local ? 0 : set.results.filter((r) => saves[r.index]?.status !== "saved").length;
  return (
    <section data-testid="webref-grid" data-set={set.id} aria-label={`Web references for “${set.q}”`} className="flex min-w-0 flex-col gap-stack text-xs">
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span data-testid="webref-source" className="text-sm font-medium text-foreground">{SOURCE_LABEL[set.source]}</span>
          {set.coverage && <Badge data-testid="webref-coverage" data-coverage={set.coverage}>{COVERAGE_LABEL[set.coverage]}</Badge>}
          {!local && (
            <Button size="sm" variant="secondary" data-testid="webref-save-all" disabled={!left} busy={allBusy} onClick={() => void saveAll()} className="ml-auto"
              aria-label={left === 1 ? "Save the last unsaved reference to library" : left ? `Save all ${left} references to library` : "All references saved"}>{left ? "Save all" : "All saved"}</Button>
          )}
        </div>
        <p data-testid="webref-rights" className="text-muted-foreground [overflow-wrap:anywhere]">{set.used ? `${set.used} · ` : ""}Reference only, no commercial use</p>
      </header>
      {!set.results.length ? <p data-testid="webref-empty" className="text-muted-foreground">No sites matched.</p> : (
        <ul className={local ? "flex flex-col gap-stack" : "grid w-full max-w-160 grid-cols-2 gap-stack"} data-testid="webref-results" data-layout={local ? "rows" : "grid"}>
          {set.results.map((r) => <Pick key={r.index} setId={set.id} source={set.source} result={r} state={saves[r.index] ?? { status: "idle" }} onSave={() => void save(r.index)} busy={allBusy} />)}
        </ul>
      )}
    </section>
  );
}

function Pick({ setId, source, result, state, onSave, busy }: { setId: string; source: WebRefSet["source"]; result: WebRefResult; state: SaveState; onSave: () => void; busy: boolean }) {
  const [broken, setBroken] = useState(false);
  const fullTags = [result.studio, ...result.tags].filter(Boolean).join(" · "), shortTags = [result.studio, ...result.tags.slice(0, 3)].filter(Boolean).join(" · ") || SOURCE_LABEL[source];
  const meta = (<><p className="min-w-0 truncate text-sm text-foreground" title={result.title}>{result.title}</p><p className="min-w-0 truncate text-muted-foreground" title={fullTags}>{shortTags}</p></>);
  if (source === "inspo") {
    const href = result.liveUrl && /^https?:\/\//i.test(result.liveUrl) ? result.liveUrl : null;
    return (
      <li data-testid="webref-pick" data-index={result.index} data-status={state.status} className="flex min-w-0 items-center gap-stack">
        <div className="flex min-w-0 flex-1 flex-col">{meta}<p data-testid="webref-no-shot" className="text-muted-foreground">{`${result.kind === "component" ? "Component pattern" : "Site"} · no screenshot`}</p></div>
        {href && <Button size="sm" variant="secondary" href={href} target="_blank" rel="noopener noreferrer" data-testid="webref-site" aria-label={`Open ${result.title} in a new tab`}>Open site</Button>}
      </li>
    );
  }
  const saving = state.status === "saving", failed = state.status === "error", open = `Open ${result.title} in the library`;
  return (
    <li data-testid="webref-pick" data-index={result.index} data-status={state.status} className="group relative flex min-w-0 flex-col">
      <MediaFrame className="mb-2 aspect-4/3">
        {broken ? <span className="grid size-full place-items-center p-2 text-center text-muted-foreground">No screenshot</span>
          : <ScopedImg src={thumbUrl(setId, result.index)} alt={`Screenshot of ${result.title}`} loading="lazy" className="size-full object-cover" onError={() => setBroken(true)} />}
      </MediaFrame>
      {/* Only an unsaved pick waits for hover. Saving, saved and failed stay in view. */}
      <div className={cn("absolute top-float right-float flex rounded-control bg-raised", state.status === "idle" && "ui-card-actions")}>
        {state.status === "saved" ? (
          <Tooltip label={open}><Link href={`/i/${encodeURIComponent(state.itemId)}`} data-testid="webref-open" aria-label={open} className={control("quiet", "sm", true)}><Check aria-hidden className="size-4" /></Link></Tooltip>
        ) : (
          <IconButton data-testid="webref-save" icon={failed ? RotateCw : BookmarkPlus} label={failed ? `Try saving ${result.title} again` : `Save ${result.title} to library`} disabled={busy && !saving} busy={saving} onClick={onSave} />
        )}
      </div>
      {meta}
      {failed && <p data-testid="webref-save-error" role="alert" className="mt-1 flex items-start gap-1 text-destructive"><TriangleAlert className="size-4 shrink-0" aria-hidden /><span className="min-w-0 [overflow-wrap:anywhere]">{state.message}</span></p>}
    </li>
  );
}
