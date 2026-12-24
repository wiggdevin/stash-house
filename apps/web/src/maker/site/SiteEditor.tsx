"use client";
import { SITE_NEEDS_REBUILD, SitePreviewKeyMessageSchema, SitePreviewMessageSchema, type SiteEdit, type SitePreviewKeyMessage, type SitePreviewMessage } from "@stash/schema";
import { AlertTriangle, Blocks, Ellipsis, ExternalLink, FolderDown, Layers, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { Popover } from "@/library/Popover";
import { Button, EmptyState, FilterChip, FilterRow, focusRing, IconButton, Row, Surface, Tooltip } from "@/ui";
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
    <div ref={box} className="flex w-full min-w-0 items-start justify-center gap-block" data-testid="site-device-frames">
      {scale > 0 && devices.map((d) => (
        <figure key={d.id} className="m-0 flex shrink-0 flex-col gap-2" data-testid={`site-device-${d.id}`}>
          {devices.length > 1 && <figcaption className="text-xs text-muted-foreground tabular-nums">{d.label} {d.width}</figcaption>}
          <div className="overflow-hidden inner-rim rounded-card bg-surface p-1.5">
            <div className="overflow-hidden rounded-row bg-paper" style={{ width: d.width * scale, height: d.height * scale }}>
              <ScopedIframe ref={(el) => { if (el) frames.current.set(d.id, el); else frames.current.delete(d.id); }} src={src} title={`${d.label} preview: ${pageTitle}`} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={(e) => highlight(e.currentTarget)} className="block origin-top-left border-0" style={{ width: d.width, height: d.height, transform: `scale(${scale})` }} data-testid={`site-preview-${d.id}`} />
            </div>
          </div>
        </figure>
      ))}
    </div>
  );
}

export { contentRev, editsSinceBuild, stepBackTarget };
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
const PENDING_LABEL = { "build-canvas": "Building from frames…", rebuild: "Rebuilding…", edit: "Saving the change…", restore: "Stepping back…", export: "Exporting…" } as const;

export function SiteEditor({ makeId, variant, onClose, title }: { makeId: string; variant: "panel" | "page"; onClose?: () => void; title?: string }) {
  const site = useSite(makeId), planEdits = usePlan(makeId), planBlocksBuild = planEdits.saving || !!planEdits.saveError;
  const state = site.state, wide = useMedia("(min-width: 1280px)");
  const [pagePath, setPagePath] = useState("index"), [device, setDevice] = useState<DeviceId>("desktop");
  const [focus, setFocus] = useState<DeviceId | "all">("all"), [selection, setSelection] = useState<SiteSelection | null>(null);
  const latestRev = useRef(0), selectedRev = useRef(0), picks = useRef(0), published = useRef(0), host = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false), more = useRef<HTMLButtonElement>(null), rows = useRef<HTMLDivElement>(null), menuBox = useRef<HTMLDivElement>(null);
  useEffect(() => { if (menu) rows.current?.querySelector<HTMLElement>("button:enabled, a[href]")?.focus({ preventScroll: true }); }, [menu]);

  const page = state?.pages.find((p) => p.path === pagePath) ?? state?.pages[0] ?? null;
  const src = state && state.rev > 0 && page ? previewUrl(makeId, state.rev, page.file) : null;
  const current = state?.versions.find((v) => v.rev === state.rev) ?? null;
  const backTo = state ? stepBackTarget(state) : null, fromCanvas = !!state && canvasSourced(state), pendingEdits = state ? editsSinceBuild(state) : 0;

  const clear = useCallback(() => { setSelection(null); host.current?.focus(); }, []);
  const { run, busy, cancelConfirm } = site;
  const dismissMenu = useCallback(() => { cancelConfirm(); setMenu(false); }, [cancelConfirm]);
  const onPick = useCallback((m: SitePreviewMessage) => (dismissMenu(), picks.current++, selectedRev.current = latestRev.current, setSelection({ stashId: m.stashId, tag: m.tag, text: m.text, editable: m.editable, href: m.href, alt: m.alt })), [dismissMenu]);
  const closeMenu = useCallback(() => { dismissMenu(); more.current?.focus({ preventScroll: true }); }, [dismissMenu]);
  useEffect(() => {
    if (!menu) return;
    // The canvas panel stops pointer events on their way up, so Popover never hears a press beside the menu there.
    const onDown = (e: PointerEvent) => { if (!menuBox.current?.contains(e.target as Node)) dismissMenu(); };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [menu, dismissMenu]);
  const stepBack = useCallback(() => { if (backTo !== null && !busy) { if (menu) closeMenu(); setSelection(null); void run({ kind: "restore", restoreRev: backTo }); } }, [backTo, busy, run, menu, closeMenu]);
  const onPreviewKey = useCallback((key: SitePreviewKeyMessage["key"]) => {
    if (key === "undo") return stepBack();
    if (key === "Escape") { if (menu) closeMenu(); else if (selection) clear(); else if (onClose) onClose(); else host.current?.focus(); }
  }, [stepBack, menu, closeMenu, selection, clear, onClose]);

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
  const build = (choice: "again" | "replace" = "again") => planBlocksBuild && (choice === "replace" || !state?.rev) ? undefined : site.press(state?.rev ?? 0, () => (closeMenu(), setSelection(null)), choice);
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
    <div onKeyDown={onKeyDown} className="flex min-h-0 flex-col gap-stack" data-testid="site-editor">
      <div className="flex items-start justify-between gap-stack">
        <div className="min-w-0">
          {variant === "page" ? <h2 className="truncate text-xl font-medium text-foreground">{state?.title || title || "Site"}</h2> : <h3 className="text-sm2 font-medium text-foreground">Site plan</h3>}
          <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="site-status">{status}</p>
        </div>
        {onClose && <IconButton label="Close the site panel" icon={X} onClick={onClose} data-testid="site-panel-close" />}
      </div>

      {state && state.rev > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="site-toolbar">
          {state.pages.length > 1 && (
            <div className={cn("flex min-w-0 flex-1", variant === "panel" ? "basis-full" : "max-sm:basis-full")}><FilterRow label="Pages">
              {state.pages.map((p) => (
                <Tooltip key={p.path} label={p.title}>
                  <FilterChip selected={page?.path === p.path} onClick={() => (setPagePath(p.path), setSelection(null))} className="max-w-60" data-testid={`site-page-${p.path}`}><span className="min-w-0 truncate">{p.title}</span></FilterChip>
                </Tooltip>
              ))}
            </FilterRow></div>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <IconButton label="Step back" icon={Undo2} shortcut="Meta+Z" aria-keyshortcuts="Meta+Z Control+Z" onClick={stepBack} disabled={backTo === null || site.busy} data-testid="site-step-back" />
            <Button size="sm" icon={FolderDown} busy={site.pending === "export"} disabled={site.busy && site.pending !== "export"} onClick={() => void site.exportSite(state.rev)} data-testid="site-export">Export</Button>
            <div ref={menuBox} className="relative flex" onBlur={(e) => { if (menu && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) dismissMenu(); }}>
              <IconButton ref={more} label="More" icon={Ellipsis} aria-haspopup="dialog" aria-expanded={menu} onClick={() => (menu ? closeMenu() : setMenu(true))} data-testid="site-more" />
              <Popover open={menu} trigger={more} onClose={closeMenu} label="Site actions" testId="site-more-menu" className="w-64 rounded-card border-0 bg-raised inner-rim">
                <div ref={rows}>
                  <Row onClick={() => void build()} disabled={site.busy} className={cn(site.confirmFor === "again" && "text-foreground")} data-testid="site-build">
                    {site.confirmFor === "again" ? <AlertTriangle className="size-4 shrink-0" aria-hidden /> : <Blocks className="size-4 shrink-0" aria-hidden />}{asks("again") ?? "Build again"}
                  </Row>
                  {fromCanvas && <Row onClick={() => void build("replace")} disabled={site.busy || planBlocksBuild} className={cn(site.confirmFor === "replace" && "text-foreground")} data-testid="site-replace">
                    {site.confirmFor === "replace" ? <AlertTriangle className="size-4 shrink-0" aria-hidden /> : <Layers className="size-4 shrink-0" aria-hidden />}{asks("replace") ?? "Replace from canvas"}
                  </Row>}
                  {src && <Row href={src} target="_blank" rel="noopener noreferrer" onClick={closeMenu} data-testid="site-open-preview">
                    <ExternalLink className="size-4 shrink-0" aria-hidden /><span>Open preview<span className="sr-only"> in a new tab</span></span>
                  </Row>}
                </div>
              </Popover>
            </div>
          </div>
        </div>
      )}

      {(site.needsRebuild || site.error) && (
        <Surface variant="raised" role="alert" className="flex items-start gap-stack p-stack text-sm" data-testid={site.needsRebuild ? "site-needs-rebuild" : "site-error"}>
          <AlertTriangle className="mt-2 size-4 shrink-0 text-destructive" aria-hidden />
          {site.needsRebuild ? (
            <div className="flex min-w-0 flex-1 flex-col items-start gap-1 py-1.5">
              <span className="font-medium">{SITE_NEEDS_REBUILD.message}</span>
              <span className="text-muted-foreground">{SITE_NEEDS_REBUILD.detail}</span>
              <Button size="sm" onClick={() => void site.rebuildStored(() => setSelection(null))} disabled={site.busy} className="mt-1" data-testid="site-needs-rebuild-action">{SITE_NEEDS_REBUILD.action}</Button>
            </div>
          ) : <span className="min-w-0 flex-1 py-1.5 break-words">{site.error}</span>}
          <IconButton label="Dismiss" icon={X} onClick={site.clearError} data-testid="site-error-dismiss" />
        </Surface>
      )}

      {site.query.isPending ? (
        <div className="flex flex-col gap-stack motion-safe:animate-pulse" aria-busy="true" aria-label="Loading the site" data-testid="site-loading"><div className="h-6 w-40 rounded-control bg-raised" /><div className="aspect-video w-full rounded-card bg-raised" /></div>
      ) : !state ? (
        <Surface role="alert" className="flex flex-col items-start gap-stack" data-testid="site-load-error">
          <p className="text-sm2">{gone ? "This site no longer exists." : "The site could not be loaded."}</p>
          {!gone && <Button variant="secondary" size="sm" onClick={() => void site.query.refetch()} data-testid="site-retry">Try again</Button>}
        </Surface>
      ) : state.rev === 0 ? (
        <div className={cn("flex min-w-0 flex-col gap-block", variant === "page" && "xl:flex-row")}>
          <div className="min-w-0 flex-1" data-testid="site-empty">
            <EmptyState action={<Button variant="secondary" size="sm" icon={Blocks} busy={site.pending === "build-canvas"} disabled={(site.busy && site.pending !== "build-canvas") || planBlocksBuild} onClick={() => void build()} data-testid="site-build-first">Build from frames</Button>}>
              <h3 className="text-xl font-medium text-foreground">Nothing built yet</h3>
              <p>Plan sections, or build from this site&apos;s frames on the canvas.</p>
            </EmptyState>
          </div>
          <aside className={cn("flex shrink-0 flex-col", variant === "page" && "xl:w-85")} aria-label="Site plan"><SitePlanEditor makeId={makeId} state={state} busy={site.busy} pendingEdits={0} edits={planEdits} /></aside>
        </div>
      ) : (
        <div className={cn("flex min-w-0 flex-col gap-block", variant === "page" && "xl:flex-row")}>
          <div ref={host} tabIndex={-1} aria-label="Site preview" className={cn("flex min-w-0 flex-1 flex-col gap-stack rounded-card", focusRing)} data-testid="site-preview-host">
            <div className="flex min-w-0" data-testid="site-device-tabs">
              <FilterRow label="Preview width">
                {canShowAll && <FilterChip selected={focus === "all"} onClick={() => setFocus("all")} data-testid="site-device-tab-all">All devices</FilterChip>}
                {DEVICES.map((d) => <FilterChip key={d.id} selected={shown.length === 1 && shown[0] === d.id} onClick={() => pickDevice(d.id)} data-testid={`site-device-tab-${d.id}`}>{d.label}</FilterChip>)}
              </FilterRow>
            </div>
            {src && page && <DeviceFrames src={src} pageTitle={page.title} show={shown} selectedId={selection?.stashId ?? null} onSelect={onPick} onKey={onPreviewKey} maxHeight={variant === "panel" ? 460 : shown.length === 1 ? 1200 : 760} />}
          </div>
          <aside className={cn("flex shrink-0 flex-col gap-block", variant === "page" && "xl:w-85")} aria-label="Site editing">
            {selection ? <Inspector key={selection.stashId} selection={selection} page={page?.path ?? "index"} busy={site.busy} applying={site.pending === "edit"} onApply={(edits) => void apply(edits)} onClear={clear} /> : <OutlineList src={src} onSelect={(sel) => (picks.current++, selectedRev.current = latestRev.current, setSelection(sel))} />}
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
