"use client";
import { frameChildIds, getFrame, isSitePageView, setFrameMake, showSitePages } from "@stash/doc";
import { AGENT_MESSAGE_MAX, SITE_NEEDS_REBUILD, type FrameNode, type NativeNode, type SiteRead } from "@stash/schema";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { AlertTriangle, ArrowDown, ArrowUp, Blocks, Copy, CornerUpLeft, Ellipsis, FolderDown, Layers, Loader2, Lock, LogOut, Maximize2, MessageSquare, MonitorSmartphone, MousePointerClick, Sparkles, Trash2, X, type LucideIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type * as Y from "yjs";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { promptLimitText } from "@/agent-ui/dock/Composer";
import { useChatSession } from "@/agent-ui/store";
import type { AssistantTurn } from "@/agent-ui/thread";
import { beginGesture } from "@/canvas/gesture";
import { railWidth } from "@/canvas/layout";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { openAgentDock } from "@/library/hotkeys";
import { showToast } from "@/library/Toast";
import { Badge, Button, Field, focusRing, IconButton, Row, Tooltip } from "@/ui";
import type { MakerOverlay, MakerOverlayProps } from "../types";
import { drawableState, owns, resolveFramePage, shownPage, useSiteBinding, viewOwner } from "./binding";
import { previewUrl, siteApi } from "./client";
import { siteController, useSiteCommands, useSiteStart, type SitePending } from "./controller";
import { getFrameBuiltView, getFramePage, setFrameBarWidth, setFrameBuiltView, setFrameDevices, setFramePage, useDevicesFrame, useFrameBuiltView, useFramePage } from "./frame-view";
import { enterInteract, exitInteract, useActivePreview } from "./interact";
import { FrameDevices, InteractLayer } from "./interact-layer";
import { CARD_W, cardVariant, overlaps, placeCompact, placeMenu, rectOf, type Box, type Size } from "./place";
import { STALE_SELECTION } from "./recheck";
import { clearSiteSelection, getSiteSelectionEntry, useSiteSelectionEntry } from "./selection-store";
import { runLabel } from "./SitePlanner";
import { canvasScope, clearFrameStart, startInFrame, startOutcome, useCanvasStarts, useFrameChatRunning, type FrameStart } from "./start";
import { canDo, LEGACY_HELP, offersStructure, removeQuestion, sameTarget, structureOps, structureRead, structureTarget, type StructureAction, type StructureTarget } from "./section-at-pick";
import { siteKey } from "./useSite";
import { canvasSourced, replaceQuestion } from "./versions";

const BAR_LIFT = 12, BAR_H = 42, BAR_FULL_MIN = 320, MENU_W = 224, MENU_ROOM = 240, MENU_MARGIN = 16;
const SKELETON_BARS = (u: number, w: number, h: number) => [
  { left: u * 2, top: u * 2, width: w * 0.3, height: u * 1.2 }, { right: u * 2, top: u * 2, width: w * 0.2, height: u * 1.2 },
  { left: u * 2, top: u * 6, width: w * 0.6, height: u * 3 }, { left: u * 2, top: u * 10.5, width: w * 0.45, height: u * 1.2 },
  ...[0, 1, 2].map((i) => ({ left: u * 2 + i * ((w - u * 4) / 3), top: u * 15, width: (w - u * 4) / 3 - u, height: Math.min(h * 0.3, u * 10) })),
];
const PILL_EST: Size = { w: 74, h: 36 }, MENU_EST: Size = { w: MENU_W, h: 240 };
const STARTERS = [
  "A one-page site for a product launch, with a hero, three features and a sign-up",
  "A portfolio home page with a short intro and a grid of projects",
  "An event page with the date, the place, a schedule and a ticket button",
];
const STEP: Partial<Record<SitePending, string>> = { "build-canvas": "Building from frames…", rebuild: "Building again…", export: "Exporting the site folder…", change: "Changing the site…" };
const NEXT: Record<SitePending, string> = {
  "build-canvas": "Press Build again, or open the full editor.",
  rebuild: "Press Build again, or open the full editor.",
  edit: "Open the full editor to try the change again.",
  restore: "Open the full editor to try again.",
  export: "Press Export to try again.",
  change: "Pick the element again in Interact, then try again.",
};

const frameEl = (frameId: string) => document.querySelector<HTMLElement>(`[data-testid="maker-frame-${CSS.escape(frameId)}"]`);
const TABBABLE = 'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';
const tabbables = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => !el.closest("[inert]"));
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
const DENSE = "min-h-control-sm text-sm max-sm:min-h-11 pointer-coarse:min-h-11";

function MenuRow({ icon: Icon, children, ...props }: Omit<ComponentProps<"button">, "title"> & { icon: LucideIcon }) {
  return <Row {...props} className={DENSE}><Icon className="size-4 shrink-0" aria-hidden />{children}</Row>;
}
function MenuLink({ icon: Icon, children, ...props }: ComponentProps<typeof Link> & { icon: LucideIcon }) {
  return <Row asChild className={DENSE}><Link {...props}><Icon className="size-4 shrink-0" aria-hidden />{children}</Link></Row>;
}

function backToFrame(e: ReactKeyboardEvent, frameId: string, before?: () => void) {
  if (e.key !== "Escape") return;
  e.stopPropagation(); e.preventDefault(); before?.(); frameEl(frameId)?.focus();
}

export function useMedia(query: string): boolean {
  const [hit, setHit] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(query), on = () => setHit(mq.matches);
    on(); mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return hit;
}

export const Overlay: MakerOverlay = function SiteOverlay(props) {
  return useAgentCapabilities().authorityKey === null ? <SiteFrames {...props} /> : null;
};

function SiteFrames({ canvasId, doc, frames, childrenOf, selected, zoom, view, select, undo, onNodeDown }: MakerOverlayProps) {
  const px = 1 / Math.max(zoom, 0.01), starts = useCanvasStarts(canvasId), devicesFrame = useDevicesFrame();
  const sites = frames.filter((f) => f.makeType === "site" && f.visible !== false);
  const interactLayer = <InteractLayer canvasId={canvasId} doc={doc} frames={frames} childrenOf={childrenOf} selected={selected} zoom={zoom} view={view} select={select} />;
  if (!sites.length) return interactLayer;
  const withDevices = devicesFrame ? sites.find((f) => f.id === devicesFrame) : undefined;
  const only = selected.size === 1 ? sites.find((f) => selected.has(f.id)) : undefined;
  const onlyKids = only ? (childrenOf.get(only.id) ?? []) : [];
  const viewBox = view ? { l: view.left, t: view.top, r: view.right, b: view.bottom } : null;
  const inView = (f: FrameNode) => !viewBox || overlaps(rectOf(f), viewBox);
  const others = only ? frames.filter((f) => f.id !== only.id && f.visible !== false).map(rectOf) : [];
  return (
    <div data-testid="site-frame-overlay" className="pointer-events-none absolute top-0 left-0" style={{ width: 0, height: 0 }}>
      {interactLayer}
      {withDevices && <FrameDevices key={`devices-${withDevices.id}`} canvasId={canvasId} frame={withDevices} kids={childrenOf.get(withDevices.id)?.length ?? 0} zoom={zoom} view={view} select={select} onNodeDown={onNodeDown} />}
      {sites.map((f) => !isSitePageView(f) && (inView(f) || starts.has(f.id)) ? <FrameStatus key={f.id} canvasId={canvasId} frame={f} empty={!childrenOf.get(f.id)?.length} zoom={zoom} px={px} start={starts.get(f.id) ?? null} shown={inView(f)} /> : null)}
      {only && !only.locked && !onlyKids.length && !isSitePageView(only) && <StartCard key={`start-${only.id}`} canvasId={canvasId} frame={only} zoom={zoom} px={px} />}
      {only && (only.makeId || !isSitePageView(only)) && <FrameBar key={`bar-${only.id}`} canvasId={canvasId} doc={doc} frame={only} kids={onlyKids} zoom={zoom} px={px} others={others} view={viewBox} ownerOf={(id) => frames.find((f) => f.id === id)} select={select} undo={undo} />}
    </div>
  );
}

function FrameBar({ canvasId, doc, frame, kids, zoom, px, others, view, ownerOf, select, undo }: {
  canvasId: string; doc: Y.Doc; frame: FrameNode; kids: readonly NativeNode[]; zoom: number; px: number;
  others: readonly Box[]; view: Box | null; ownerOf: (frameId: string) => FrameNode | undefined; select?: (ids: string[]) => void; undo?: Y.UndoManager | null;
}) {
  const qc = useQueryClient(), makeId = frame.makeId, cmd = useSiteCommands(makeId ?? ""), starter = useSiteStart(canvasId, frame.id);
  const chatRunning = useFrameChatRunning(canvasId, frame.id), binding = useSiteBinding(makeId), built = useFrameBuiltView(frame.id);
  const chosenPage = useFramePage(frame.id), devicesOn = useDevicesFrame() === frame.id, active = useActivePreview(), narrow = useMedia("(max-width: 639px)");
  const picked = useSiteSelectionEntry();
  const [open, setOpen] = useState(false), [refreshPending, setRefreshPending] = useState(false);
  const [asking, setAsking] = useState<{ action: "remove-section" | "remove-element"; target: StructureTarget } | null>(null);
  const [pill, setPill] = useState<Size>(PILL_EST), [menuSize, setMenuSize] = useState<Size>(MENU_EST);
  const sending = useRef(false), refreshing = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const refocus = useRef<Array<() => HTMLElement | null | undefined> | null>(null), toggle = useRef<HTMLButtonElement>(null), barRef = useRef<HTMLDivElement>(null), menuRef = useRef<HTMLDivElement>(null);

  const pageView = isSitePageView(frame);
  const state = !pageView && !binding.gone && binding.data && makeId && owns(binding.data, makeId, canvasId, frame.id) ? binding.data : null;
  const viewState = pageView && !binding.gone ? binding.data : null;
  const viewPage = viewState ? resolveFramePage(viewState, frame, canvasId, chosenPage, ownerOf) : null;
  const siteOwner = viewState ? viewOwner(viewState, frame, canvasId, ownerOf) : null;
  const unavailable = !pageView && !!makeId && (binding.gone || (!!binding.data && !state)), ready = !makeId || !!state, rev = state?.rev ?? 0;
  const busy = cmd.busy || starter.pending || chatRunning, building = cmd.pending === "build-canvas" || cmd.pending === "rebuild" || starter.pending;
  const canBuild = !pageView && !frame.locked && !unavailable && (!!makeId || kids.length > 0);
  const canReplace = canBuild && !!makeId && !!state && rev > 0 && kids.length > 0 && canvasSourced(state);
  const showing = pageView ? (viewPage && "page" in viewPage ? viewPage.page : null) : state && makeId && (!kids.length || built) ? shownPage(state, makeId, canvasId, frame.id, chosenPage) : null;
  const hasStructure = offersStructure(frame, state, showing?.path ?? null);
  const compact = narrow || frame.width * zoom < BAR_FULL_MIN;
  const r = rectOf(frame), name = frame.name || "Untitled", shownState = pageView ? viewState : state;
  const interacting = active?.canvasId === canvasId && active.frameId === frame.id;

  const closeMenu = () => (setOpen(false), setAsking(null));
  const control = () => toggle.current;
  const leave = (from: Element) => { if (menuRef.current?.contains(from)) (closeMenu(), control()?.focus()); };

  const interact = () => {
    if (interacting) return exitInteract("bar");
    if (!showing || !shownState || !makeId) return;
    closeMenu();
    enterInteract({ canvasId, frameId: frame.id, makeId, page: showing.path, rev: shownState.rev, device: "desktop" });
  };
  const pickPage = (path: string) => {
    setFramePage(frame.id, path);
    const cur = getSiteSelectionEntry();
    if (cur?.owner.surface === "canvas" && cur.owner.frameId === frame.id) clearSiteSelection(cur.seq);
  };
  const showAll = (e: ReactMouseEvent) => {
    if (!state) return;
    leave(e.currentTarget);
    const end = beginGesture(undo);
    try {
      const made = showSitePages(doc, frame.id, state.pages, "local-user");
      pickPage("index");
      if (!made.length) showToast({ message: "Every page already has a frame." });
    } catch (e) { showToast({ message: e instanceof Error ? e.message : "Could not show the pages." }); } finally { end(); }
  };
  const build = (e: ReactMouseEvent, choice: "again" | "replace" = "again") => {
    if (makeId) void cmd.press(rev, undefined, choice);
    else void starter.start(frame.name.trim() || "Site", (m) => setFrameMake(doc, frame.id, m, "local-user")).then(async (id) => { if (id) await siteController(qc).build(id); });
    // The first press can ask for a second one on the same item, so only a build that runs closes the menu.
    if (!makeId || siteController(qc).get(makeId).busy) leave(e.currentTarget);
  };
  const exportSite = async () => {
    closeMenu(); control()?.focus();
    const res = await cmd.exportSite(rev);
    if (res) showToast({ message: `Version ${res.rev} exported: ${res.files.length} file${res.files.length === 1 ? "" : "s"} in ${res.folder}` });
  };
  const ask = () => {
    const cur = getSiteSelectionEntry();
    if (cur && cur.owner.makeId !== makeId) clearSiteSelection(cur.seq);
    closeMenu(); openAgentDock();
  };
  const asks = (choice: "again" | "replace") => (cmd.confirmFor === choice ? replaceQuestion(cmd.confirm) : null);

  const wantRead = structureRead(picked, state);
  const readQ = useQuery({ queryKey: (wantRead?.key ?? ["site-read", null]) as QueryKey, queryFn: () => siteApi.read(makeId!, { page: wantRead!.page, section: wantRead!.section }), enabled: !!wantRead && !!makeId && picked?.owner.frameId === frame.id, retry: false, staleTime: Infinity });
  const target = structureTarget({ entry: picked, canvasId, frame, state, showing: showing?.path ?? null, read: wantRead ? readQ.data : undefined });
  const menuItem = (action: StructureAction) => barRef.current?.querySelector<HTMLElement>(`[data-structure-action="${action}"]`);
  const focusInMenu = () => { const at = document.activeElement; return !!at && !!menuRef.current?.contains(at); };

  useLayoutEffect(() => { if (asking) cancelRef.current?.focus(); }, [asking]);
  useLayoutEffect(() => {
    const want = refocus.current;
    if (!want) return;
    refocus.current = null;
    const usable = (el: HTMLElement | null | undefined) => (el?.isConnected && !(el as HTMLButtonElement).disabled ? el : null);
    (want.map((f) => usable(f())).find(Boolean) ?? frameEl(frame.id))?.focus();
  });

  const cancelAsk = () => {
    const from = asking?.action;
    setAsking(null);
    refocus.current = from ? [() => menuItem(from), control] : [control];
  };
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => { if (!barRef.current?.contains(e.target as Node)) closeMenu(); };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  const liveTarget = (): StructureTarget | null => {
    const live = getFrame(doc, frame.id);
    if (!live || live.visible === false || live.makeType !== "site" || isSitePageView(live) || !makeId || live.makeId !== makeId) return null;
    const drawable = drawableState(qc, makeId), fresh = drawable && owns(drawable, makeId, canvasId, live.id) ? drawable : null;
    const shownNow = fresh && (!frameChildIds(doc, live.id).length || getFrameBuiltView(live.id)) ? shownPage(fresh, makeId, canvasId, live.id, getFramePage(live.id)) : null;
    const entry = getSiteSelectionEntry(), want = structureRead(entry, fresh);
    return structureTarget({ entry, canvasId, frame: live, state: fresh, showing: shownNow?.path ?? null, read: want ? qc.getQueryData<SiteRead>(want.key) : undefined });
  };
  const send = async (action: StructureAction, captured: StructureTarget) => {
    if (sending.current || refreshing.current || cmd.busy) return;
    if (!sameTarget(captured, liveTarget(), action) || !canDo(captured, action)) {
      if (focusInMenu()) refocus.current = [control];
      closeMenu();
      return void showToast({ message: STALE_SELECTION });
    }
    sending.current = true;
    try {
      const out = await siteController(qc).attempt(captured.makeId, { kind: "change", expectRev: captured.rev, ops: structureOps(captured, action) });
      if (out.kind === "reserved") return;
      if (out.kind === "refused") { if (focusInMenu()) refocus.current = [() => menuItem(action), control]; return void setAsking(null); }
      if (focusInMenu()) refocus.current = [control];
      clearSiteSelection(captured.seq); closeMenu();
      if (out.kind === "conflict") {
        refreshing.current = true; setRefreshPending(true);
        void out.refreshed.finally(() => ((refreshing.current = false), setRefreshPending(false)));
        return;
      }
      showToast({ message: `${out.res.version.note}. Version ${out.res.version.rev} is live in the preview.` });
    } finally { sending.current = false; }
  };
  const press = (action: StructureAction) => {
    if (!target || !canDo(target, action)) return;
    if (action === "remove-section" || action === "remove-element") return setAsking({ action, target });
    void send(action, target);
  };

  const structure: ReactNode[] = [];
  if (hasStructure && asking) structure.push(
    <p key="struct-ask" role="status" className="px-3 py-1 text-sm break-words text-foreground" data-testid={`site-bar-structure-question-${frame.id}`}>{removeQuestion(asking.target, asking.action)}</p>,
    <div key="ask-buttons" className="flex items-center gap-1 px-2 pb-1">
      <Button variant="danger" size="sm" icon={Trash2} busy={cmd.pending === "change"} onClick={() => void send(asking.action, asking.target)} disabled={(busy && cmd.pending !== "change") || refreshPending} data-testid={`site-bar-structure-confirm-${frame.id}`}>Remove</Button>
      <Button ref={cancelRef} variant="quiet" size="sm" onClick={cancelAsk} data-testid={`site-bar-structure-cancel-${frame.id}`}>Cancel</Button>
    </div>,
  );
  else if (hasStructure && target?.legacy) structure.push(<p key="legacy" role="note" className="px-3 py-1 text-sm text-foreground" data-testid={`site-bar-structure-legacy-${frame.id}`}>{LEGACY_HELP}</p>);
  else if (hasStructure && target) {
    const item = (action: StructureAction, label: string, icon: LucideIcon) => (
      <MenuRow key={action} icon={icon} onClick={() => press(action)} disabled={busy || !canDo(target, action)} data-structure-action={action} data-testid={`site-bar-${action}-${frame.id}`}>{label}</MenuRow>
    );
    if (target.section) structure.push(item("remove-section", "Remove section", Trash2), item("move-up", "Move up", ArrowUp), item("move-down", "Move down", ArrowDown));
    structure.push(item("remove-element", "Remove element", Trash2));
  }

  const buildLabel = asks("again") ?? (rev > 0 ? "Build again" : "Build"), buildFirst = canBuild && !interacting && !showing;
  const primary = interacting ? <Button key="primary" size="sm" icon={LogOut} onClick={interact} aria-keyshortcuts="Escape" data-site-interact-control="" data-testid={`site-bar-exit-${frame.id}`}>Exit</Button>
    : showing ? <Button key="primary" size="sm" icon={MousePointerClick} onClick={interact} aria-label={`Interact with the page in ${name}`} data-site-interact-control="" data-testid={`site-bar-interact-${frame.id}`}>Interact</Button>
    : canBuild ? <Button key="primary" size="sm" icon={Blocks} busy={building} onClick={build} disabled={(busy && !building) || !ready} data-testid={`site-bar-build-${frame.id}`}>{buildLabel}</Button> : null;

  const views = kids.length > 0 && !!makeId && (rev > 0 || built) && (
    <div key="view" role="group" aria-label="Frame view" className="flex items-center gap-1">
      <Button variant="quiet" size="sm" pressed={!built} onClick={() => (setFrameBuiltView(frame.id, false), setFrameDevices(frame.id, false))} data-testid={`site-bar-source-${frame.id}`}>Source</Button>
      <Button variant="quiet" size="sm" pressed={built} onClick={() => setFrameBuiltView(frame.id, true)} data-testid={`site-bar-built-${frame.id}`}>Built</Button>
    </div>
  );
  const badges: ReactNode[] = [];
  if (unavailable) badges.push(<Tooltip key="unavailable" label="This site cannot be read from this canvas. Open the site panel."><Badge tabIndex={0} className={cn("flex w-fit items-center gap-1", focusRing)} data-testid={`site-bar-unavailable-${frame.id}`}><AlertTriangle className="size-3.5" aria-hidden />Unavailable</Badge></Tooltip>);
  if (frame.locked) badges.push(<Badge key="locked" className="flex w-fit items-center gap-1" data-testid={`site-bar-locked-${frame.id}`}><Lock className="size-3.5" aria-hidden />Locked</Badge>);

  const items: ReactNode[] = [];
  if (canBuild && !buildFirst) items.push(<MenuRow key="build" icon={Blocks} onClick={build} disabled={busy || !ready} data-testid={`site-bar-build-${frame.id}`}>{buildLabel}</MenuRow>);
  if (canReplace) items.push(<MenuRow key="replace" icon={Layers} onClick={(e) => build(e, "replace")} disabled={busy} data-testid={`site-bar-replace-${frame.id}`}>{asks("replace") ?? "Replace from canvas"}</MenuRow>);
  if (showing && state) {
    if (state.pages.length > 1) items.push(
      <div key="page" className="px-3 py-1">
        <Field as="select" label="Page" aria-label={`Page shown in ${name}`} id={`site-bar-page-${frame.id}`} value={showing.path} onChange={(e) => pickPage(e.target.value)} data-testid={`site-bar-page-${frame.id}`}>{state.pages.map((p) => <option key={p.path} value={p.path}>{p.title || p.path}</option>)}</Field>
      </div>,
    );
    items.push(<MenuRow key="devices" icon={MonitorSmartphone} aria-pressed={devicesOn} onClick={() => setFrameDevices(frame.id, !devicesOn)} data-testid={`site-bar-devices-${frame.id}`}>Devices</MenuRow>);
  }
  if (state && rev > 0 && state.pages.length > 1) items.push(<MenuRow key="show-pages" icon={Copy} onClick={showAll} data-testid={`site-bar-show-pages-${frame.id}`}>Show all pages</MenuRow>);
  if (makeId && state) items.push(<MenuLink key="open" icon={Maximize2} href={`/makes/site/${makeId}`} data-testid={`site-bar-open-${frame.id}`}>Open full</MenuLink>);
  if (makeId && viewState && showing) items.push(<MenuLink key="open" icon={Maximize2} href={previewUrl(makeId, viewState.rev, showing.file)} target="_blank" rel="noopener noreferrer" aria-label={`Open the ${showing.title || showing.path} page in a new tab`} data-testid={`site-bar-open-${frame.id}`}>Open full</MenuLink>);
  if (makeId && rev > 0) items.push(<MenuRow key="export" icon={FolderDown} onClick={() => void exportSite()} disabled={busy} aria-label="Export the site folder" data-testid={`site-bar-export-${frame.id}`}>Export</MenuRow>);
  if (!frame.locked && !pageView) items.push(<MenuRow key="ask" icon={MessageSquare} onClick={ask} aria-label={`Ask the canvas chat about ${name}`} data-testid={`site-bar-ask-${frame.id}`}>Ask</MenuRow>);
  if (makeId && viewState) items.push(siteOwner
    ? <MenuRow key="owner" icon={CornerUpLeft} onClick={() => select?.([siteOwner.id])} data-testid={`site-bar-select-owner-${frame.id}`}>Select site owner</MenuRow>
    : <p key="owner" className="px-3 py-1 text-sm text-muted-foreground" data-testid={`site-bar-owner-gone-${frame.id}`}>Site owner unavailable</p>);

  const shown = !!primary || !!views || badges.length + items.length > 0, side = compact ? placeCompact(r, pill, px, others).side : null;
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const publish = () => {
      if (compact && el.offsetWidth) setPill((p) => (el.offsetWidth !== p.w || el.offsetHeight !== p.h ? { w: el.offsetWidth, h: el.offsetHeight } : p));
      setFrameBarWidth(frame.id, !compact || side === "above" ? el.offsetWidth : side === "above-start" ? Number.MAX_SAFE_INTEGER : 0);
    };
    publish();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(publish) : null;
    ro?.observe(el);
    return () => (ro?.disconnect(), setFrameBarWidth(frame.id, 0));
  }, [frame.id, shown, compact, side, interacting]);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (open && el?.offsetWidth) setMenuSize((m) => (el.offsetWidth !== m.w || el.offsetHeight !== m.h ? { w: el.offsetWidth, h: el.offsetHeight } : m));
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const bar = barRef.current, own = frameEl(frame.id);
      const controls = bar && own ? tabbables(bar) : [];
      if (!controls.length || !own || !bar) return;
      const rest = tabbables(document).filter((el) => !bar.contains(el)), after = rest[rest.indexOf(own) + 1] ?? null, cur = document.activeElement;
      const to = !e.shiftKey && cur === own ? controls[0]! : e.shiftKey && cur === controls[0] ? own
        : !e.shiftKey && cur === controls.at(-1) ? after : e.shiftKey && after && cur === after ? controls.at(-1)! : null;
      if (to) (e.preventDefault(), to.focus());
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [frame.id]);
  if (!shown) return null;

  const onKeyDown = (e: ReactKeyboardEvent) => backToFrame(e, frame.id, () => { closeMenu(); if (makeId) cmd.cancelConfirm(); });
  const barProps = { ref: barRef, role: "toolbar" as const, "aria-label": `Site ${name}`, "data-testid": `site-bar-${frame.id}`, "data-hotkey-boundary": "", style: { transform: `scale(${px})` }, onPointerDown: stop, onWheel: stop, onKeyDown };

  // Build shows its own spinner while it is on the bar.
  const running = (building && (compact || !buildFirst)) || cmd.pending === "export" || cmd.pending === "change" || chatRunning;
  const toggleProps = { ref: toggle, icon: running ? Loader2 : Ellipsis, className: cn(running && "[&_svg]:motion-safe:animate-spin"), "aria-busy": running, "aria-haspopup": "dialog" as const, "aria-expanded": open, onClick: () => (open ? closeMenu() : setOpen(true)), "data-testid": `site-bar-more-${frame.id}` };
  const spot = placeCompact(r, pill, px, others), bar = compact ? spot.box : { t: r.t - (BAR_LIFT + BAR_H) * px, b: r.t - BAR_LIFT * px };
  const below = view ? (view.b - bar.b) / px : Infinity, above = view ? (bar.t - view.t) / px : 0, up = below < MENU_ROOM && above > below;
  const maxHeight = view ? Math.max(MENU_ROOM / 2, (compact ? Math.max(above, below) : up ? above : below) - MENU_MARGIN) : undefined;
  // The rail covers the left edge of the canvas.
  const clear = view && { ...view, l: view.l + railWidth(narrow) * px };
  const at = compact ? placeMenu(spot.box, menuSize, px, r, others, clear) : null, shift = clear ? Math.min(0, (r.r - clear.l) / px - MENU_W) : 0;
  // An open menu sits above the resize handles, which would otherwise take its presses.
  const menu = (children: ReactNode) => open && (
    <div ref={menuRef} data-testid={`site-bar-menu-${frame.id}`} className={cn("absolute flex w-56 flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-card border border-border bg-raised p-1 shadow-lg [&_.ui-control:focus-visible]:-outline-offset-2 [&_.ui-row:focus-visible]:-outline-offset-2", !at && (up ? "bottom-full mb-2" : "top-full mt-2"))} style={{ maxHeight, ...(at ? { left: at.x, top: at.y } : { right: shift }) }}>
      {structure}{structure.length > 0 && <hr className="my-1 shrink-0 border-border" />}{children}
    </div>
  );

  if (!compact) return (
    <div className={cn("absolute size-0", open && "z-40")} style={{ left: r.r, top: r.t - BAR_LIFT * px }}>
      <div {...barProps} className="pointer-events-auto absolute right-0 bottom-0 flex w-max origin-bottom-right items-center gap-1 rounded-control border border-border bg-raised p-1 text-foreground shadow-lg">
        {primary}{views}{badges}
        {items.length > 0 && <IconButton {...toggleProps} label={`Site actions for ${name}`} />}
        {menu(items)}
      </div>
    </div>
  );

  // Exit goes on the free side, so leaving the page does not move the toggle under a press.
  const exit = interacting && primary, exitLast = spot.side === "right" || spot.side.endsWith("-start");
  return (
    <>
      <div aria-hidden data-testid={`site-bar-tie-${frame.id}`} className="absolute bg-brand" style={tieLine(r, spot.box, spot.side, px)} />
      <div className={cn("absolute size-0", open && "z-40")} style={{ left: spot.box.l, top: spot.box.t }}>
        <div {...barProps} data-compact="" data-side={spot.side} className="pointer-events-auto absolute top-0 left-0 flex w-max origin-top-left items-center gap-1 rounded-control border border-brand bg-raised p-1 text-foreground shadow-lg">
          {!exitLast && exit}
          <Button {...toggleProps} variant="quiet" size="sm" aria-label={`Site actions for ${name}`}>Site</Button>
          {exitLast && exit}
          {menu(<>{!interacting && primary}{views}{badges}{items}</>)}
        </div>
      </div>
    </>
  );
}

function tieLine(frame: Box, c: Box, side: string, px: number) {
  const t = 2 * px, clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  if (side === "right" || side === "left") {
    const y = clamp((c.t + c.b) / 2, frame.t, frame.b);
    return { left: side === "right" ? frame.r : c.r, top: y - t / 2, width: Math.max(0, (side === "right" ? c.l : frame.l) - (side === "right" ? frame.r : c.r)), height: t };
  }
  const x = clamp((c.l + c.r) / 2, frame.l, frame.r), from = side.startsWith("above") ? c.b : frame.b;
  return { left: x - t / 2, top: from, width: t, height: Math.max(0, (side.startsWith("above") ? frame.t : c.t) - from) };
}

function StartCard({ canvasId, frame, zoom, px }: { canvasId: string; frame: FrameNode; zoom: number; px: number }) {
  const binding = useSiteBinding(frame.makeId), cmd = useSiteCommands(frame.makeId ?? ""), starter = useSiteStart(canvasId, frame.id);
  const chatRunning = useFrameChatRunning(canvasId, frame.id), session = useChatSession(canvasScope(canvasId));
  const [text, setText] = useState(""), [note, setNote] = useState<string | null>(null), [fullH, setFullH] = useState(0);
  const field = useRef<HTMLTextAreaElement>(null), form = useRef<HTMLFormElement>(null);
  const w = frame.width * zoom, h = frame.height * zoom, variant = cardVariant(w, h, fullH);
  useLayoutEffect(() => { const el = form.current; if (variant === "full" && el?.offsetHeight && el.offsetHeight !== fullH) setFullH(el.offsetHeight); });
  if (frame.makeId && (!binding.data || binding.gone || !owns(binding.data, frame.makeId, canvasId, frame.id) || binding.data.rev > 0)) return null;
  if (cmd.busy || starter.pending || chatRunning || w < 120 || h < 60) return null;
  const r = rectOf(frame), centre = { left: (r.l + r.r) / 2, top: (r.t + r.b) / 2 };

  if (variant === "hint") return (
    <div className="absolute size-0" style={centre}>
      <p data-testid={`site-start-hint-${frame.id}`} className="absolute top-0 left-0 w-max rounded-control bg-raised/90 px-3 py-1.5 text-center text-xs text-foreground" style={{ transform: `translate(-50%, -50%) scale(${px})` }}>Zoom in to start this site</p>
    </div>
  );
  const compact = variant === "compact", limit = promptLimitText(text, AGENT_MESSAGE_MAX);
  const submit = () => {
    if (limit.over) return;
    const submitted = text;
    const result = startInFrame({ canvasId, frameId: frame.id, makeId: frame.makeId, text: submitted, onSettled: ({ refused }) => { if (!refused) setText((cur) => (cur === submitted ? "" : cur)); } });
    if (result === "sent") return setNote(null);
    if (result === "empty") return field.current?.focus();
    if (result === "too-long") return;
    setNote(result === "busy" ? "The canvas chat is still answering. Wait for it, or stop it in the chat, then press Start again." : "The canvas chat is not available on this page.");
  };

  return (
    <div className="absolute size-0" style={centre}>
      <form ref={form} data-testid={`site-start-card-${frame.id}`} aria-label={`Start the site ${frame.name || ""}`.trim()} data-hotkey-boundary="" data-compact={compact || undefined} className={cn("pointer-events-auto absolute top-0 left-0 flex flex-col rounded-card border border-border bg-raised text-foreground shadow-xl", compact ? "gap-2 p-3" : "gap-stack p-4")} style={{ width: Math.min(CARD_W, w - 24), transform: `translate(-50%, -50%) scale(${px})` }} onPointerDown={(e) => { e.stopPropagation(); if (!(e.target as Element).closest("button, textarea, label")) { e.preventDefault(); frameEl(frame.id)?.dispatchEvent(new PointerEvent("pointerdown", e.nativeEvent)); } }} onKeyDown={(e) => backToFrame(e, frame.id)} onSubmit={(e) => (e.preventDefault(), submit())}>
        {!compact && <h2 className="text-sm2 font-medium text-white">Start this site</h2>}
        <label className="sr-only" htmlFor={`site-start-field-${frame.id}`}>What should this site be?</label>
        <textarea ref={field} id={`site-start-field-${frame.id}`} aria-invalid={limit.over || undefined} aria-describedby={limit.text ? `site-start-limit-${frame.id}` : undefined} rows={compact ? 2 : 3} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) (e.preventDefault(), submit()); }} placeholder={compact ? "Start this site: a site for…" : "A site for…"} className={cn("w-full resize-none rounded-row border border-border bg-field px-3 py-2 text-base text-white placeholder:text-muted-foreground aria-invalid:border-destructive", focusRing)} data-testid={`site-start-field-${frame.id}`} />
        {limit.text && <p id={`site-start-limit-${frame.id}`} data-testid={`site-start-limit-${frame.id}`} role={limit.over ? "alert" : "status"} className={cn("text-xs tabular-nums", limit.over ? "text-destructive" : "text-muted-foreground")}>{limit.text}</p>}
        {!compact && <ul aria-label="Starters">{STARTERS.map((s, i) => <li key={s}><Row className="min-h-control-sm py-1.5 text-xs max-sm:min-h-11 pointer-coarse:min-h-11" onClick={() => (setText(s), field.current?.focus())} data-testid={`site-start-starter-${i}`}>{s}</Row></li>)}</ul>}
        {note && <p role="status" className="flex items-start gap-2 text-xs text-foreground" data-testid={`site-start-note-${frame.id}`}><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{note}</p>}
        <div className="flex items-center justify-between gap-2">
          {session.busy && <span className="text-xs text-muted-foreground">The chat is answering…</span>}
          <Button type="submit" size="sm" icon={Sparkles} className="ml-auto" disabled={!text.trim() || limit.over} data-testid={`site-start-send-${frame.id}`}>Start</Button>
        </div>
      </form>
    </div>
  );
}

function FrameStatus({ canvasId, frame, empty, zoom, px, start, shown }: {
  canvasId: string; frame: FrameNode; empty: boolean; zoom: number; px: number; start: FrameStart | null; shown: boolean;
}) {
  const qc = useQueryClient(), cmd = useSiteCommands(frame.makeId ?? ""), starter = useSiteStart(canvasId, frame.id);
  const session = useChatSession(canvasScope(canvasId)), binding = useSiteBinding(start ? frame.makeId : null);
  const [expanded, setExpanded] = useState(false), [readAfter, setReadAfter] = useState<string | null>(null);
  const turn = start ? (session.turns.find((t): t is AssistantTurn => t.id === start.turnId && t.role === "assistant") ?? null) : null;
  const doneMake = turn && turn.status !== "running" && turn.parts.some((p) => p.kind === "tool" && p.name === "build_site" && p.status === "ok") ? frame.makeId : null;
  useEffect(() => {
    if (!doneMake) return;
    let live = true;
    void qc.refetchQueries({ queryKey: siteKey(doneMake), exact: true }).finally(() => live && setReadAfter(doneMake));
    return () => void (live = false);
  }, [qc, doneMake]);
  const waiting = binding.loading || (!!doneMake && readAfter !== doneMake);
  const state = !frame.makeId ? null : waiting ? undefined : binding.data && owns(binding.data, frame.makeId, canvasId, frame.id) ? binding.data : null;
  const outcome = turn && start ? startOutcome(turn, start, frame, state) : null, isBuilt = outcome?.kind === "built";
  useEffect(() => { if (isBuilt) clearFrameStart(canvasId, frame.id); }, [isBuilt, canvasId, frame.id]);

  const step = frame.makeId && cmd.pending && STEP[cmd.pending] && cmd.pending !== "export" ? STEP[cmd.pending]! : starter.pending ? "Starting the site…" : turn?.status === "running" ? runLabel(turn, "build") : null;
  const problem: { text: string; next: string; dismiss: () => void; action?: { label: string; run: () => void } } | null =
    frame.makeId && cmd.needsRebuild ? { text: SITE_NEEDS_REBUILD.message, next: SITE_NEEDS_REBUILD.detail, dismiss: cmd.clearError, action: { label: SITE_NEEDS_REBUILD.action, run: () => void cmd.rebuildStored() } }
    : frame.makeId && cmd.error ? { text: cmd.error, next: NEXT[cmd.failed ?? "build-canvas"], dismiss: cmd.clearError }
    : starter.error ? { text: starter.error, next: "Press Build on the frame bar to try again.", dismiss: starter.clearError }
    : outcome?.kind === "problem" ? { text: outcome.text, next: outcome.next, dismiss: () => clearFrameStart(canvasId, frame.id) } : null;

  if (!shown || (!step && !problem)) return null;
  const r = rectOf(frame), small = frame.width * zoom < 200 || frame.height * zoom < 120, maxW = Math.max(160, Math.min(360, frame.width * zoom - 24));
  if (step) {
    const u = Math.min(frame.width, frame.height * 1.6) / 40;
    return (
      <div data-testid={`site-frame-progress-${frame.id}`} data-compact={small || undefined} role="status" aria-live="polite" aria-label={small ? step : undefined} className={cn("pointer-events-none absolute overflow-hidden", empty ? "bg-page/90" : "bg-page/55")} style={{ left: r.l, top: r.t, width: frame.width, height: frame.height }}>
        {empty && !small && <div aria-hidden className="absolute inset-0">{SKELETON_BARS(u, frame.width, frame.height).map((s, i) => <div key={i} className="absolute rounded-media bg-white/8 motion-safe:animate-pulse" style={s} />)}</div>}
        <div className="absolute top-1/2 left-1/2 size-0">
          <span className={cn("absolute top-0 left-0 inline-flex w-max items-center gap-2 rounded-control border border-border bg-raised text-xs text-foreground shadow-lg", small ? "p-1.5" : "px-3 py-1.5")} style={{ transform: `translate(-50%, -50%) scale(${px})` }}>
            <Loader2 className="size-4 animate-spin" aria-hidden />{!small && step}
          </span>
        </div>
      </div>
    );
  }
  if (!problem) return null;
  const card = (
    <div role="alert" data-testid={`site-frame-error-${frame.id}`} data-hotkey-boundary="" className="pointer-events-auto absolute bottom-0 left-0 flex origin-bottom items-start gap-2 rounded-card border border-destructive/40 bg-raised px-3 py-2.5 text-foreground shadow-xl" style={{ width: maxW, transform: `translateX(-50%) scale(${px})`, transformOrigin: "bottom center" }} onPointerDown={stop} onKeyDown={(e) => backToFrame(e, frame.id, problem.dismiss)}>
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="line-clamp-4 text-sm break-words">{problem.text}</p>
        <p className="text-xs text-muted-foreground">{problem.next}</p>
        {problem.action && <Button size="sm" className="mt-1 self-start" onClick={problem.action.run} data-testid={`site-frame-error-action-${frame.id}`}>{problem.action.label}</Button>}
      </div>
      <IconButton label="Dismiss" icon={X} className="-mt-1.5 -mr-2" onClick={problem.dismiss} data-testid={`site-frame-error-dismiss-${frame.id}`} />
    </div>
  );
  if (!small) return <div className="absolute size-0" style={{ left: (r.l + r.r) / 2, top: r.b - 12 * px }}>{card}</div>;
  return (
    <div className="absolute size-0" style={{ left: (r.l + r.r) / 2, top: (r.t + r.b) / 2 }}>
      {expanded && <div className="absolute size-0" style={{ left: 0, top: -14 * px }}>{card}</div>}
      <Button variant="quiet" size="sm" icon={AlertTriangle} aria-expanded={expanded} aria-label={`Site problem: ${problem.text}`} data-testid={`site-frame-error-compact-${frame.id}`} data-hotkey-boundary="" className="pointer-events-auto absolute top-0 left-0 size-8 border border-destructive/40 bg-raised p-0 text-destructive shadow-lg max-sm:size-11 actionable:hover:text-destructive pointer-coarse:size-11" style={{ transform: `translate(-50%, -50%) scale(${px})` }} onPointerDown={stop} onClick={() => setExpanded((x) => !x)} onKeyDown={(e) => backToFrame(e, frame.id, () => setExpanded(false))} />
    </div>
  );
}
