"use client";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
/**
 * Website maker editor (Maker-D): sandboxed preview in device frames, click (or pick from the list) to select,
 * edit text / links / alt in the inspector, versions with step back, build from frames, export.
 * Keys: Escape drops the selection (then closes the panel) and returns focus to the preview host; Cmd/Ctrl+Z steps
 * back one version when focus is not in a text field. Used by the canvas panel ("panel") and the workspace ("page").
 */
import type { SiteEdit, SitePreviewMessage, SiteState } from "@stash/schema";
import { AlertTriangle, Blocks, ExternalLink, FolderDown, Loader2, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { showToast } from "@/library/Toast";
import { previewUrl, SiteApiError } from "./client";
import { DEVICES, DeviceFrames, type DeviceId } from "./DeviceFrames";
import { Inspector } from "./Inspector";
import { clearSiteSelection, setSiteSelection } from "./selection-store";
import type { SiteSelection } from "./outline";
import { BuildNotes, ExportCard, OutlineList } from "./SiteSide";
import { SitePlanner } from "./SitePlanner";
import { useSite } from "./useSite";
import { VersionList } from "./VersionList";

export const pill =
  "inline-flex h-6 shrink-0 items-center rounded-full px-3.5 text-[13px] leading-4 font-medium text-gray-300 transition-colors duration-over hover:text-white aria-pressed:bg-white/85 aria-pressed:text-black";
const action =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-gray-800 px-3 text-[14px] leading-5 text-gray-200 transition-colors duration-over hover:border-white/30 hover:text-white disabled:pointer-events-none disabled:opacity-50";
const primary =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white px-3.5 text-[14px] leading-5 font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:pointer-events-none disabled:opacity-50";

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const PENDING_LABEL = { "build-canvas": "Building from frames…", rebuild: "Rebuilding…", edit: "Saving the change…", restore: "Stepping back…", export: "Exporting…" } as const;

/** The rev whose content a version shows: a restore stands for the rev it copied (followed through chains). */
export function contentRev(state: SiteState, rev: number): number {
  const byRev = new Map(state.versions.map((v) => [v.rev, v]));
  let r = rev;
  for (let i = 0; i < 50; i++) {
    const v = byRev.get(r);
    if (v?.kind !== "restore" || v.fromRev === null || v.fromRev >= r) break;
    r = v.fromRev;
  }
  return r;
}

/** The rev a step back restores: the newest version older than what the current one shows, or null at the start. */
export function stepBackTarget(state: SiteState): number | null {
  if (state.rev < 1) return null;
  const shown = contentRev(state, state.rev);
  for (const v of state.versions) if (v.rev < shown && contentRev(state, v.rev) < shown) return v.rev;
  return null;
}

/** Text edits the current version holds on top of the newest build: a rebuild replaces them, so the editor asks. */
export function editsSinceBuild(state: SiteState): number {
  const build = state.versions.find((v) => v.kind === "build");
  if (!build) return 0;
  const shown = contentRev(state, state.rev);
  return state.versions.filter((v) => v.kind === "edit" && v.rev > build.rev && v.rev <= shown).length;
}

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
  const state = site.state;
  const wide = useMedia("(min-width: 1280px)");
  const [pagePath, setPagePath] = useState("index");
  const [device, setDevice] = useState<DeviceId>("desktop");
  /** Page variant on a wide screen: every device side by side ("all"), or one device large. */
  const [focus, setFocus] = useState<DeviceId | "all">("all");
  const [selection, setSelection] = useState<SiteSelection | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const latestRev = useRef(0);
  const host = useRef<HTMLDivElement>(null);
  /** The rev the selection was picked on (or last edited to): an element id is only good for that rev (audit #90). */
  const selectedRev = useRef(0);

  const page = state?.pages.find((p) => p.path === pagePath) ?? state?.pages[0] ?? null;
  const src = state && state.rev > 0 && page ? previewUrl(makeId, state.rev, page.file) : null;
  const current = state?.versions.find((v) => v.rev === state.rev) ?? null;
  const backTo = state ? stepBackTarget(state) : null;
  const lastBuild = state?.versions.find((v) => v.kind === "build") ?? null;
  const fromCanvas = !lastBuild || lastBuild.source !== "spec";
  const pendingEdits = state ? editsSinceBuild(state) : 0;

  const clear = useCallback(() => {
    setSelection(null);
    host.current?.focus();
  }, []);
  const onPick = useCallback((m: SitePreviewMessage) => (selectedRev.current = latestRev.current, setSelection({ stashId: m.stashId, tag: m.tag, text: m.text, editable: m.editable, href: m.href, alt: m.alt })), []);
  const { run, busy } = site;
  const stepBack = useCallback(() => {
    if (backTo === null || busy) return;
    setSelection(null);
    void run({ kind: "restore", restoreRev: backTo });
  }, [backTo, busy, run]);
  const onPreviewKey = useCallback(
    (key: "Escape" | "undo") => {
      if (key === "undo") return stepBack();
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
  useEffect(() => {
    // Another writer (the agent, a restore) moved the site on: the picked element may not be the same element now.
    if (selection && liveRev !== selectedRev.current) {
      setSelection(null);
      return;
    }
    if (selection && liveRev > 0 && pageKey) setSiteSelection({ makeId, rev: liveRev, page: pageKey, stashId: selection.stashId, tag: selection.tag, text: selection.text ?? "" });
    else clearSiteSelection(makeId);
  }, [makeId, liveRev, pageKey, selection]);
  useEffect(() => () => clearSiteSelection(makeId), [makeId]);

  useEffect(() => {
    if (!confirmRebuild) return;
    const t = setTimeout(() => setConfirmRebuild(false), 5000);
    return () => clearTimeout(t);
  }, [confirmRebuild]);

  const build = async () => {
    if (pendingEdits > 0 && !confirmRebuild) return setConfirmRebuild(true);
    setConfirmRebuild(false);
    setSelection(null);
    const res = await run(fromCanvas ? { kind: "build-canvas" } : { kind: "rebuild" });
    if (res) showToast({ message: `${res.version.note}. Version ${res.version.rev} is live in the preview.` });
  };

  const apply = async (edits: SiteEdit[]) => {
    const res = await run({ kind: "edit", edits });
    if (!res) return;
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
      if (confirmRebuild) setConfirmRebuild(false);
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
          <h2 className="truncate text-[18px] leading-6 font-medium text-white">{state?.title || title || "Site"}</h2>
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
        <div className="flex flex-wrap items-center gap-2" data-testid="site-toolbar">
          {state.pages.length > 1 ? (
            <div role="group" aria-label="Pages" className="flex flex-wrap items-center gap-1">
              {state.pages.map((p) => (
                <button key={p.path} type="button" aria-pressed={page?.path === p.path} onClick={() => (setPagePath(p.path), setSelection(null))} className={pill} data-testid={`site-page-${p.path}`}>
                  {p.title}
                </button>
              ))}
            </div>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button type="button" onClick={stepBack} disabled={backTo === null || site.busy} className={action} aria-keyshortcuts="Meta+Z Control+Z" title="Step back (⌘Z)" data-testid="site-step-back">
              <Undo2 className="size-4" aria-hidden />
              Step back
            </button>
            <button type="button" onClick={() => void build()} disabled={site.busy} className={cn(action, confirmRebuild && "border-amber-300/60 text-amber-100")} data-testid="site-build">
              {site.pending === "build-canvas" || site.pending === "rebuild" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Blocks className="size-4" aria-hidden />}
              {confirmRebuild ? `Replace ${pendingEdits} edit${pendingEdits === 1 ? "" : "s"}?` : fromCanvas ? "Rebuild from frames" : "Rebuild"}
            </button>
            <button type="button" onClick={() => void site.exportSite()} disabled={site.busy} className={primary} data-testid="site-export">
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

      {site.error ? (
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
            <button type="button" onClick={() => void build()} disabled={site.busy} className={action} data-testid="site-build-first">
              {site.busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Blocks className="size-4" aria-hidden />}
              Build from frames
            </button>
          </div>
          <aside className={cn("flex shrink-0 flex-col", variant === "page" && "xl:w-[340px]")} aria-label="Site plan">
            <SitePlanner makeId={makeId} state={state} busy={site.busy} pendingEdits={0} />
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
            {selection ? <Inspector key={selection.stashId} selection={selection} page={page?.path ?? "index"} busy={site.busy} onApply={(edits) => void apply(edits)} onClear={clear} /> : <OutlineList src={src} onSelect={(sel) => (selectedRev.current = latestRev.current, setSelection(sel))} />}
            <SitePlanner makeId={makeId} state={state} busy={site.busy} pendingEdits={pendingEdits} />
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
