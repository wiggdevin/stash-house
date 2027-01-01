"use client";
import { SITE_NEEDS_REBUILD, SitePreviewKeyMessageSchema, SitePreviewMessageSchema, SitePreviewRegionMessageSchema, type SiteEdit, type SitePreviewKeyMessage, type SitePreviewMessage, type SitePreviewRegionMessage } from "@stash/schema";
import { AlertTriangle, Blocks, ChevronDown, Columns3, Ellipsis, ExternalLink, FolderDown, Layers, Maximize2, MessageSquare, Monitor, SlidersHorizontal, Smartphone, Tablet, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import Link from "@/lib/auth/scoped-link";
import { ScopedIframe } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { Popover } from "@/library/Popover";
import { Button, control, EmptyState, FilterChip, FilterRow, focusRing, IconButton, Row, Surface, Tooltip } from "@/ui";
import { useResizeWidth } from "../clip/ui";
import { previewUrl, SiteApiError } from "./client";
import { setFramePage, useFramePage } from "./frame-view";
import { Inspector } from "./Inspector";
import type { SiteSelection } from "./outline";
import { useMedia } from "./overlay";
import { clearSiteSelection, getSiteSelectionEntry, setSiteSelection, useSiteSelectionEntry, type SelectionSurface } from "./selection-store";
import { buildSiteSelectionContext, SiteChat, type SiteDeviceId, type SitePickedTarget } from "./SiteChat";
import { SitePlanEditor } from "./SitePlanner";
import { BuildNotes, ExportCard, OutlineList, VersionList } from "./SiteSide";
import { usePlan } from "./usePlan";
import { useSite } from "./useSite";
import { canvasSourced, contentRev, editsSinceBuild, replaceQuestion, stepBackTarget } from "./versions";

const DEVICES = [
  { id: "desktop", label: "Desktop", width: 1440, height: 900, icon: Monitor },
  { id: "tablet", label: "Tablet", width: 820, height: 1180, icon: Tablet },
  { id: "phone", label: "Phone", width: 390, height: 844, icon: Smartphone },
] as const;
type DeviceId = SiteDeviceId;

function DeviceFrames({ src, pageTitle, show, selectedId, regionDevice, onSelect, onRegion, onKey, maxHeight }: {
  src: string; pageTitle: string; show: readonly DeviceId[]; selectedId: string | null; regionDevice: DeviceId | null;
  onSelect: (device: DeviceId, msg: SitePreviewMessage) => void;
  onRegion?: (device: DeviceId, msg: SitePreviewRegionMessage) => void;
  onKey?: (key: SitePreviewKeyMessage["key"]) => void; maxHeight?: number;
}) {
  const box = useRef<HTMLDivElement>(null), frames = useRef(new Map<DeviceId, HTMLIFrameElement>()), width = useResizeWidth(box);
  const devices = DEVICES.filter((d) => show.includes(d.id)), pixels = devices.reduce((n, d) => n + d.width, 0), fixed = 24 * (devices.length - 1) + 12 * devices.length;
  const scale = width > fixed ? Math.min(1, (width - fixed) / pixels, maxHeight ? maxHeight / Math.max(...devices.map((d) => d.height)) : 1) : 0;
  const highlight = useCallback((id: DeviceId, frame: HTMLIFrameElement | null | undefined) => {
    if (regionDevice === id && !selectedId) return;
    frame?.contentWindow?.postMessage({ type: "stash-site-highlight", stashId: selectedId }, "*");
  }, [regionDevice, selectedId]);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      let sourceDevice: DeviceId | null = null;
      for (const [id, f] of frames.current.entries()) {
        if (f.contentWindow !== null && e.source === f.contentWindow) { sourceDevice = id; break; }
      }
      if (!sourceDevice) return;
      const msg = SitePreviewMessageSchema.safeParse(e.data);
      if (msg.success) return onSelect(sourceDevice, msg.data);
      const reg = SitePreviewRegionMessageSchema.safeParse(e.data);
      if (reg.success) return onRegion?.(sourceDevice, reg.data);
      const key = SitePreviewKeyMessageSchema.safeParse(e.data);
      if (key.success) onKey?.(key.data.key);
    };
    window.addEventListener("message", onMessage); return () => window.removeEventListener("message", onMessage);
  }, [onSelect, onRegion, onKey]);
  useEffect(() => { for (const [id, f] of frames.current.entries()) highlight(id, f); }, [highlight]);
  return (
    <div ref={box} className="flex w-full min-w-0 items-start justify-center gap-block" data-testid="site-device-frames">
      {scale > 0 && devices.map((d) => (
        <figure key={d.id} className="m-0 flex shrink-0 flex-col gap-2" data-testid={`site-device-${d.id}`}>
          {devices.length > 1 && (
            <figcaption className="flex items-center justify-between px-1 text-xs text-muted-foreground tabular-nums">
              <span>{d.label}</span>
              <span>{d.width}px</span>
            </figcaption>
          )}
          <div className="overflow-hidden inner-rim rounded-card bg-surface p-1.5">
            <div className="overflow-hidden rounded-row bg-paper" style={{ width: d.width * scale, height: d.height * scale }}>
              <ScopedIframe key={src} ref={(el) => { if (el) frames.current.set(d.id, el); else frames.current.delete(d.id); }} src={src} title={`${d.label} preview: ${pageTitle}`} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={(e) => highlight(d.id, e.currentTarget)} className="block origin-top-left border-0" style={{ width: d.width, height: d.height, transform: `scale(${scale})` }} data-testid={`site-preview-${d.id}`} />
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

export function SiteEditor({ makeId, variant, onClose, title, back, workspaceHref, hideHeader = false }: { makeId: string; variant: "panel" | "page"; onClose?: () => void; title?: string; back?: ReactNode; workspaceHref?: string; hideHeader?: boolean }) {
  const site = useSite(makeId), planEdits = usePlan(makeId), planBlocksBuild = planEdits.saving || !!planEdits.saveError;
  const { agent } = useAgentCapabilities();
  const state = site.state, wide = useMedia("(min-width: 1280px)");
  const [pagePath, setPagePath] = useState("index"), [device, setDevice] = useState<DeviceId>("desktop");
  const [focus, setFocus] = useState<DeviceId | "all">("all"), [selection, setSelection] = useState<SiteSelection | null>(null);
  const [picked, setPicked] = useState<SitePickedTarget | null>(null);
  const [sideTab, setSideTab] = useState<"chat" | "details">(() => (agent ? "chat" : "details"));
  const panelUid = useId();
  const chatTabId = `${panelUid}-tab-chat`, detailsTabId = `${panelUid}-tab-details`;
  const chatPanelId = `${panelUid}-panel-chat`, detailsPanelId = `${panelUid}-panel-details`;
  const chatTabRef = useRef<HTMLButtonElement>(null), detailsTabRef = useRef<HTMLButtonElement>(null);
  const latestRev = useRef(0), selectedRev = useRef(0), picks = useRef(0), published = useRef(0), host = useRef<HTMLDivElement>(null), chatInput = useRef<HTMLTextAreaElement>(null);
  const [menu, setMenu] = useState(false), more = useRef<HTMLButtonElement>(null), rows = useRef<HTMLDivElement>(null), menuBox = useRef<HTMLDivElement>(null);
  useEffect(() => { if (menu) rows.current?.querySelector<HTMLElement>("button:enabled, a[href]")?.focus({ preventScroll: true }); }, [menu]);
  useEffect(() => { if (!agent && sideTab === "chat") setSideTab("details"); }, [agent, sideTab]);

  const framePagePath = useFramePage(state?.frameId ?? "");
  const activePagePath = variant === "panel" && state?.frameId ? framePagePath : pagePath;
  const page = state?.pages.find((p) => p.path === activePagePath) ?? state?.pages[0] ?? null;
  const src = state && state.rev > 0 && page ? previewUrl(makeId, state.rev, page.file) : null;
  const current = state?.versions.find((v) => v.rev === state.rev) ?? null;
  const backTo = state ? stepBackTarget(state) : null, fromCanvas = !!state && canvasSourced(state), pendingEdits = state ? editsSinceBuild(state) : 0;

  const clearPickSilent = useCallback(() => { setSelection(null); setPicked(null); }, []);
  const clear = useCallback(() => { setSelection(null); setPicked(null); host.current?.focus(); }, []);
  const { run, busy, cancelConfirm } = site;
  const dismissMenu = useCallback(() => { cancelConfirm(); setMenu(false); }, [cancelConfirm]);
  const onPick = useCallback((dev: DeviceId, m: SitePreviewMessage) => {
    dismissMenu();
    picks.current++;
    selectedRev.current = latestRev.current;
    const next: SiteSelection = { stashId: m.stashId, tag: m.tag, text: m.text, editable: m.editable, href: m.href, alt: m.alt, section: m.section ?? null, shared: m.shared ?? null };
    setSelection(next);
    setPicked({ kind: "element", device: dev, selection: next });
    if (variant === "page" && agent) chatInput.current?.focus({ preventScroll: true });
  }, [agent, dismissMenu, variant]);
  const onRegion = useCallback((dev: DeviceId, m: SitePreviewRegionMessage) => {
    dismissMenu();
    picks.current++;
    selectedRev.current = latestRev.current;
    setSelection(null);
    setPicked({ kind: "region", device: dev, region: m });
    if (variant === "page" && agent) chatInput.current?.focus({ preventScroll: true });
  }, [agent, dismissMenu, variant]);
  const closeMenu = useCallback(() => { dismissMenu(); more.current?.focus({ preventScroll: true }); }, [dismissMenu]);
  useEffect(() => {
    if (!menu) return;
    // The canvas panel stops pointer events on their way up, so Popover never hears a press beside the menu there.
    const onDown = (e: PointerEvent) => { if (!menuBox.current?.contains(e.target as Node)) dismissMenu(); };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [menu, dismissMenu]);
  const stepBack = useCallback(() => { if (backTo !== null && !busy) { if (menu) closeMenu(); setSelection(null); setPicked(null); void run({ kind: "restore", restoreRev: backTo }); } }, [backTo, busy, run, menu, closeMenu]);
  const onPreviewKey = useCallback((key: SitePreviewKeyMessage["key"]) => {
    if (key === "undo") return stepBack();
    if (key === "Escape") { if (menu) closeMenu(); else if (selection || picked) clear(); else if (onClose) onClose(); else host.current?.focus(); }
  }, [stepBack, menu, closeMenu, selection, picked, clear, onClose]);

  const liveRev = state?.rev ?? 0; latestRev.current = liveRev;
  const pageKey = page?.path ?? null, ownCanvas = variant === "panel" ? (state?.canvasId ?? null) : null, ownFrame = variant === "panel" ? (state?.frameId ?? null) : null;
  const entry = useSiteSelectionEntry();
  useEffect(() => { if (published.current && entry?.seq !== published.current) { published.current = 0; setSelection(null); setPicked(null); } }, [entry]);
  useEffect(() => {
    if ((selection || picked) && liveRev !== selectedRev.current) { setSelection(null); setPicked(null); return; }
    const surface: SelectionSurface = { surface: "panel", canvasId: ownCanvas, frameId: ownFrame };
    if (picked && liveRev > 0 && pageKey) {
      const ctx = buildSiteSelectionContext(makeId, liveRev, pageKey, picked);
      const where = picked.kind === "element"
        ? { section: picked.selection.section ?? null, shared: picked.selection.shared ?? null }
        : { section: picked.region.sections[0] ?? null, shared: picked.region.shared?.[0] ?? null };
      setSiteSelection(ctx, surface, where);
      published.current = getSiteSelectionEntry()?.seq ?? 0;
    } else if (selection && liveRev > 0 && pageKey) {
      setSiteSelection({ makeId, rev: liveRev, page: pageKey, stashId: selection.stashId, tag: selection.tag, text: selection.text ?? "" }, surface);
      published.current = getSiteSelectionEntry()?.seq ?? 0;
    } else { clearSiteSelection(published.current); published.current = 0; }
  }, [makeId, liveRev, pageKey, selection, picked, ownCanvas, ownFrame]);
  useEffect(() => () => clearSiteSelection(published.current), []);

  const asks = (choice: "again" | "replace") => (site.confirmFor === choice ? replaceQuestion(site.confirm) : null);
  const build = (choice: "again" | "replace" = "again") => planBlocksBuild && (choice === "replace" || !state?.rev) ? undefined : site.press(state?.rev ?? 0, () => (closeMenu(), setSelection(null), setPicked(null)), choice);
  const apply = async (edits: SiteEdit[]) => {
    const pickSeq = picks.current, res = await run({ kind: "edit", edits });
    if (!res || picks.current !== pickSeq) return;
    selectedRev.current = res.version.rev;
    const applyTo = (s: SiteSelection) => {
      const next = { ...s };
      for (const e of edits) { if (e.op === "text") next.text = e.text; else if (e.name === "href") next.href = e.value; else next.alt = e.value; }
      return next;
    };
    setSelection((s) => (s ? applyTo(s) : s));
    setPicked((p) => (p && p.kind === "element" ? { ...p, selection: applyTo(p.selection) } : p));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); if (site.confirm > 0) site.cancelConfirm(); else if (selection || picked) clear(); else onClose?.(); }
    else if (variant === "page" && (e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing(e.target)) { e.preventDefault(); e.stopPropagation(); stepBack(); }
  };

  const canShowAll = variant === "page" && wide;
  const shown: DeviceId[] = canShowAll && focus === "all" ? DEVICES.map((d) => d.id) : [canShowAll && focus !== "all" ? focus : device];
  const pickDevice = (id: DeviceId) => (canShowAll ? setFocus(id) : setDevice(id));
  const status = site.pending ? PENDING_LABEL[site.pending as keyof typeof PENDING_LABEL] : state && state.rev > 0 ? `Version ${state.rev}${current ? ` · ${current.note}` : ""}` : state ? "Not built yet" : "";
  const gone = site.query.error instanceof SiteApiError && site.query.error.status === 404;

  const isPage = variant === "page";
  const pageTitle = state?.title || title || "Site";

  const pagesRow = state && state.rev > 0 && state.pages.length > 1 ? (
    <div className={cn("flex min-w-0", isPage ? "w-full justify-center" : "flex-1 basis-full")}>
      <FilterRow label="Pages">
        {state.pages.map((p) => (
          <Tooltip key={p.path} label={p.title}>
            <FilterChip
              selected={page?.path === p.path}
              onClick={() => {
                if (!isPage && state.frameId) {
                  setFramePage(state.frameId, p.path);
                  const cur = getSiteSelectionEntry();
                  if (cur?.owner.surface === "canvas" && cur.owner.frameId === state.frameId) clearSiteSelection(cur.seq);
                } else {
                  setPagePath(p.path);
                }
                setSelection(null);
                setPicked(null);
              }}
              className="max-w-60"
              data-testid={`site-page-${p.path}`}
            >
              <span className="min-w-0 truncate">{p.title}</span>
            </FilterChip>
          </Tooltip>
        ))}
      </FilterRow>
    </div>
  ) : null;

  const actionControls = state && state.rev > 0 ? (
    <div className={cn("flex shrink-0 items-center gap-1", !isPage && "ml-auto")}>
      {!isPage && workspaceHref && (
        <Link href={workspaceHref} className={cn(control("secondary", "sm"), "whitespace-nowrap")} data-testid="site-open-workspace">
          <Maximize2 className="size-3.5 shrink-0" aria-hidden />Open workspace
        </Link>
      )}
      <IconButton label="Step back" icon={Undo2} shortcut={isPage ? "Meta+Z" : undefined} aria-keyshortcuts={isPage ? "Meta+Z Control+Z" : undefined} onClick={stepBack} disabled={backTo === null || site.busy} data-testid="site-step-back" />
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
  ) : null;

  const pageDeviceTabs = state && state.rev > 0 ? (
    <div role="group" aria-label="Preview width" className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-control bg-surface p-1 inner-rim" data-testid="site-device-tabs">
      {canShowAll && (
        <Button size="sm" variant={focus === "all" ? "primary" : "quiet"} icon={Columns3} aria-pressed={focus === "all"} onClick={() => setFocus("all")} className="whitespace-nowrap" data-testid="site-device-tab-all">All devices</Button>
      )}
      {DEVICES.map((d) => {
        const selected = shown.length === 1 && shown[0] === d.id;
        return (
          <Button key={d.id} size="sm" variant={selected ? "primary" : "quiet"} icon={d.icon} aria-pressed={selected} onClick={() => pickDevice(d.id)} className="whitespace-nowrap" data-testid={`site-device-tab-${d.id}`}>{d.label}</Button>
        );
      })}
    </div>
  ) : null;

  const alerts = (site.needsRebuild || site.error) ? (
    <Surface variant="raised" role="alert" className="flex items-start gap-stack p-stack text-sm" data-testid={site.needsRebuild ? "site-needs-rebuild" : "site-error"}>
      <AlertTriangle className="mt-2 size-4 shrink-0 text-destructive" aria-hidden />
      {site.needsRebuild ? (
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1 py-1.5">
          <span className="font-medium">{SITE_NEEDS_REBUILD.message}</span>
          <span className="text-muted-foreground">{SITE_NEEDS_REBUILD.detail}</span>
          <Button size="sm" onClick={() => void site.rebuildStored(() => (setSelection(null), setPicked(null)))} disabled={site.busy} className="mt-1" data-testid="site-needs-rebuild-action">{SITE_NEEDS_REBUILD.action}</Button>
        </div>
      ) : <span className="min-w-0 flex-1 py-1.5 break-words">{site.error}</span>}
      <IconButton label="Dismiss" icon={X} onClick={site.clearError} data-testid="site-error-dismiss" />
    </Surface>
  ) : null;

  const regionDevice = picked?.kind === "region" ? picked.device : null;

  if (isPage) {
    return (
      <div onKeyDown={onKeyDown} className="flex min-h-dvh flex-col xl:h-dvh xl:overflow-hidden" data-testid="site-editor">
        <header className="sticky top-0 z-20 shrink-0 border-b border-border bg-page/90 px-4 py-2 backdrop-blur-md sm:px-5" data-testid="site-workspace-header">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
            <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2.5">
              {back}
              {back && <span aria-hidden className="h-4 w-px shrink-0 bg-border" />}
              <div className="min-w-0">
                <h1 className="truncate text-sm2 font-medium leading-tight text-foreground">{pageTitle}</h1>
                <p className="truncate text-xs leading-tight text-muted-foreground" role="status" aria-live="polite" data-testid="site-status">{status}</p>
              </div>
            </div>
            {pageDeviceTabs && (
              <div className="col-span-2 row-start-2 flex max-w-full justify-center lg:col-span-1 lg:col-start-2 lg:row-start-1">
                {pageDeviceTabs}
              </div>
            )}
            {actionControls && (
              <div className="col-start-2 row-start-1 flex items-center justify-end lg:col-start-3" data-testid="site-toolbar">
                {actionControls}
              </div>
            )}
          </div>
          {pagesRow && <div className="mt-2 border-t border-border pt-1.5">{pagesRow}</div>}
        </header>

        {site.query.isPending ? (
          <div className="flex flex-1 flex-col gap-stack px-4 pt-3 pb-10 motion-safe:animate-pulse sm:px-5" aria-busy="true" aria-label="Loading the site" data-testid="site-loading">
            <div className="h-6 w-40 rounded-control bg-raised" />
            <div className="aspect-video w-full rounded-card bg-raised" />
          </div>
        ) : !state ? (
          <div className="px-4 pt-3 pb-10 sm:px-5">
            {alerts}
            <Surface role="alert" className="flex flex-col items-start gap-stack" data-testid="site-load-error">
              <p className="text-sm2">{gone ? "This site no longer exists." : "The site could not be loaded."}</p>
              {!gone && <Button variant="secondary" size="sm" onClick={() => void site.query.refetch()} data-testid="site-retry">Try again</Button>}
            </Surface>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-stack px-4 pt-3 pb-10 sm:px-5 xl:overflow-y-auto xl:overscroll-contain">
              {alerts}
              <ExportCard result={site.lastExport} scroll={state.spec?.mode === "scroll"} />
              {state.rev === 0 ? (
                <div className="min-w-0 flex-1" data-testid="site-empty">
                  <EmptyState action={<Button variant="secondary" size="sm" icon={Blocks} busy={site.pending === "build-canvas"} disabled={(site.busy && site.pending !== "build-canvas") || planBlocksBuild} onClick={() => void build()} data-testid="site-build-first">Build from frames</Button>}>
                    <h3 className="text-xl font-medium text-foreground">Nothing built yet</h3>
                    <p>Plan sections, or build from this site&apos;s frames on the canvas.</p>
                  </EmptyState>
                </div>
              ) : (
                <div ref={host} tabIndex={-1} aria-label="Site preview" className={cn("flex min-w-0 flex-1 flex-col rounded-card", focusRing)} data-testid="site-preview-host">
                  {src && page && (
                    <DeviceFrames
                      src={src}
                      pageTitle={page.title}
                      show={shown}
                      selectedId={selection?.stashId ?? null}
                      regionDevice={regionDevice}
                      onSelect={onPick}
                      onRegion={onRegion}
                      onKey={onPreviewKey}
                      maxHeight={shown.length === 1 ? 1200 : 760}
                    />
                  )}
                </div>
              )}
            </div>

            <aside className="flex min-h-96 shrink-0 flex-col border-t border-border bg-surface xl:min-h-0 xl:w-96 xl:border-t-0 xl:border-l" aria-label={sideTab === "chat" ? "Site chat" : "Site details"}>
              {agent && (
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
                  <div
                    role="tablist"
                    aria-label="Workspace panel"
                    className="inline-flex items-center gap-0.5 rounded-control bg-page p-0.5 inner-rim"
                    onKeyDown={(e) => {
                      const next =
                        e.key === "ArrowRight" || e.key === "ArrowLeft"
                          ? sideTab === "chat" ? "details" : "chat"
                          : e.key === "Home"
                            ? "chat"
                            : e.key === "End"
                              ? "details"
                              : null;
                      if (!next) return;
                      e.preventDefault();
                      setSideTab(next);
                      (next === "chat" ? chatTabRef : detailsTabRef).current?.focus();
                    }}
                  >
                    <Button
                      ref={chatTabRef}
                      id={chatTabId}
                      size="sm"
                      role="tab"
                      tabIndex={sideTab === "chat" ? 0 : -1}
                      aria-selected={sideTab === "chat"}
                      aria-controls={chatPanelId}
                      variant={sideTab === "chat" ? "primary" : "quiet"}
                      icon={MessageSquare}
                      onClick={() => setSideTab("chat")}
                      data-testid="site-side-tab-chat"
                    >
                      Chat
                    </Button>
                    <Button
                      ref={detailsTabRef}
                      id={detailsTabId}
                      size="sm"
                      role="tab"
                      tabIndex={sideTab === "details" ? 0 : -1}
                      aria-selected={sideTab === "details"}
                      aria-controls={detailsPanelId}
                      variant={sideTab === "details" ? "primary" : "quiet"}
                      icon={SlidersHorizontal}
                      onClick={() => setSideTab("details")}
                      data-testid="site-side-tab-details"
                    >
                      Details
                    </Button>
                  </div>
                </div>
              )}

              {agent && (
                <div
                  role="tabpanel"
                  id={chatPanelId}
                  aria-labelledby={chatTabId}
                  hidden={sideTab !== "chat"}
                  className={cn("min-h-0 flex-1 flex-col", sideTab === "chat" ? "flex" : "hidden")}
                >
                  <SiteChat
                    makeId={makeId}
                    state={state}
                    page={page}
                    pick={picked}
                    onClearPick={clearPickSilent}
                    onApplyEdit={apply}
                    siteBusy={site.busy}
                    applyingEdit={site.pending === "edit"}
                    inputRef={chatInput}
                  />
                </div>
              )}

              <div
                role={agent ? "tabpanel" : undefined}
                id={agent ? detailsPanelId : undefined}
                aria-labelledby={agent ? detailsTabId : undefined}
                hidden={agent && sideTab !== "details"}
                className={cn("min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain p-4", !agent || sideTab === "details" ? "flex" : "hidden")}
                data-testid="site-details-panel"
              >
                {(!agent || sideTab === "details") && (
                  <>
                    {state.rev > 0 && (
                      selection ? (
                        <Inspector
                          key={selection.stashId}
                          selection={selection}
                          page={page?.path ?? "index"}
                          busy={site.busy}
                          applying={site.pending === "edit"}
                          onApply={(edits) => void apply(edits)}
                          onClear={clear}
                        />
                      ) : (
                        <OutlineList
                          src={src}
                          onSelect={(sel) => {
                            picks.current++;
                            selectedRev.current = latestRev.current;
                            setSelection(sel);
                            setPicked({ kind: "element", device: shown[0] ?? "desktop", selection: sel });
                          }}
                        />
                      )
                    )}
                    <SitePlanEditor makeId={makeId} state={state} busy={site.busy} pendingEdits={state.rev > 0 ? pendingEdits : 0} canvasPick={false} edits={planEdits} />
                    {state.rev > 0 && <BuildNotes version={current} />}
                    {state.rev > 0 && <VersionList versions={state.versions} current={state.rev} busy={site.busy} onRestore={(rev) => (setSelection(null), setPicked(null), void run({ kind: "restore", restoreRev: rev }))} />}
                  </>
                )}
              </div>
            </aside>
          </div>
        )}
      </div>
    );
  }

  return (
    <div onKeyDown={onKeyDown} className="flex min-h-0 flex-col gap-3" data-testid="site-editor">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          {!hideHeader && <h3 className="text-sm2 font-medium text-foreground">Site</h3>}
          <p className="truncate text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="site-status">{status}</p>
        </div>
        {!hideHeader && onClose && <IconButton label="Close the site panel" icon={X} onClick={onClose} data-testid="site-panel-close" />}
      </div>

      {state && state.rev > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="site-toolbar">
          {pagesRow}
          {actionControls}
        </div>
      )}

      {alerts}

      {site.query.isPending ? (
        <div className="flex flex-col gap-stack motion-safe:animate-pulse" aria-busy="true" aria-label="Loading the site" data-testid="site-loading"><div className="h-6 w-40 rounded-control bg-raised" /><div className="h-24 w-full rounded-card bg-raised" /></div>
      ) : !state ? (
        <Surface role="alert" className="flex flex-col items-start gap-stack" data-testid="site-load-error">
          <p className="text-sm2">{gone ? "This site no longer exists." : "The site could not be loaded."}</p>
          {!gone && <Button variant="secondary" size="sm" onClick={() => void site.query.refetch()} data-testid="site-retry">Try again</Button>}
        </Surface>
      ) : state.rev === 0 ? (
        <div className="flex min-w-0 flex-col gap-block">
          <div className="min-w-0 flex-1" data-testid="site-empty">
            <EmptyState action={<Button variant="secondary" size="sm" icon={Blocks} busy={site.pending === "build-canvas"} disabled={(site.busy && site.pending !== "build-canvas") || planBlocksBuild} onClick={() => void build()} data-testid="site-build-first">Build from frames</Button>}>
              <h3 className="text-xl font-medium text-foreground">Nothing built yet</h3>
              <p>Plan sections, or build from this site&apos;s frames on the canvas.</p>
            </EmptyState>
          </div>
          {workspaceHref && (
            <Link href={workspaceHref} className={cn(control("secondary", "sm"), "self-start")} data-testid="site-open-workspace">
              <Maximize2 className="size-3.5 shrink-0" aria-hidden />Open workspace
            </Link>
          )}
          <aside className="flex shrink-0 flex-col" aria-label="Site plan"><SitePlanEditor makeId={makeId} state={state} busy={site.busy} pendingEdits={0} edits={planEdits} /></aside>
        </div>
      ) : (
        <aside ref={host} tabIndex={-1} className={cn("flex min-w-0 flex-col gap-3 rounded-card", focusRing)} aria-label="Site editing" data-testid="site-panel-body">
          {(() => {
            const canvasPick =
              !selection && entry?.owner.surface === "canvas" && entry.selection.makeId === makeId && entry.selection.rev === liveRev && entry.selection.stashId
                ? entry
                : null;
            const activeSelection: SiteSelection | null = selection
              ?? (canvasPick && canvasPick.selection.stashId
                ? {
                    stashId: canvasPick.selection.stashId,
                    tag: canvasPick.selection.tag,
                    text: canvasPick.selection.text,
                    editable: true,
                    href: null,
                    alt: null,
                    section: canvasPick.where?.section ?? null,
                    shared: canvasPick.where?.shared ?? null,
                  }
                : null);
            const activePage = canvasPick ? canvasPick.selection.page : (page?.path ?? "index");
            return activeSelection ? (
              <Inspector
                key={`${activePage}:${activeSelection.stashId}`}
                selection={activeSelection}
                page={activePage}
                busy={site.busy}
                applying={site.pending === "edit"}
                onApply={(edits) => void apply(edits)}
                onClear={() => {
                  if (canvasPick) clearSiteSelection(canvasPick.seq);
                  clear();
                }}
              />
            ) : (
              <p className="text-xs leading-relaxed text-muted-foreground" data-testid="site-panel-hint">
                Double-click the site frame on the canvas to pick an element, or use the bottom chat to make changes.
              </p>
            );
          })()}
          <ExportCard result={site.lastExport} scroll={state.spec?.mode === "scroll"} />
          <BuildNotes version={current} />
          <details className="group rounded-card bg-raised/70 px-3 text-sm inner-rim" data-testid="site-panel-plan">
            <summary className={cn("flex min-h-control cursor-pointer list-none items-center justify-between gap-2 rounded-card text-sm font-medium text-foreground max-sm:min-h-11 pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden", focusRing)}>
              <span>Plan &amp; style</span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180" aria-hidden />
            </summary>
            <div className="pb-3 pt-1">
              <SitePlanEditor makeId={makeId} state={state} busy={site.busy} pendingEdits={pendingEdits} canvasPick edits={planEdits} />
            </div>
          </details>
          {state.versions.length > 0 && (
            <details className="group rounded-card bg-raised/70 px-3 text-sm inner-rim" data-testid="site-panel-versions">
              <summary className={cn("flex min-h-control cursor-pointer list-none items-center justify-between gap-2 rounded-card text-sm font-medium text-foreground max-sm:min-h-11 pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden", focusRing)}>
                <span>Versions ({state.versions.length})</span>
                <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open:rotate-180" aria-hidden />
              </summary>
              <div className="pb-3 pt-1">
                <VersionList versions={state.versions} current={state.rev} busy={site.busy} onRestore={(rev) => (setSelection(null), setPicked(null), void run({ kind: "restore", restoreRev: rev }))} />
              </div>
            </details>
          )}
        </aside>
      )}
    </div>
  );
}
