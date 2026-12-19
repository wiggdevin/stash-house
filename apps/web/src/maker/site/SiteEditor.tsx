"use client";
import { SITE_NEEDS_REBUILD, SitePreviewKeyMessageSchema, SitePreviewMessageSchema, type SiteEdit, type SitePreviewKeyMessage, type SitePreviewMessage } from "@stash/schema";
import { AlertTriangle, Blocks, ExternalLink, FolderDown, Layers, Loader2, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScopedAnchor, ScopedIframe } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { useResizeWidth } from "../clip/ui";
import { previewUrl, SiteApiError } from "./client";
import { Inspector } from "./Inspector";
import type { SiteSelection } from "./outline";
import { useMedia } from "./overlay";
import { clearSiteSelection, getSiteSelectionEntry, setSiteSelection, useSiteSelectionEntry, type SelectionSurface } from "./selection-store";
import { SitePlanEditor } from "./SitePlanner";
import { BuildNotes, ExportCard, OutlineList, VersionList } from "./SiteSide";
import { usePlan } from "./usePlan";
import { useSite } from "./useSite";
import { canvasSourced, contentRev, editsSinceBuild, replaceQuestion, stepBackTarget } from "./versions";

const DEVICES = [{ id: "desktop", label: "Desktop", width: 1440, height: 900 }, { id: "tablet", label: "Tablet", width: 820, height: 1180 }, { id: "phone", label: "Phone", width: 390, height: 844 }] as const;
type DeviceId = (typeof DEVICES)[number]["id"];

function DeviceFrames({ src, pageTitle, show, selectedId, onSelect, onKey, maxHeight }: {
  src: string; pageTitle: string; show: readonly DeviceId[]; selectedId: string | null;
  onSelect: (msg: SitePreviewMessage) => void; onKey?: (key: SitePreviewKeyMessage["key"]) => void; maxHeight?: number;
}) {
  const box = useRef<HTMLDivElement>(null), frames = useRef(new Map<DeviceId, HTMLIFrameElement>()), width = useResizeWidth(box);
  const devices = DEVICES.filter((d) => show.includes(d.id)), pixels = devices.reduce((n, d) => n + d.width, 0), fixed = 24 * (devices.length - 1) + 12 * devices.length;
  const scale = width > fixed ? Math.min(1, (width - fixed) / pixels, maxHeight ? maxHeight / Math.max(...devices.map((d) => d.height)) : 1) : 0;
  const highlight = useCallback((frame: HTMLIFrameElement | null | undefined) => frame?.contentWindow?.postMessage({ type: "stash-site-highlight", stashId: selectedId }, "*"), [selectedId]);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (![...frames.current.values()].some((f) => f.contentWindow !== null && e.source === f.contentWindow)) return;
      const msg = SitePreviewMessageSchema.safeParse(e.data);
      if (msg.success) return onSelect(msg.data);
      const key = SitePreviewKeyMessageSchema.safeParse(e.data);
      if (key.success) onKey?.(key.data.key);
    };
    window.addEventListener("message", onMessage); return () => window.removeEventListener("message", onMessage);
  }, [onSelect, onKey]);
  useEffect(() => { for (const f of frames.current.values()) highlight(f); }, [highlight]);
  return (
    <div ref={box} className="flex w-full min-w-0 items-start justify-center gap-6" data-testid="site-device-frames">
      {scale > 0 && devices.map((d) => (
        <figure key={d.id} className="m-0 flex shrink-0 flex-col gap-2" data-testid={`site-device-${d.id}`}>
          <figcaption className="text-[13px] leading-4 font-medium text-gray-300">{d.label} <span className="text-muted-foreground tabular-nums">{d.width}</span></figcaption>
          <div className="overflow-hidden rounded-2xl bg-gray-950 p-1.5 ring-1 ring-white/5">
            <div className="overflow-hidden rounded-[10px] bg-white" style={{ width: d.width * scale, height: d.height * scale }}>
              <ScopedIframe ref={(el) => { if (el) frames.current.set(d.id, el); else frames.current.delete(d.id); }} src={src} title={`${d.label} preview: ${pageTitle}`} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={(e) => highlight(e.currentTarget)} className="block origin-top-left border-0" style={{ width: d.width, height: d.height, transform: `scale(${scale})` }} data-testid={`site-preview-${d.id}`} />
            </div>
          </div>
        </figure>
      ))}
    </div>
  );
}

export { contentRev, editsSinceBuild, stepBackTarget };
export const pill = "inline-flex h-6 shrink-0 items-center rounded-full px-3.5 text-[13px] leading-4 font-medium text-gray-300 transition-colors duration-over hover:text-white aria-pressed:bg-white/85 aria-pressed:text-black";
const action = "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-gray-800 px-3 text-[14px] leading-5 text-gray-200 transition-colors duration-over hover:border-white/30 hover:text-white disabled:pointer-events-none disabled:opacity-50";
const primary = "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-white px-3.5 text-[14px] leading-5 font-medium text-black transition-colors duration-over hover:bg-gray-200 disabled:pointer-events-none disabled:opacity-50";
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const PENDING_LABEL = { "build-canvas": "Building from frames…", rebuild: "Rebuilding…", edit: "Saving the change…", restore: "Stepping back…", export: "Exporting…" } as const;

export function SiteEditor({ makeId, variant, onClose, title }: { makeId: string; variant: "panel" | "page"; onClose?: () => void; title?: string }) {
  const site = useSite(makeId), planEdits = usePlan(makeId), planBlocksBuild = planEdits.saving || !!planEdits.saveError;
  const state = site.state, wide = useMedia("(min-width: 1280px)");
  const [pagePath, setPagePath] = useState("index"), [device, setDevice] = useState<DeviceId>("desktop");
  const [focus, setFocus] = useState<DeviceId | "all">("all"), [selection, setSelection] = useState<SiteSelection | null>(null);
  const latestRev = useRef(0), selectedRev = useRef(0), picks = useRef(0), published = useRef(0), host = useRef<HTMLDivElement>(null);

  const page = state?.pages.find((p) => p.path === pagePath) ?? state?.pages[0] ?? null;
  const src = state && state.rev > 0 && page ? previewUrl(makeId, state.rev, page.file) : null;
  const current = state?.versions.find((v) => v.rev === state.rev) ?? null;
  const backTo = state ? stepBackTarget(state) : null, fromCanvas = !!state && canvasSourced(state), pendingEdits = state ? editsSinceBuild(state) : 0;

  const clear = useCallback(() => { setSelection(null); host.current?.focus(); }, []);
  const onPick = useCallback((m: SitePreviewMessage) => (picks.current++, selectedRev.current = latestRev.current, setSelection({ stashId: m.stashId, tag: m.tag, text: m.text, editable: m.editable, href: m.href, alt: m.alt })), []);
  const { run, busy } = site;
  const stepBack = useCallback(() => { if (backTo !== null && !busy) { setSelection(null); void run({ kind: "restore", restoreRev: backTo }); } }, [backTo, busy, run]);
  const onPreviewKey = useCallback((key: SitePreviewKeyMessage["key"]) => {
    if (key === "undo") return stepBack();
    if (key === "Escape") { if (selection) clear(); else if (onClose) onClose(); else host.current?.focus(); }
  }, [stepBack, selection, clear, onClose]);

  const liveRev = state?.rev ?? 0; latestRev.current = liveRev;
  const pageKey = page?.path ?? null, ownCanvas = variant === "panel" ? (state?.canvasId ?? null) : null, ownFrame = variant === "panel" ? (state?.frameId ?? null) : null;
  const entry = useSiteSelectionEntry();
  useEffect(() => { if (published.current && entry?.seq !== published.current) { published.current = 0; setSelection(null); } }, [entry]);
  useEffect(() => {
    if (selection && liveRev !== selectedRev.current) return setSelection(null);
    const surface: SelectionSurface = { surface: "panel", canvasId: ownCanvas, frameId: ownFrame };
    if (selection && liveRev > 0 && pageKey) {
      setSiteSelection({ makeId, rev: liveRev, page: pageKey, stashId: selection.stashId, tag: selection.tag, text: selection.text ?? "" }, surface);
      published.current = getSiteSelectionEntry()?.seq ?? 0;
    } else { clearSiteSelection(published.current); published.current = 0; }
  }, [makeId, liveRev, pageKey, selection, ownCanvas, ownFrame]);
  useEffect(() => () => clearSiteSelection(published.current), []);

  const asks = (choice: "again" | "replace") => (site.confirmFor === choice ? replaceQuestion(site.confirm) : null);
  const build = (choice: "again" | "replace" = "again") => planBlocksBuild && (choice === "replace" || !state?.rev) ? undefined : site.press(state?.rev ?? 0, () => setSelection(null), choice);
  const apply = async (edits: SiteEdit[]) => {
    const pick = picks.current, res = await run({ kind: "edit", edits });
    if (!res || picks.current !== pick) return;
    selectedRev.current = res.version.rev;
    setSelection((s) => {
      if (!s) return s;
      const next = { ...s };
      for (const e of edits) { if (e.op === "text") next.text = e.text; else if (e.name === "href") next.href = e.value; else next.alt = e.value; }
      return next;
    });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); if (site.confirm > 0) site.cancelConfirm(); else if (selection) clear(); else onClose?.(); }
    else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing(e.target)) { e.preventDefault(); e.stopPropagation(); stepBack(); }
  };

  const canShowAll = variant === "page" && wide;
  const shown: DeviceId[] = canShowAll && focus === "all" ? DEVICES.map((d) => d.id) : [canShowAll && focus !== "all" ? focus : device];
  const pickDevice = (id: DeviceId) => (canShowAll ? setFocus(id) : setDevice(id));
  const status = site.pending ? PENDING_LABEL[site.pending as keyof typeof PENDING_LABEL] : state && state.rev > 0 ? `Version ${state.rev}${current ? ` · ${current.note}` : ""}` : state ? "Not built yet" : "";
  const gone = site.query.error instanceof SiteApiError && site.query.error.status === 404;

  return (
    <div onKeyDown={onKeyDown} className="flex min-h-0 flex-col gap-4" data-testid="site-editor">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {variant === "page" ? <h2 className="truncate text-[18px] leading-6 font-medium text-white">{state?.title || title || "Site"}</h2> : <h3 className="text-xs font-medium text-white">Site plan</h3>}
          <p className="text-[13px] leading-4 text-muted-foreground" role="status" aria-live="polite" data-testid="site-status">{status}</p>
        </div>
        {onClose && <button type="button" onClick={onClose} aria-label="Close the site panel" className="rounded-full p-1.5 text-gray-400 transition-colors duration-over hover:bg-white/10 hover:text-white" data-testid="site-panel-close"><X className="size-4" aria-hidden /></button>}
      </div>

      {state && state.rev > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="site-toolbar">
          {state.pages.length > 1 && (
            <div role="group" aria-label="Pages" className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
              {state.pages.map((p) => <button key={p.path} type="button" title={p.title} aria-pressed={page?.path === p.path} onClick={() => (setPagePath(p.path), setSelection(null))} className={cn(pill, "min-w-0 max-w-full")} data-testid={`site-page-${p.path}`}><span className="min-w-0 truncate">{p.title}</span></button>)}
            </div>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button type="button" onClick={stepBack} disabled={backTo === null || site.busy} className={action} aria-keyshortcuts="Meta+Z Control+Z" title="Step back (⌘Z)" data-testid="site-step-back"><Undo2 className="size-4" aria-hidden />Step back</button>
            <button type="button" onClick={() => void build()} disabled={site.busy} className={cn(action, site.confirmFor === "again" && "border-amber-300/60 text-amber-100")} data-testid="site-build">{site.pending === "rebuild" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Blocks className="size-4" aria-hidden />}{asks("again") ?? "Build again"}</button>
            {fromCanvas && <button type="button" onClick={() => void build("replace")} disabled={site.busy || planBlocksBuild} className={cn(action, site.confirmFor === "replace" && "border-amber-300/60 text-amber-100")} data-testid="site-replace">{site.pending === "build-canvas" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Layers className="size-4" aria-hidden />}{asks("replace") ?? "Replace from canvas"}</button>}
            <button type="button" onClick={() => void site.exportSite(state.rev)} disabled={site.busy} className={primary} data-testid="site-export">{site.pending === "export" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <FolderDown className="size-4" aria-hidden />}Export</button>
            {src && <ScopedAnchor href={src} target="_blank" rel="noopener noreferrer" className={action} aria-label="Open the preview in a new tab" data-testid="site-open-preview"><ExternalLink className="size-4" aria-hidden />{variant === "page" ? "Preview" : null}</ScopedAnchor>}
          </div>
        </div>
      )}

      {(site.needsRebuild || site.error) && (
        <div role="alert" className="flex items-start gap-2 rounded-[10px] border border-red-400/30 bg-red-950/40 px-3 py-2 text-[14px] leading-5 text-white" data-testid={site.needsRebuild ? "site-needs-rebuild" : "site-error"}>
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-300" aria-hidden />
          {site.needsRebuild ? (
            <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
              <span className="font-medium">{SITE_NEEDS_REBUILD.message}</span>
              <span className="text-[13px] leading-[18px] text-gray-300">{SITE_NEEDS_REBUILD.detail}</span>
              <button type="button" onClick={() => void site.rebuildStored(() => setSelection(null))} disabled={site.busy} className={cn(primary, "mt-1")} data-testid="site-needs-rebuild-action">{SITE_NEEDS_REBUILD.action}</button>
            </div>
          ) : <span className="min-w-0 flex-1">{site.error}</span>}
          <button type="button" onClick={site.clearError} className="shrink-0 text-[13px] text-gray-300 hover:text-white" data-testid="site-error-dismiss">Dismiss</button>
        </div>
      )}

      {site.query.isPending ? (
        <div className="flex flex-col gap-3" aria-busy="true" aria-label="Loading the site" data-testid="site-loading"><div className="h-6 w-40 animate-pulse rounded-full bg-white/5" /><div className="aspect-[16/10] w-full animate-pulse rounded-2xl bg-white/5" /></div>
      ) : !state ? (
        <div role="alert" className="flex flex-col items-start gap-3 rounded-2xl bg-white/5 p-6" data-testid="site-load-error">
          <p className="text-[16px] leading-[22px] text-white">{gone ? "This site no longer exists." : "The site could not be loaded."}</p>
          {!gone && <button type="button" className={action} onClick={() => void site.query.refetch()} data-testid="site-retry">Try again</button>}
        </div>
      ) : state.rev === 0 ? (
        <div className={cn("flex min-w-0 gap-6", variant === "page" ? "flex-col xl:flex-row" : "flex-col")}>
          <div className="flex min-w-0 flex-1 flex-col items-start gap-4 rounded-2xl border border-dashed border-gray-800 p-6" data-testid="site-empty">
            <h3 className="text-[20px] leading-[26px] font-medium text-white">Nothing built yet</h3>
            <p className="max-w-[52ch] text-[15px] leading-[22px] text-gray-400">Plan the page in the sections list: add sections, drop references from the tray on each one, pick a palette and fonts, then Build. The agent looks at the references and writes the page.</p>
            <p className="max-w-[52ch] text-[15px] leading-[22px] text-gray-400">Or build from this site&apos;s frames on the canvas: each frame becomes one section, top to bottom. Text, images, video and fonts come along.</p>
            <button type="button" onClick={() => void build()} disabled={site.busy || planBlocksBuild} className={action} data-testid="site-build-first">{site.busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Blocks className="size-4" aria-hidden />}Build from frames</button>
          </div>
          <aside className={cn("flex shrink-0 flex-col", variant === "page" && "xl:w-[340px]")} aria-label="Site plan"><SitePlanEditor makeId={makeId} state={state} busy={site.busy} pendingEdits={0} edits={planEdits} /></aside>
        </div>
      ) : (
        <div className={cn("flex min-w-0 gap-6", variant === "page" ? "flex-col xl:flex-row" : "flex-col")}>
          <div ref={host} tabIndex={-1} aria-label="Site preview" className="flex min-w-0 flex-1 flex-col gap-3 rounded-2xl outline-none focus-visible:ring-1 focus-visible:ring-white/30" data-testid="site-preview-host">
            <div role="group" aria-label="Preview width" className="flex flex-wrap items-center gap-1" data-testid="site-device-tabs">
              {canShowAll && <button type="button" aria-pressed={focus === "all"} onClick={() => setFocus("all")} className={pill} data-testid="site-device-tab-all">All devices</button>}
              {DEVICES.map((d) => <button key={d.id} type="button" aria-pressed={shown.length === 1 && shown[0] === d.id} onClick={() => pickDevice(d.id)} className={pill} data-testid={`site-device-tab-${d.id}`}>{d.label}</button>)}
            </div>
            {src && page && <DeviceFrames src={src} pageTitle={page.title} show={shown} selectedId={selection?.stashId ?? null} onSelect={onPick} onKey={onPreviewKey} maxHeight={variant === "panel" ? 460 : shown.length === 1 ? 1200 : 760} />}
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
