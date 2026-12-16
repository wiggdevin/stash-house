"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
/**
 * Website maker editor (Maker-D): sandboxed preview in device frames, click (or pick from the list) to select,
 * edit text / links / alt in the inspector, versions with step back, build from frames, export.
 * Keys: Escape drops the selection (then closes the panel) and returns focus to the preview host; Cmd/Ctrl+Z steps
 * back one version when focus is not in a text field. Used by the canvas panel ("panel") and the workspace ("page").
 */
import { SITE_NEEDS_REBUILD, type SiteEdit, type SitePreviewKeyMessage, type SitePreviewMessage, type SiteState } from "@stash/schema";
import { AlertTriangle, Blocks, ExternalLink, FolderDown, Layers, Loader2, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { previewUrl, SiteApiError } from "./client";
import { DEVICES, DeviceFrames, type DeviceId } from "./DeviceFrames";
import { Inspector } from "./Inspector";
import { clearSiteSelection, getSiteSelectionEntry, setSiteSelection, useSiteSelectionEntry, type SelectionSurface } from "./selection-store";
import type { SiteSelection } from "./outline";
import { BuildNotes, ExportCard, OutlineList } from "./SiteSide";
import { SitePlanEditor } from "./SitePlanner";
import { usePlan } from "./usePlan";
import { useSite } from "./useSite";
import { VersionList } from "./VersionList";
import { canvasSourced, contentRev, editsSinceBuild, replaceQuestion, stepBackTarget } from "./versions";

export { contentRev, editsSinceBuild, stepBackTarget };

const getSeq = () => getSiteSelectionEntry()?.seq ?? 0;

export const pill =
  "inline-flex h-6 shrink-0 items-center rounded-full px-3.5 text-[13px] leading-4 font-medium text-gray-300 transition-colors duration-over hover:text-white aria-pressed:bg-white/85 aria-pressed:text-black";
const action =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-gray-800 px-3 text-[14px] leading-5 text-gray-200 transition-colors duration-over hover:border-white/30 hover:text-white disabled:pointer-events-none disabled:opacity-50";
const primary =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white px-3.5 text-[14px] leading-5 font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:pointer-events-none disabled:opacity-50";

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const PENDING_LABEL = { "build-canvas": "Building from frames…", rebuild: "Rebuilding…", edit: "Saving the change…", restore: "Stepping back…", export: "Exporting…" } as const;

function useMedia(query: string): boolean {
  const [hit, setHit] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setHit(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return hit;
}

export function SiteEditor({ makeId, variant, onClose, title }: { makeId: string; variant: "panel" | "page"; onClose?: () => void; title?: string }) {
  const site = useSite(makeId);
  const planEdits = usePlan(makeId);
  const planBlocksBuild = planEdits.saving || !!planEdits.saveError;
  const state = site.state;
  const wide = useMedia("(min-width: 1280px)");
  const [pagePath, setPagePath] = useState("index");
  const [device, setDevice] = useState<DeviceId>("desktop");
  /** Page variant on a wide screen: every device side by side ("all"), or one device large. */
  const [focus, setFocus] = useState<DeviceId | "all">("all");
  const [selection, setSelection] = useState<SiteSelection | null>(null);
  const latestRev = useRef(0);
  const host = useRef<HTMLDivElement>(null);
  /** The rev the selection was picked on (or last edited to): an element id is only good for that rev (audit #90). */
  const selectedRev = useRef(0);
  /** Counts picks: an edit that returns after a newer pick leaves that pick alone (audit 2026-12-15). */
  const picks = useRef(0);

  const page = state?.pages.find((p) => p.path === pagePath) ?? state?.pages[0] ?? null;
  const src = state && state.rev > 0 && page ? previewUrl(makeId, state.rev, page.file) : null;
  const current = state?.versions.find((v) => v.rev === state.rev) ?? null;
  const backTo = state ? stepBackTarget(state) : null;
  // S3b-1 decision 13: Build again rebuilds the stored description; a site built from frames also offers Replace from canvas.
  const fromCanvas = !!state && canvasSourced(state);
  const pendingEdits = state ? editsSinceBuild(state) : 0;

  const clear = useCallback(() => {
    setSelection(null);
    host.current?.focus();
  }, []);
  const onPick = useCallback((m: SitePreviewMessage) => (picks.current++, selectedRev.current = latestRev.current, setSelection({ stashId: m.stashId, tag: m.tag, text: m.text, editable: m.editable, href: m.href, alt: m.alt })), []);
  const { run, busy } = site;
  const stepBack = useCallback(() => {
    if (backTo === null || busy) return;
    setSelection(null);
    void run({ kind: "restore", restoreRev: backTo });
  }, [backTo, busy, run]);
  const onPreviewKey = useCallback(
    (key: SitePreviewKeyMessage["key"]) => {
      if (key === "undo") return stepBack();
      // A modifier wheel in a preview asks the canvas to leave Interact (S2b); the panel has nothing to leave.
      if (key !== "Escape") return;
      if (selection) clear();
      else if (onClose) onClose();
      else host.current?.focus();
    },
    [stepBack, selection, clear, onClose],
  );

  // The clicked element goes to the canvas chat as context.siteSelection, so "make this shorter" can edit it.
  const liveRev = state?.rev ?? 0;
  latestRev.current = liveRev;
  const pageKey = page?.path ?? null;
  // The store keeps one selection per tab with its owner (S2b): this panel, on its make's own canvas and frame.
  const ownCanvas = variant === "panel" ? (state?.canvasId ?? null) : null;
  const ownFrame = variant === "panel" ? (state?.frameId ?? null) : null;
  /** The store entry this panel published last: a newer one from the canvas replaces the panel's pick. */
  const published = useRef(0);
  const entry = useSiteSelectionEntry();
  useEffect(() => {
    // A newer pick on the canvas replaces this one: drop the local pick and never take ownership back.
    if (published.current && entry?.seq !== published.current) {
      published.current = 0;
      setSelection(null);
    }
  }, [entry]);
  useEffect(() => {
    // Another writer (the agent, a restore) moved the site on: the picked element may not be the same element now.
    if (selection && liveRev !== selectedRev.current) {
      setSelection(null);
      return;
    }
    const surface: SelectionSurface = { surface: "panel", canvasId: ownCanvas, frameId: ownFrame };
    if (selection && liveRev > 0 && pageKey) {
      setSiteSelection({ makeId, rev: liveRev, page: pageKey, stashId: selection.stashId, tag: selection.tag, text: selection.text ?? "" }, surface);
      published.current = getSeq();
    } else {
      clearSiteSelection(published.current);
      published.current = 0;
    }
  }, [makeId, liveRev, pageKey, selection, ownCanvas, ownFrame]);
  // On unmount the panel takes back only its own last pick (the panel is keyed by make: a new make is a new panel).
  useEffect(() => () => clearSiteSelection(published.current), []);

  // The confirmation, the request and the toast live in the shared controller: the frame bar presses the same build.
  const confirmRebuild = site.confirm > 0;
  const asks = (choice: "again" | "replace") => (site.confirmFor === choice ? replaceQuestion(site.confirm) : null);
  // The press is bound to the rev shown here; a second place pressing at once never confirms it (review B4).
  const build = (choice: "again" | "replace" = "again") => {
    if (planBlocksBuild && (choice === "replace" || !state?.rev)) return;
    return site.press(state?.rev ?? 0, () => setSelection(null), choice);
  };

  const apply = async (edits: SiteEdit[]) => {
    const pick = picks.current;
    const res = await run({ kind: "edit", edits });
    // A newer pick was made on the old rev: keep selectedRev old, so the rev effect drops that pick.
    if (!res || picks.current !== pick) return;
    selectedRev.current = res.version.rev; // this edit's own rev keeps the selection
    setSelection((s) => {
      if (!s) return s;
      const next = { ...s };
      for (const e of edits) {
        if (e.op === "text") next.text = e.text;
        else if (e.name === "href") next.href = e.value;
        else next.alt = e.value;
      }
      return next;
    });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (confirmRebuild) site.cancelConfirm();
      else if (selection) clear();
      else onClose?.();
    } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing(e.target)) {
      e.preventDefault();
      e.stopPropagation(); // the site's step back, not the canvas undo as well (audit 2026-12-09)
      stepBack();
    }
  };

  const canShowAll = variant === "page" && wide;
  const shown: DeviceId[] = canShowAll && focus === "all" ? DEVICES.map((d) => d.id) : [canShowAll && focus !== "all" ? focus : device];
  const pickDevice = (id: DeviceId) => (canShowAll ? setFocus(id) : setDevice(id));
  const status = site.pending ? PENDING_LABEL[site.pending as keyof typeof PENDING_LABEL] : state && state.rev > 0 ? `Version ${state.rev}${current ? ` · ${current.note}` : ""}` : state ? "Not built yet" : "";

  return (
    <div onKeyDown={onKeyDown} className="flex min-h-0 flex-col gap-4" data-testid="site-editor">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {variant === "page" ? <h2 className="truncate text-[18px] leading-6 font-medium text-white">{state?.title || title || "Site"}</h2> : <h3 className="text-xs font-medium text-white">Site plan</h3>}
          <p className="text-[13px] leading-4 text-muted-foreground" role="status" aria-live="polite" data-testid="site-status">
            {status}
          </p>
        </div>
        {onClose ? (
          <button type="button" onClick={onClose} aria-label="Close the site panel" className="rounded-full p-1.5 text-gray-400 transition-colors duration-over hover:bg-white/10 hover:text-white" data-testid="site-panel-close">
            <X className="size-4" aria-hidden />
          </button>
        ) : null}
      </div>

      {state && state.rev > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="site-toolbar">
          {state.pages.length > 1 ? (
            <div role="group" aria-label="Pages" className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
              {state.pages.map((p) => (
                <button key={p.path} type="button" title={p.title} aria-pressed={page?.path === p.path} onClick={() => (setPagePath(p.path), setSelection(null))} className={cn(pill, "min-w-0 max-w-full")} data-testid={`site-page-${p.path}`}>
                  <span className="min-w-0 truncate">{p.title}</span>
                </button>
              ))}
            </div>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button type="button" onClick={stepBack} disabled={backTo === null || site.busy} className={action} aria-keyshortcuts="Meta+Z Control+Z" title="Step back (⌘Z)" data-testid="site-step-back">
              <Undo2 className="size-4" aria-hidden />
              Step back
            </button>
            <button type="button" onClick={() => void build()} disabled={site.busy} className={cn(action, site.confirmFor === "again" && "border-amber-300/60 text-amber-100")} data-testid="site-build">
              {site.pending === "rebuild" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Blocks className="size-4" aria-hidden />}
              {asks("again") ?? "Build again"}
            </button>
            {fromCanvas ? (
              <button type="button" onClick={() => void build("replace")} disabled={site.busy || planBlocksBuild} className={cn(action, site.confirmFor === "replace" && "border-amber-300/60 text-amber-100")} data-testid="site-replace">
                {site.pending === "build-canvas" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Layers className="size-4" aria-hidden />}
                {asks("replace") ?? "Replace from canvas"}
              </button>
            ) : null}
            <button type="button" onClick={() => void site.exportSite(state.rev)} disabled={site.busy} className={primary} data-testid="site-export">
              {site.pending === "export" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <FolderDown className="size-4" aria-hidden />}
              Export
            </button>
            {src ? (
              <ScopedAnchor href={src} target="_blank" rel="noopener noreferrer" className={action} aria-label="Open the preview in a new tab" data-testid="site-open-preview">
                <ExternalLink className="size-4" aria-hidden />
                {variant === "page" ? "Preview" : null}
              </ScopedAnchor>
            ) : null}
          </div>
        </div>
      ) : null}

      {site.needsRebuild ? (
        <div role="alert" className="flex items-start gap-2 rounded-[10px] border border-red-400/30 bg-red-950/40 px-3 py-2 text-[14px] leading-5 text-white" data-testid="site-needs-rebuild">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-300" aria-hidden />
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
            <span className="font-medium">{SITE_NEEDS_REBUILD.message}</span>
            <span className="text-[13px] leading-[18px] text-gray-300">{SITE_NEEDS_REBUILD.detail}</span>
            <button type="button" onClick={() => void site.rebuildStored(() => setSelection(null))} disabled={site.busy} className={cn(primary, "mt-1")} data-testid="site-needs-rebuild-action">
              {SITE_NEEDS_REBUILD.action}
            </button>
          </div>
          <button type="button" onClick={site.clearError} className="shrink-0 text-[13px] text-gray-300 hover:text-white" data-testid="site-error-dismiss">
            Dismiss
          </button>
        </div>
      ) : site.error ? (
        <div role="alert" className="flex items-start gap-2 rounded-[10px] border border-red-400/30 bg-red-950/40 px-3 py-2 text-[14px] leading-5 text-white" data-testid="site-error">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-300" aria-hidden />
          <span className="min-w-0 flex-1">{site.error}</span>
          <button type="button" onClick={site.clearError} className="shrink-0 text-[13px] text-gray-300 hover:text-white" data-testid="site-error-dismiss">
            Dismiss
          </button>
        </div>
      ) : null}

      {site.query.isPending ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading the site" data-testid="site-loading">
          <div className="h-6 w-40 animate-pulse rounded-full bg-white/5" />
          <div className="aspect-[16/10] w-full animate-pulse rounded-2xl bg-white/5" />
        </div>
      ) : !state ? (
        <LoadError error={site.query.error} onRetry={() => void site.query.refetch()} />
      ) : state.rev === 0 ? (
        <div className={cn("flex min-w-0 gap-6", variant === "page" ? "flex-col xl:flex-row" : "flex-col")}>
          <div className="flex min-w-0 flex-1 flex-col items-start gap-4 rounded-2xl border border-dashed border-gray-800 p-6" data-testid="site-empty">
            <h3 className="text-[20px] leading-[26px] font-medium text-white">Nothing built yet</h3>
            <p className="max-w-[52ch] text-[15px] leading-[22px] text-gray-400">
              Plan the page in the sections list: add sections, drop references from the tray on each one, pick a palette and fonts, then Build. The agent looks at the references and writes the page.
            </p>
            <p className="max-w-[52ch] text-[15px] leading-[22px] text-gray-400">
              Or build from this site&apos;s frames on the canvas: each frame becomes one section, top to bottom. Text, images, video and fonts come along.
            </p>
            <button type="button" onClick={() => void build()} disabled={site.busy || planBlocksBuild} className={action} data-testid="site-build-first">
              {site.busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Blocks className="size-4" aria-hidden />}
              Build from frames
            </button>
          </div>
          <aside className={cn("flex shrink-0 flex-col", variant === "page" && "xl:w-[340px]")} aria-label="Site plan">
            <SitePlanEditor makeId={makeId} state={state} busy={site.busy} pendingEdits={0} edits={planEdits} />
          </aside>
        </div>
      ) : (
        <div className={cn("flex min-w-0 gap-6", variant === "page" ? "flex-col xl:flex-row" : "flex-col")}>
          <div ref={host} tabIndex={-1} aria-label="Site preview" className="flex min-w-0 flex-1 flex-col gap-3 rounded-2xl outline-none focus-visible:ring-1 focus-visible:ring-white/30" data-testid="site-preview-host">
            <div role="group" aria-label="Preview width" className="flex flex-wrap items-center gap-1" data-testid="site-device-tabs">
              {canShowAll ? (
                <button type="button" aria-pressed={focus === "all"} onClick={() => setFocus("all")} className={pill} data-testid="site-device-tab-all">
                  All devices
                </button>
              ) : null}
              {DEVICES.map((d) => (
                <button key={d.id} type="button" aria-pressed={shown.length === 1 && shown[0] === d.id} onClick={() => pickDevice(d.id)} className={pill} data-testid={`site-device-tab-${d.id}`}>
                  {d.label}
                </button>
              ))}
            </div>
            {src && page ? <DeviceFrames src={src} pageTitle={page.title} show={shown} selectedId={selection?.stashId ?? null} onSelect={onPick} onKey={onPreviewKey} maxHeight={variant === "panel" ? 460 : shown.length === 1 ? 1200 : 760} /> : null}
            <p className="text-[13px] leading-4 text-muted-foreground">Click text, a link or an image in the preview to edit it. Links do not navigate here.</p>
          </div>
          <aside className={cn("flex shrink-0 flex-col gap-5", variant === "page" && "xl:w-[340px]")} aria-label="Site editing">
            {selection ? <Inspector key={selection.stashId} selection={selection} page={page?.path ?? "index"} busy={site.busy} onApply={(edits) => void apply(edits)} onClear={clear} /> : <OutlineList src={src} onSelect={(sel) => (picks.current++, selectedRev.current = latestRev.current, setSelection(sel))} />}
            <SitePlanEditor makeId={makeId} state={state} busy={site.busy} pendingEdits={pendingEdits} canvasPick={variant === "panel"} edits={planEdits} />
            <BuildNotes version={current} />
            <ExportCard result={site.lastExport} scroll={state.spec?.mode === "scroll"} />
            <VersionList versions={state.versions} current={state.rev} busy={site.busy} onRestore={(rev) => (setSelection(null), void run({ kind: "restore", restoreRev: rev }))} />
          </aside>
        </div>
      )}
    </div>
  );
}

function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const gone = error instanceof SiteApiError && error.status === 404;
  return (
    <div role="alert" className="flex flex-col items-start gap-3 rounded-2xl bg-white/5 p-6" data-testid="site-load-error">
      <p className="text-[16px] leading-[22px] text-white">{gone ? "This site no longer exists." : "The site could not be loaded."}</p>
      {!gone ? (
        <button type="button" className={action} onClick={onRetry} data-testid="site-retry">
          Try again
        </button>
      ) : null}
    </div>
  );
}
