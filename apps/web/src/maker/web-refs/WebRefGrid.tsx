"use client";
import { ScopedAnchor, ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * The search_web_references result grid in the chat (Part of ChatPanel). Screenshots come through the server's thumb
 * route; titles and tags are scraped text shown as plain text. Nothing is saved until the user clicks "Save to library"
 * on a pick or "Save all" (one save after another). Saved picks link to their new item.
 */
import type { WebRefResult, WebRefSet } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, TriangleAlert } from "lucide-react";
import Link from "@/lib/auth/scoped-link";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { thumbUrl, webRefApi } from "./client";

type SaveState = { status: "idle" } | { status: "saving" } | { status: "saved"; itemId: string } | { status: "error"; message: string };

const SOURCE_LABEL = { awwwards: "Awwwards", inspo: "Inspo catalogue", "21st": "21st.dev" } as const;
const COVERAGE_LABEL = { exact: "matches all filters", approximate: "closest matches, some filters not applied", none: "no match" } as const;
/** Only a plain web address is linked (a catalogue seed is third-party data). */
const webHref = (u: string | null) => (u && /^https?:\/\//i.test(u) ? u : null);

/** h-7 at desktop; a 44px hit area at ≤640px (dock.md §12 item 4). */
const pill = "inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 text-xs transition-colors duration-over disabled:opacity-60 max-sm:h-11 max-sm:min-w-11";

export function WebRefGrid({ setId }: { setId: string }) {
  const qc = useQueryClient();
  const [set, setSet] = useState<WebRefSet | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saves, setSaves] = useState<Record<number, SaveState>>({});
  const savingAll = useRef(false);
  const [allBusy, setAllBusy] = useState(false);

  useEffect(() => {
    const ac = new AbortController();
    webRefApi
      .set(setId, ac.signal)
      .then((s) => {
        setSet(s);
        setSaves(Object.fromEntries(s.results.filter((r) => r.savedItemId).map((r) => [r.index, { status: "saved", itemId: r.savedItemId! }])));
      })
      .catch((e: unknown) => {
        if (!ac.signal.aborted) setLoadError(e instanceof Error ? e.message : "Could not load the references.");
      });
    return () => ac.abort();
  }, [setId]);

  const save = useCallback(
    async (index: number) => {
      setSaves((s) => ({ ...s, [index]: { status: "saving" } }));
      try {
        const out = await webRefApi.save(setId, index);
        setSaves((s) => ({ ...s, [index]: { status: "saved", itemId: out.itemId } }));
        void qc.invalidateQueries({ queryKey: ["items"] });
        return true;
      } catch (e) {
        setSaves((s) => ({ ...s, [index]: { status: "error", message: e instanceof Error ? e.message : "Could not save." } }));
        return false;
      }
    },
    [qc, setId],
  );

  const saveAll = useCallback(async () => {
    if (!set || savingAll.current) return;
    savingAll.current = true;
    setAllBusy(true);
    try {
      for (const r of set.results) {
        const st = saves[r.index]?.status;
        if (st === "saved" || st === "saving") continue;
        // A refusal from Awwwards (503) stops the run: the rest would be refused too.
        const ok = await save(r.index);
        if (!ok) break;
      }
    } finally {
      savingAll.current = false;
      setAllBusy(false);
    }
  }, [save, saves, set]);

  if (loadError) {
    return (
      <p data-testid="webref-error" role="alert" className="text-xs text-destructive">
        {loadError}
      </p>
    );
  }
  if (!set) {
    return (
      <p data-testid="webref-loading" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" aria-hidden /> Loading references
      </p>
    );
  }
  const local = set.source === "inspo";
  const left = local ? 0 : set.results.filter((r) => saves[r.index]?.status !== "saved").length;
  return (
    <section data-testid="webref-grid" data-set={set.id} aria-label={`Web references for “${set.q}”`} className="rounded-xl border border-gray-800 bg-gray-900 p-2.5 text-xs">
      {/* Two wrapping lines, never truncated: the source, coverage and Save all; then the filters used and the rights. */}
      <header className="mb-2 flex flex-col gap-1 px-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span data-testid="webref-source" className="font-medium text-gray-200">
            {SOURCE_LABEL[set.source]}
          </span>
          {set.coverage ? (
            <span data-testid="webref-coverage" data-coverage={set.coverage} className="rounded-md bg-gray-800 px-1.5 py-0.5 text-gray-300">
              {COVERAGE_LABEL[set.coverage]}
            </span>
          ) : null}
          <span className="flex-1" />
        {local ? null : (
        <button
          type="button"
          data-testid="webref-save-all"
          aria-label={left === 1 ? "Save the last unsaved reference to library" : left ? `Save all ${left} references to library` : "All references saved"}
          disabled={!left || allBusy}
          onClick={() => void saveAll()}
          className={cn(pill, "bg-gray-800 text-white hover:bg-gray-700")}
        >
          {allBusy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
          {left ? (allBusy ? "Saving" : "Save all") : "All saved"}
        </button>
        )}
        </div>
        <p data-testid="webref-rights" className="text-muted-foreground [overflow-wrap:anywhere]">
          {set.used ? `${set.used} · ` : ""}Reference only, no commercial use
        </p>
      </header>
      {set.results.length === 0 ? (
        <p data-testid="webref-empty" className="px-0.5 py-2 text-muted-foreground">
          No sites matched.
        </p>
      ) : (
        // A local catalogue has no screenshots: compact rows instead of empty 4:3 boxes (review design/1d NIT 21).
        <ul className={local ? "flex flex-col divide-y divide-gray-800" : "grid grid-cols-2 gap-2"} data-testid="webref-results" data-layout={local ? "rows" : "grid"}>
          {set.results.map((r) => (
            <Pick key={r.index} setId={set.id} source={set.source} result={r} state={saves[r.index] ?? { status: "idle" }} onSave={() => void save(r.index)} busy={allBusy} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Pick({ setId, source, result, state, onSave, busy }: { setId: string; source: WebRefSet["source"]; result: WebRefResult; state: SaveState; onSave: () => void; busy: boolean }) {
  const local = source === "inspo";
  const [broken, setBroken] = useState(false);
  const href = webHref(result.liveUrl);
  if (local) {
    return (
      <li data-testid="webref-pick" data-index={result.index} data-status={state.status} className="flex min-w-0 items-center gap-3 py-2 first:pt-0 last:pb-0">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="min-w-0 truncate text-gray-200" title={result.title}>
            {result.title}
          </p>
          <p className="min-w-0 truncate text-muted-foreground" title={[result.studio, ...result.tags].filter(Boolean).join(" · ")}>
            {[result.studio, ...result.tags.slice(0, 3)].filter(Boolean).join(" · ") || SOURCE_LABEL[source]}
          </p>
          <p data-testid="webref-no-shot" className="text-[11px] text-muted-foreground">
            {`${result.kind === "component" ? "Component pattern" : "Site"} · no screenshot in the local catalogue`}
          </p>
        </div>
        {href ? (
          <ScopedAnchor href={href} target="_blank" rel="noopener noreferrer" data-testid="webref-site" aria-label={`Open ${result.title} in a new tab`} className={cn(pill, "bg-gray-800 text-white hover:bg-gray-700")}>
            Open site
          </ScopedAnchor>
        ) : null}
      </li>
    );
  }
  return (
    <li data-testid="webref-pick" data-index={result.index} data-status={state.status} className="flex min-w-0 flex-col gap-1.5">
      <div className="aspect-[4/3] overflow-hidden rounded-lg border border-gray-800 bg-gray-950">
        {broken ? (
          <p className="grid size-full place-items-center px-2 text-center text-muted-foreground">No screenshot</p>
        ) : (
          // eslint-disable-next-line @next/next/no-img-element -- local thumb route, already sized
          <ScopedImg src={thumbUrl(setId, result.index)} alt={`Screenshot of ${result.title}`} loading="lazy" className="size-full object-cover" onError={() => setBroken(true)} />
        )}
      </div>
      <p className="min-w-0 truncate text-gray-200" title={result.title}>
        {result.title}
      </p>
      <p className="min-w-0 truncate text-muted-foreground" title={[result.studio, ...result.tags].filter(Boolean).join(" · ")}>
        {[result.studio, ...result.tags.slice(0, 3)].filter(Boolean).join(" · ") || SOURCE_LABEL[source]}
      </p>
      {state.status === "saved" ? (
        <Link
          href={`/i/${encodeURIComponent(state.itemId)}`}
          data-testid="webref-open"
          aria-label={`Open ${result.title} in the library`}
          className={cn(pill, "self-start bg-gray-800 text-white hover:bg-gray-700")}
        >
          <Check className="size-3.5" aria-hidden /> Saved · Open
        </Link>
      ) : (
        <button
          type="button"
          data-testid="webref-save"
          aria-label={`Save ${result.title} to library`}
          disabled={state.status === "saving" || busy}
          onClick={onSave}
          className={cn(pill, "self-start bg-gray-800 text-white hover:bg-gray-700")}
        >
          {state.status === "saving" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
          {state.status === "saving" ? "Saving" : state.status === "error" ? "Try again" : "Save to library"}
        </button>
      )}
      {state.status === "error" ? (
        <p data-testid="webref-save-error" role="alert" className="flex items-start gap-1 text-destructive">
          <TriangleAlert className="mt-px size-3.5 shrink-0" aria-hidden /> {state.message}
        </p>
      ) : null}
    </li>
  );
}
