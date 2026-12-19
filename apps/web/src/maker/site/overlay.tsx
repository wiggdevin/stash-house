"use client";
import { frameChildIds, getFrame, isSitePageView, setFrameMake, showSitePages } from "@stash/doc";
import { AGENT_MESSAGE_MAX, SITE_NEEDS_REBUILD, type FrameNode, type NativeNode, type SiteRead } from "@stash/schema";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { AlertTriangle, ArrowDown, ArrowUp, Blocks, ChevronDown, FolderDown, Layers, Loader2, Lock, LogOut, Maximize2, MessageSquare, MonitorSmartphone, MoreHorizontal, MousePointerClick, Sparkles, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import type * as Y from "yjs";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { promptLimitText } from "@/agent-ui/dock/Composer";
import { useChatSession } from "@/agent-ui/store";
import type { AssistantTurn } from "@/agent-ui/thread";
import { beginGesture } from "@/canvas/gesture";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { openAgentDock } from "@/library/hotkeys";
import { showToast } from "@/library/Toast";
import type { MakerOverlay, MakerOverlayProps } from "../types";
import { drawableState, owns, resolveFramePage, shownPage, useSiteBinding, viewOwner } from "./binding";
import { previewUrl, siteApi } from "./client";
import { siteController, useSiteCommands, useSiteStart, type SitePending } from "./controller";
import { getFrameBuiltView, getFramePage, setFrameBarWidth, setFrameBuiltView, setFrameDevices, setFramePage, useDevicesFrame, useFrameBuiltView, useFramePage } from "./frame-view";
import { enterInteract, exitInteract, useActivePreview } from "./interact";
import { FrameDevices, InteractLayer } from "./interact-layer";
import { CARD_W, cardVariant, overlaps, placeCompact, placeMenu, type Box, type Size } from "./place";
import { STALE_SELECTION } from "./recheck";
import { clearSiteSelection, getSiteSelectionEntry, useSiteSelectionEntry } from "./selection-store";
import { runLabel } from "./SitePlanner";
import { canvasScope, clearFrameStart, startInFrame, startOutcome, useCanvasStarts, useFrameChatRunning, type FrameStart } from "./start";
import { canDo, LEGACY_HELP, offersStructure, removeQuestion, sameTarget, structureOps, structureRead, structureTarget, type StructureAction, type StructureTarget } from "./structure";
import { siteKey } from "./useSite";
import { canvasSourced, replaceQuestion } from "./versions";

const BAR_LIFT = 12;
const BAR_FULL_MIN = 440;
const BAR_REPLACE_W = 173;
const BAR_MORE_W = 38;
const STATUS_SMALL_W = 200;
const STATUS_SMALL_H = 120;
const PILL_EST: Size = { w: 74, h: 36 };
const MENU_EST: Size = { w: 168, h: 156 };
const STARTERS = [
  "A one-page site for a product launch, with a hero, three features and a sign-up",
  "A portfolio home page with a short intro and a grid of projects",
  "An event page with the date, the place, a schedule and a ticket button",
];
const STEP: Partial<Record<SitePending, string>> = { "build-canvas": "Building from frames…", rebuild: "Building again…", export: "Exporting the site folder…", change: "Changing the site…" };
const NEXT: Record<SitePending, string> = {
  "build-canvas": "Press Build again on the frame bar, or open the full editor.",
  rebuild: "Press Build again on the frame bar, or open the full editor.",
  edit: "Open the full editor to try the change again.",
  restore: "Open the full editor to try again.",
  export: "Press Export on the frame bar to try again.",
  change: "Pick the element again in Interact, then try again.",
};

const focusRing = "focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:outline-none";
const btn = `inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[13px] pointer-coarse:h-11 pointer-coarse:min-w-11 leading-4 text-[#e5e5e5] transition-colors duration-over hover:bg-[#fdfdfd]/10 hover:text-[#fdfdfd] ${focusRing} disabled:pointer-events-none disabled:opacity-50`;
const btnPrimary = `inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-[#fdfdfd] px-3 pointer-coarse:h-11 pointer-coarse:min-w-11 text-[13px] leading-4 font-medium text-[#0e0e0e] transition-colors duration-over hover:bg-[#fdfdfd]/85 ${focusRing} focus-visible:ring-offset-2 focus-visible:ring-offset-[#151515] disabled:pointer-events-none disabled:opacity-50`;
const seg = `inline-flex h-6 shrink-0 items-center rounded-full px-2.5 pointer-coarse:h-11 pointer-coarse:min-w-11 text-[12px] leading-4 font-medium text-[#d4d4d4] transition-colors duration-over hover:text-[#fdfdfd] ${focusRing} aria-pressed:bg-[#fdfdfd]/85 aria-pressed:text-[#0e0e0e]`;

const rectOf = (f: FrameNode): Box => ({ l: f.left - f.width / 2, t: f.top - f.height / 2, r: f.left + f.width / 2, b: f.top + f.height / 2 });
const frameEl = (frameId: string) => document.querySelector<HTMLElement>(`[data-testid="maker-frame-${CSS.escape(frameId)}"]`);
const TABBABLE = 'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';
const tabbables = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => !el.closest("[inert]"));
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

function backToFrame(e: ReactKeyboardEvent, frameId: string, before?: () => void) {
  if (e.key !== "Escape") return;
  e.stopPropagation(); e.preventDefault();
  before?.();
  frameEl(frameId)?.focus();
}

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 639px)");
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

export const Overlay: MakerOverlay = function SiteOverlay(props) {
  return useAgentCapabilities().authorityKey === null ? <SiteFrames {...props} /> : null;
};

function SiteFrames({ canvasId, doc, frames, childrenOf, selected, zoom, view, select, undo }: MakerOverlayProps) {
  const px = 1 / Math.max(zoom, 0.01);
  const starts = useCanvasStarts(canvasId);
  const devicesFrame = useDevicesFrame();
  const sites = frames.filter((f) => f.makeType === "site" && f.visible !== false);
  const ownerOf = (id: string) => frames.find((f) => f.id === id);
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
      {withDevices ? <FrameDevices key={`devices-${withDevices.id}`} canvasId={canvasId} frame={withDevices} kids={childrenOf.get(withDevices.id)?.length ?? 0} zoom={zoom} view={view} select={select} /> : null}
      {sites.map((f) => !isSitePageView(f) && (inView(f) || starts.has(f.id)) ? (
        <FrameStatus key={f.id} canvasId={canvasId} frame={f} empty={!childrenOf.get(f.id)?.length} zoom={zoom} px={px} start={starts.get(f.id) ?? null} shown={inView(f)} />
      ) : null)}
      {only && !only.locked && !onlyKids.length && !isSitePageView(only) ? <StartCard key={`start-${only.id}`} canvasId={canvasId} frame={only} zoom={zoom} px={px} /> : null}
      {only && (only.makeId || !isSitePageView(only)) ? (
        <FrameBar key={`bar-${only.id}`} canvasId={canvasId} doc={doc} frame={only} kids={onlyKids} zoom={zoom} px={px} others={others} view={viewBox} ownerOf={ownerOf} select={select} undo={undo} />
      ) : null}
    </div>
  );
}

function FrameBar({ canvasId, doc, frame, kids, zoom, px, others, view, ownerOf, select, undo }: {
  canvasId: string; doc: Y.Doc; frame: FrameNode; kids: readonly NativeNode[]; zoom: number; px: number;
  others: readonly Box[]; view: Box | null; ownerOf: (frameId: string) => FrameNode | undefined;
  select?: (ids: string[]) => void; undo?: Y.UndoManager | null;
}) {
  const qc = useQueryClient();
  const makeId = frame.makeId;
  const cmd = useSiteCommands(makeId ?? "");
  const starter = useSiteStart(canvasId, frame.id);
  const chatRunning = useFrameChatRunning(canvasId, frame.id);
  const binding = useSiteBinding(makeId);
  const built = useFrameBuiltView(frame.id);
  const chosenPage = useFramePage(frame.id);
  const devicesOn = useDevicesFrame() === frame.id;
  const active = useActivePreview();
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  const [structOpen, setStructOpen] = useState(false);
  const [asking, setAsking] = useState<{ action: "remove-section" | "remove-element"; target: StructureTarget } | null>(null);
  const sending = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const structTrigger = useRef<HTMLButtonElement>(null);
  const structMenu = useRef<HTMLDivElement>(null);
  const refocus = useRef<Array<() => HTMLElement | null | undefined> | null>(null);
  const refreshing = useRef(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const picked = useSiteSelectionEntry();
  const [pill, setPill] = useState<Size>(PILL_EST);
  const [menuSize, setMenuSize] = useState<Size>(MENU_EST);
  const toggle = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const pageView = isSitePageView(frame);
  const state = !pageView && !binding.gone && binding.data && makeId && owns(binding.data, makeId, canvasId, frame.id) ? binding.data : null;
  const viewState = pageView && !binding.gone ? binding.data : null;
  const viewPage = viewState ? resolveFramePage(viewState, frame, canvasId, chosenPage, ownerOf) : null;
  const siteOwner = viewState ? viewOwner(viewState, frame, canvasId, ownerOf) : null;
  const unavailable = !pageView && !!makeId && (binding.gone || (!!binding.data && !state));
  const ready = !makeId || !!state;
  const rev = state?.rev ?? 0;
  const busy = cmd.busy || starter.pending || chatRunning;
  const building = cmd.pending === "build-canvas" || cmd.pending === "rebuild" || starter.pending;
  const canBuild = !pageView && !frame.locked && !unavailable && (makeId ? true : kids.length > 0);
  const canReplace = canBuild && !!makeId && !!state && rev > 0 && kids.length > 0 && canvasSourced(state);
  const showing = pageView
    ? (viewPage && "page" in viewPage ? viewPage.page : null)
    : state && makeId && (!kids.length || built) ? shownPage(state, makeId, canvasId, frame.id, chosenPage) : null;
  const hasStructure = offersStructure(frame, state, showing?.path ?? null);
  const compact = narrow || frame.width * zoom < BAR_FULL_MIN + (canReplace ? BAR_REPLACE_W : 0) + (hasStructure ? BAR_MORE_W : 0);
  const r = rectOf(frame);
  const name = frame.name || "Untitled";
  const shownState = pageView ? viewState : state;
  const interacting = active?.canvasId === canvasId && active.frameId === frame.id;

  const interact = () => {
    if (interacting) return exitInteract("bar");
    if (!showing || !shownState || !makeId) return;
    setOpen(false);
    enterInteract({ canvasId, frameId: frame.id, makeId, page: showing.path, rev: shownState.rev, device: "desktop" });
  };
  const pickPage = (path: string) => {
    setFramePage(frame.id, path);
    const cur = getSiteSelectionEntry();
    if (cur && cur.owner.surface === "canvas" && cur.owner.frameId === frame.id) clearSiteSelection(cur.seq);
  };
  const showAll = () => {
    if (!state) return;
    const end = beginGesture(undo);
    try {
      const made = showSitePages(doc, frame.id, state.pages, "local-user");
      pickPage("index");
      if (!made.length) showToast({ message: "Every page already has a frame." });
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "Could not show the pages." });
    } finally { end(); }
  };
  const build = async () => {
    if (makeId) return void (await cmd.press(rev));
    const id = await starter.start(frame.name.trim() || "Site", (m) => setFrameMake(doc, frame.id, m, "local-user"));
    if (id) await siteController(qc).build(id);
  };
  const exportSite = async () => {
    if (open) { setOpen(false); toggle.current?.focus(); }
    const res = await cmd.exportSite(rev);
    if (res) showToast({ message: `Version ${res.rev} exported: ${res.files.length} file${res.files.length === 1 ? "" : "s"} in ${res.folder}` });
  };
  const ask = () => {
    const cur = getSiteSelectionEntry();
    if (cur && cur.owner.makeId !== makeId) clearSiteSelection(cur.seq);
    setOpen(false);
    openAgentDock();
  };
  const asks = (choice: "again" | "replace") => (cmd.confirmFor === choice ? replaceQuestion(cmd.confirm) : null);

  const wantRead = structureRead(picked, state);
  const readQ = useQuery({
    queryKey: (wantRead?.key ?? ["site-read", null]) as QueryKey,
    queryFn: () => siteApi.read(makeId!, { page: wantRead!.page, section: wantRead!.section }),
    enabled: !!wantRead && !!makeId && picked?.owner.frameId === frame.id,
    retry: false,
    staleTime: Infinity,
  });
  const target = structureTarget({ entry: picked, canvasId, frame, state, showing: showing?.path ?? null, read: wantRead ? readQ.data : undefined });
  const closeStructure = () => (setStructOpen(false), setAsking(null));
  const control = () => (compact ? toggle.current : structTrigger.current);
  const menuItem = (action: StructureAction) => barRef.current?.querySelector<HTMLElement>(`[data-structure-action="${action}"]`);
  const focusInMenu = () => {
    const at = document.activeElement;
    return !!at && (!!structMenu.current?.contains(at) || !!menuRef.current?.contains(at));
  };

  useLayoutEffect(() => { if (asking) cancelRef.current?.focus(); }, [asking]);
  useLayoutEffect(() => {
    const want = refocus.current;
    if (!want) return;
    refocus.current = null;
    const usable = (el: HTMLElement | null | undefined) => (el && el.isConnected && !(el as HTMLButtonElement).disabled ? el : null);
    (want.map((f) => usable(f())).find(Boolean) ?? frameEl(frame.id))?.focus();
  });

  const cancelAsk = () => {
    const from = asking?.action;
    setAsking(null);
    if (!compact) setStructOpen(false);
    refocus.current = compact && from ? [() => menuItem(from), control] : [control];
  };
  const hasTarget = !!target;
  const isAsking = !!asking;
  useEffect(() => { if (!hasTarget && !isAsking) setStructOpen(false); }, [hasTarget, isAsking]);

  const liveTarget = (): StructureTarget | null => {
    const live = getFrame(doc, frame.id);
    if (!live || live.visible === false || live.makeType !== "site" || isSitePageView(live) || !makeId || live.makeId !== makeId) return null;
    const drawable = drawableState(qc, makeId);
    const fresh = drawable && owns(drawable, makeId, canvasId, live.id) ? drawable : null;
    const drawsBuild = !frameChildIds(doc, live.id).length || getFrameBuiltView(live.id);
    const shownNow = fresh && drawsBuild ? shownPage(fresh, makeId, canvasId, live.id, getFramePage(live.id)) : null;
    const entry = getSiteSelectionEntry();
    const want = structureRead(entry, fresh);
    return structureTarget({ entry, canvasId, frame: live, state: fresh, showing: shownNow?.path ?? null, read: want ? qc.getQueryData<SiteRead>(want.key) : undefined });
  };
  const send = async (action: StructureAction, captured: StructureTarget) => {
    if (sending.current || refreshing.current || cmd.busy) return;
    if (!sameTarget(captured, liveTarget(), action) || !canDo(captured, action)) {
      if (focusInMenu()) refocus.current = [control];
      closeStructure(); setOpen(false);
      return void showToast({ message: STALE_SELECTION });
    }
    sending.current = true;
    try {
      const out = await siteController(qc).attempt(captured.makeId, { kind: "change", expectRev: captured.rev, ops: structureOps(captured, action) });
      if (out.kind === "reserved") return;
      if (out.kind === "refused") {
        if (focusInMenu()) refocus.current = [() => menuItem(action), control];
        return void setAsking(null);
      }
      if (focusInMenu()) refocus.current = [control];
      clearSiteSelection(captured.seq);
      closeStructure();
      if (out.kind === "conflict") {
        setOpen(false); refreshing.current = true; setRefreshPending(true);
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

  const structureItems: ReactNode[] = [];
  if (asking)
    structureItems.push(
      <p key="struct-ask" role="status" className="w-0 min-w-full px-2.5 py-1 text-[13px] leading-[18px] text-[#e5e5e5]" data-testid={`site-bar-structure-question-${frame.id}`}>
        {removeQuestion(asking.target, asking.action)}
      </p>,
      <span key="ask-buttons" className="inline-flex items-center gap-1">
        <button type="button" className={btnPrimary} onClick={() => void send(asking.action, asking.target)} disabled={busy || refreshPending} data-testid={`site-bar-structure-confirm-${frame.id}`}>
          <Trash2 className="size-3.5" aria-hidden />Remove
        </button>
        <button ref={cancelRef} type="button" className={btn} onClick={cancelAsk} data-testid={`site-bar-structure-cancel-${frame.id}`}>Cancel</button>
      </span>,
    );
  else if (target?.legacy)
    structureItems.push(
      <p key="legacy" role="note" className={`${compact ? "w-0 min-w-full" : "w-[260px]"} px-2.5 py-1 text-[13px] leading-[18px] text-[#d4d4d4]`} data-testid={`site-bar-structure-legacy-${frame.id}`}>
        {LEGACY_HELP}
      </p>,
    );
  else if (target) {
    const item = (action: StructureAction, label: string, iconEl: ReactNode) => (
      <button key={action} type="button" className={btn} onClick={() => press(action)} disabled={busy || !canDo(target, action)} data-structure-action={action} data-testid={`site-bar-${action}-${frame.id}`}>
        {iconEl}{label}
      </button>
    );
    if (target.section)
      structureItems.push(
        item("remove-section", "Remove section", <Trash2 className="size-3.5" aria-hidden />),
        item("move-up", "Move up", <ArrowUp className="size-3.5" aria-hidden />),
        item("move-down", "Move down", <ArrowDown className="size-3.5" aria-hidden />),
      );
    structureItems.push(item("remove-element", "Remove element", <Trash2 className="size-3.5" aria-hidden />));
  }

  const exitButton = (
    <button key="interact" type="button" className={btnPrimary} onClick={interact} aria-keyshortcuts="Escape" data-site-interact-control="" data-testid={`site-bar-exit-${frame.id}`}>
      <LogOut className="size-3.5" aria-hidden />Exit
    </button>
  );
  const interactControl = interacting ? exitButton : (
    <button key="interact" type="button" className={btn} onClick={interact} aria-label={`Interact with the page in ${name}`} data-site-interact-control="" data-testid={`site-bar-interact-${frame.id}`}>
      <MousePointerClick className="size-3.5" aria-hidden />Interact
    </button>
  );

  const actions: ReactNode[] = [];
  if (canBuild)
    actions.push(
      <button key="build" type="button" className={btnPrimary} onClick={() => void build()} disabled={busy || !ready} data-testid={`site-bar-build-${frame.id}`}>
        {building ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Blocks className="size-3.5" aria-hidden />}
        {asks("again") ?? (rev > 0 ? "Build again" : "Build")}
      </button>,
    );
  if (canReplace)
    actions.push(
      <button key="replace" type="button" className={btn} onClick={() => void cmd.press(rev, undefined, "replace")} disabled={busy} data-testid={`site-bar-replace-${frame.id}`}>
        <Layers className="size-3.5" aria-hidden />{asks("replace") ?? "Replace from canvas"}
      </button>,
    );
  if (makeId && state)
    actions.push(<Link key="open" href={`/makes/site/${makeId}`} className={btn} data-testid={`site-bar-open-${frame.id}`}><Maximize2 className="size-3.5" aria-hidden />Open full</Link>);
  if (makeId && rev > 0)
    actions.push(
      <button key="export" type="button" className={btn} onClick={() => void exportSite()} disabled={busy} aria-label="Export the site folder" data-testid={`site-bar-export-${frame.id}`}>
        {cmd.pending === "export" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <FolderDown className="size-3.5" aria-hidden />}Export
      </button>,
    );
  if (unavailable)
    actions.push(
      <span key="unavailable" className="inline-flex h-7 items-center gap-1 px-2 text-[12px] leading-4 text-[#d4d4d4]" title="This site cannot be read from this canvas. Open the site panel." data-testid={`site-bar-unavailable-${frame.id}`}>
        <AlertTriangle className="size-3.5" aria-hidden />Unavailable
      </span>,
    );
  if (!frame.locked && !pageView)
    actions.push(<button key="ask" type="button" className={btn} onClick={ask} aria-label={`Ask the canvas chat about ${name}`} data-testid={`site-bar-ask-${frame.id}`}><MessageSquare className="size-3.5" aria-hidden />Ask</button>);
  if (pageView && makeId && viewState) {
    if (showing)
      actions.push(
        interactControl,
        <Link key="open" href={previewUrl(makeId, viewState.rev, showing.file)} target="_blank" rel="noopener noreferrer" className={btn} aria-label={`Open the ${showing.title || showing.path} page in a new tab`} data-testid={`site-bar-open-${frame.id}`}>
          <Maximize2 className="size-3.5" aria-hidden />Open full
        </Link>,
      );
    actions.push(
      siteOwner
        ? <button key="owner" type="button" className={seg} onClick={() => select?.([siteOwner.id])} data-testid={`site-bar-select-owner-${frame.id}`}>Select site owner</button>
        : <span key="owner" className="inline-flex h-7 items-center gap-1 px-2 text-[12px] leading-4 text-[#d4d4d4]" data-testid={`site-bar-owner-gone-${frame.id}`}>Site owner unavailable</span>,
    );
  }
  if (showing && state) {
    actions.push(
      interactControl,
      <button key="devices" type="button" className={cn(btn, "aria-pressed:bg-[#fdfdfd]/85 aria-pressed:text-[#0e0e0e]")} aria-pressed={devicesOn} onClick={() => setFrameDevices(frame.id, !devicesOn)} title="Tablet and phone beside the frame" data-testid={`site-bar-devices-${frame.id}`}>
        <MonitorSmartphone className="size-3.5" aria-hidden />Devices
      </button>,
    );
    if (state.pages.length > 1)
      actions.push(
        <span key="page" className="relative inline-flex shrink-0 items-center">
          <label className="sr-only" htmlFor={`site-bar-page-${frame.id}`}>Page shown in {name}</label>
          <select id={`site-bar-page-${frame.id}`} value={showing.path} onChange={(e) => pickPage(e.target.value)} className={cn(btn, "max-w-[160px] cursor-pointer appearance-none truncate bg-[#151515] pr-6")} data-testid={`site-bar-page-${frame.id}`}>
            {state.pages.map((p) => <option key={p.path} value={p.path}>{p.title || p.path}</option>)}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-[#a3a3a3]" aria-hidden />
        </span>,
      );
  }
  if (state && rev > 0 && state.pages.length > 1)
    actions.push(<button key="show-pages" type="button" className={seg} onClick={showAll} title="A frame for every page, right of this one" data-testid={`site-bar-show-pages-${frame.id}`}>Show all pages</button>);
  if (kids.length && makeId && (rev > 0 || built))
    actions.push(
      <div key="view" role="group" aria-label="Frame view" className="inline-flex items-center gap-0.5 rounded-full bg-[#fdfdfd]/5 p-0.5">
        <button type="button" className={seg} aria-pressed={!built} onClick={() => (setFrameBuiltView(frame.id, false), setFrameDevices(frame.id, false))} data-testid={`site-bar-source-${frame.id}`}>Source</button>
        <button type="button" className={seg} aria-pressed={built} onClick={() => setFrameBuiltView(frame.id, true)} data-testid={`site-bar-built-${frame.id}`}>Built</button>
      </div>,
    );
  if (hasStructure && compact) actions.push(...structureItems);
  else if (hasStructure)
    actions.push(
      <span key="structure" className="relative inline-flex shrink-0">
        <button
          ref={structTrigger} type="button" className={btn}
          aria-expanded={structOpen && structureItems.length > 0}
          aria-label={target ? `Section and element actions for ${name}` : `Section and element actions for ${name}: pick an element in Interact first`}
          title={target ? "Section and element actions" : "Pick an element in Interact first"}
          onClick={() => (structOpen ? closeStructure() : setStructOpen(true))}
          disabled={busy || (!target && !asking)}
          data-testid={`site-bar-structure-${frame.id}`}
        >
          {cmd.pending === "change" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <MoreHorizontal className="size-3.5" aria-hidden />}
        </button>
        {structOpen && structureItems.length ? (
          <div ref={structMenu} data-testid={`site-bar-structure-menu-${frame.id}`} className="absolute top-full right-0 mt-2 flex w-max flex-col items-stretch gap-1 rounded-[14px] border border-[#2f2f2f] bg-[#151515] p-1 shadow-lg">
            {structureItems}
          </div>
        ) : null}
      </span>,
    );
  if (frame.locked)
    actions.push(<span key="locked" className="inline-flex h-7 items-center gap-1 px-2 text-[12px] leading-4 text-[#a3a3a3]" data-testid={`site-bar-locked-${frame.id}`}><Lock className="size-3.5" aria-hidden />Locked</span>);

  const shown = actions.length > 0;
  const side = compact ? placeCompact(r, pill, px, others).side : null;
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
  }, [frame.id, shown, compact, side]);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!open || !el || !el.offsetWidth) return;
    setMenuSize((m) => (el.offsetWidth !== m.w || el.offsetHeight !== m.h ? { w: el.offsetWidth, h: el.offsetHeight } : m));
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const bar = barRef.current, own = frameEl(frame.id);
      if (!bar || !own) return;
      const controls = tabbables(bar);
      if (!controls.length) return;
      const rest = tabbables(document).filter((el) => !bar.contains(el));
      const after = rest[rest.indexOf(own) + 1] ?? null;
      const cur = document.activeElement;
      const to = !e.shiftKey && cur === own ? controls[0]! : e.shiftKey && cur === controls[0] ? own
        : !e.shiftKey && cur === controls[controls.length - 1] ? after : e.shiftKey && after && cur === after ? controls[controls.length - 1]! : null;
      if (!to) return;
      e.preventDefault(); to.focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [frame.id]);
  if (!actions.length) return null;

  const onKeyDown = (e: ReactKeyboardEvent) => backToFrame(e, frame.id, () => { setOpen(false); closeStructure(); if (makeId) cmd.cancelConfirm(); });
  const barProps = { ref: barRef, role: "toolbar" as const, "aria-label": `Site ${name}`, "data-testid": `site-bar-${frame.id}`, "data-hotkey-boundary": "", style: { transform: `scale(${px})` }, onPointerDown: stop, onWheel: stop, onKeyDown };

  if (!compact)
    return (
      <div className="absolute size-0" style={{ left: r.r, top: r.t - BAR_LIFT * px }}>
        <div {...barProps} className="pointer-events-auto absolute right-0 bottom-0 flex w-max origin-bottom-right items-center gap-1 rounded-[18px] border border-[#2f2f2f] bg-[#151515] p-1 text-[#fdfdfd] shadow-lg">{actions}</div>
      </div>
    );

  const spot = placeCompact(r, pill, px, others);
  const menuAt = placeMenu(spot.box, menuSize, px, r, others, view);
  return (
    <>
      <div aria-hidden data-testid={`site-bar-tie-${frame.id}`} className="absolute bg-[rgb(var(--brand))]" style={tieLine(r, spot.box, spot.side, px)} />
      <div className="absolute size-0" style={{ left: spot.box.l, top: spot.box.t }}>
        <div {...barProps} data-compact="" data-side={spot.side} className="pointer-events-auto absolute top-0 left-0 flex w-max origin-top-left items-center gap-1 rounded-[18px] border border-[rgb(var(--brand))] bg-[#151515] p-1 text-[#fdfdfd] shadow-lg">
          <button ref={toggle} type="button" className={btn} aria-expanded={open} aria-label={`Site actions for ${name}`} onClick={() => setOpen((o) => !o)} data-testid={`site-bar-more-${frame.id}`}>
            {building || cmd.pending === "export" || chatRunning ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <MoreHorizontal className="size-3.5" aria-hidden />}Site
          </button>
          {interacting && !open ? exitButton : null}
          {open ? (
            <div ref={menuRef} data-testid={`site-bar-menu-${frame.id}`} className="absolute flex w-max flex-col items-stretch gap-1 rounded-[14px] border border-[#2f2f2f] bg-[#151515] p-1 shadow-lg" style={{ left: menuAt.x, top: menuAt.y }}>
              {actions}
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

function tieLine(frame: Box, c: Box, side: string, px: number): { left: number; top: number; width: number; height: number } {
  const t = 2 * px, clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  if (side === "right" || side === "left") {
    const y = clamp((c.t + c.b) / 2, frame.t, frame.b);
    return { left: side === "right" ? frame.r : c.r, top: y - t / 2, width: Math.max(0, (side === "right" ? c.l : frame.l) - (side === "right" ? frame.r : c.r)), height: t };
  }
  const x = clamp((c.l + c.r) / 2, frame.l, frame.r);
  const from = side.startsWith("above") ? c.b : frame.b;
  return { left: x - t / 2, top: from, width: t, height: Math.max(0, (side.startsWith("above") ? frame.t : c.t) - from) };
}

function StartCard({ canvasId, frame, zoom, px }: { canvasId: string; frame: FrameNode; zoom: number; px: number }) {
  const binding = useSiteBinding(frame.makeId);
  const cmd = useSiteCommands(frame.makeId ?? "");
  const starter = useSiteStart(canvasId, frame.id);
  const chatRunning = useFrameChatRunning(canvasId, frame.id);
  const session = useChatSession(canvasScope(canvasId));
  const [text, setText] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [fullH, setFullH] = useState(0);
  const field = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const w = frame.width * zoom, h = frame.height * zoom;
  const variant = cardVariant(w, h, fullH);
  useLayoutEffect(() => {
    const el = form.current;
    if (variant === "full" && el?.offsetHeight && el.offsetHeight !== fullH) setFullH(el.offsetHeight);
  });
  if (frame.makeId && (!binding.data || binding.gone || !owns(binding.data, frame.makeId, canvasId, frame.id) || binding.data.rev > 0)) return null;
  if (cmd.busy || starter.pending || chatRunning || w < 120 || h < 60) return null;
  const r = rectOf(frame), centre = { left: (r.l + r.r) / 2, top: (r.t + r.b) / 2 };

  if (variant === "hint")
    return (
      <div className="absolute size-0" style={centre}>
        <p data-testid={`site-start-hint-${frame.id}`} className="absolute top-0 left-0 w-max max-w-[220px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#151515]/90 px-3 py-1.5 text-center text-[12px] leading-4 text-[#d4d4d4]" style={{ transform: `translate(-50%, -50%) scale(${px})` }}>
          Zoom in to start this site here, or press Ask.
        </p>
      </div>
    );
  const compact = variant === "compact";
  const limit = promptLimitText(text, AGENT_MESSAGE_MAX);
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
      <form
        ref={form} data-testid={`site-start-card-${frame.id}`} aria-label={`Start the site ${frame.name || ""}`.trim()}
        data-hotkey-boundary="" data-compact={compact || undefined}
        className={cn("pointer-events-auto absolute top-0 left-0 flex flex-col rounded-[16px] border border-[#2f2f2f] bg-[#151515] text-[#fdfdfd] shadow-xl", compact ? "gap-2 p-3" : "gap-3 p-4")}
        style={{ width: Math.min(CARD_W, w - 24), transform: `translate(-50%, -50%) scale(${px})` }}
        onPointerDown={(e) => {
          e.stopPropagation();
          if ((e.target as Element).closest("button, textarea, label")) return;
          e.preventDefault();
          frameEl(frame.id)?.dispatchEvent(new PointerEvent("pointerdown", e.nativeEvent));
        }}
        onKeyDown={(e) => backToFrame(e, frame.id)}
        onSubmit={(e) => (e.preventDefault(), submit())}
      >
        {compact ? null : (
          <div className="flex flex-col gap-1">
            <h2 className="text-[15px] leading-5 font-medium">Start this site</h2>
            <p className="text-[13px] leading-[18px] text-[#a3a3a3]">Say what it is for. The canvas chat builds it into this frame.</p>
          </div>
        )}
        <label className="sr-only" htmlFor={`site-start-field-${frame.id}`}>What should this site be?</label>
        <textarea
          ref={field} id={`site-start-field-${frame.id}`} aria-invalid={limit.over || undefined}
          aria-describedby={limit.text ? `site-start-limit-${frame.id}` : undefined}
          rows={compact ? 2 : 3} value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) (e.preventDefault(), submit()); }}
          placeholder={compact ? "Start this site: a site for…" : "A site for…"}
          className="w-full resize-none rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2.5 py-2 text-[16px] leading-[22px] text-[#fdfdfd] transition-colors duration-100 placeholder:text-[#737373] focus:border-[#737373] focus:outline-none"
          data-testid={`site-start-field-${frame.id}`}
        />
        {limit.text ? (
          <p id={`site-start-limit-${frame.id}`} data-testid={`site-start-limit-${frame.id}`} role={limit.over ? "alert" : "status"} className={cn("text-xs tabular-nums", limit.over ? "text-amber-200" : "text-[#a3a3a3]")}>
            {limit.text}
          </p>
        ) : null}
        {compact ? null : (
          <ul className="flex flex-col gap-1" aria-label="Starters">
            {STARTERS.map((s, i) => (
              <li key={s}>
                <button type="button" className={cn("w-full rounded-[10px] px-2.5 py-1.5 text-left text-[13px] leading-[18px] text-[#d4d4d4] transition-colors duration-over hover:bg-[#fdfdfd]/5 hover:text-[#fdfdfd]", focusRing)} onClick={() => (setText(s), field.current?.focus())} data-testid={`site-start-starter-${i}`}>
                  {s}
                </button>
              </li>
            ))}
          </ul>
        )}
        {note ? <p role="status" className="text-[13px] leading-[18px] text-amber-200" data-testid={`site-start-note-${frame.id}`}>{note}</p> : null}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] leading-4 text-[#737373]">{session.busy ? "The chat is answering…" : "Enter to start"}</span>
          <button type="submit" className={btnPrimary} disabled={!text.trim() || limit.over} data-testid={`site-start-send-${frame.id}`}>
            <Sparkles className="size-3.5" aria-hidden />Start
          </button>
        </div>
      </form>
    </div>
  );
}

function FrameStatus({ canvasId, frame, empty, zoom, px, start, shown }: {
  canvasId: string; frame: FrameNode; empty: boolean; zoom: number; px: number; start: FrameStart | null; shown: boolean;
}) {
  const qc = useQueryClient();
  const cmd = useSiteCommands(frame.makeId ?? "");
  const starter = useSiteStart(canvasId, frame.id);
  const session = useChatSession(canvasScope(canvasId));
  const binding = useSiteBinding(start ? frame.makeId : null);
  const [expanded, setExpanded] = useState(false);
  const turn = start ? (session.turns.find((t): t is AssistantTurn => t.id === start.turnId && t.role === "assistant") ?? null) : null;
  const built = !!turn && turn.parts.some((p) => p.kind === "tool" && p.name === "build_site" && p.status === "ok");
  const doneMake = turn && turn.status !== "running" && built ? frame.makeId : null;
  const [readAfter, setReadAfter] = useState<string | null>(null);
  useEffect(() => {
    if (!doneMake) return;
    let live = true;
    void qc.refetchQueries({ queryKey: siteKey(doneMake), exact: true }).finally(() => live && setReadAfter(doneMake));
    return () => void (live = false);
  }, [qc, doneMake]);
  const waiting = binding.loading || (!!doneMake && readAfter !== doneMake);
  const state = !frame.makeId ? null : waiting ? undefined : binding.data && owns(binding.data, frame.makeId, canvasId, frame.id) ? binding.data : null;
  const outcome = turn && start ? startOutcome(turn, start, frame, state) : null;
  const isBuilt = outcome?.kind === "built";
  useEffect(() => { if (isBuilt) clearFrameStart(canvasId, frame.id); }, [isBuilt, canvasId, frame.id]);

  const step = frame.makeId && cmd.pending && STEP[cmd.pending] && cmd.pending !== "export"
    ? STEP[cmd.pending]!
    : starter.pending ? "Starting the site…" : turn?.status === "running" ? runLabel(turn, "build") : null;

  const problem: { text: string; next: string; dismiss: () => void; action?: { label: string; run: () => void } } | null =
    frame.makeId && cmd.needsRebuild
      ? { text: SITE_NEEDS_REBUILD.message, next: SITE_NEEDS_REBUILD.detail, dismiss: cmd.clearError, action: { label: SITE_NEEDS_REBUILD.action, run: () => void cmd.rebuildStored() } }
      : frame.makeId && cmd.error ? { text: cmd.error, next: NEXT[cmd.failed ?? "build-canvas"], dismiss: cmd.clearError }
      : starter.error ? { text: starter.error, next: "Press Build on the frame bar to try again.", dismiss: starter.clearError }
      : outcome?.kind === "problem" ? { text: outcome.text, next: outcome.next, dismiss: () => clearFrameStart(canvasId, frame.id) }
      : null;

  if (!shown || (!step && !problem)) return null;
  const r = rectOf(frame);
  const small = frame.width * zoom < STATUS_SMALL_W || frame.height * zoom < STATUS_SMALL_H;
  const maxW = Math.max(160, Math.min(360, frame.width * zoom - 24));
  if (step)
    return (
      <div
        data-testid={`site-frame-progress-${frame.id}`} data-compact={small || undefined} role="status" aria-live="polite" aria-label={small ? step : undefined}
        className="pointer-events-none absolute overflow-hidden"
        style={{ left: r.l, top: r.t, width: frame.width, height: frame.height, background: empty ? "rgba(21, 21, 21, 0.92)" : "rgba(21, 21, 21, 0.55)" }}
      >
        {empty && !small ? <Skeleton frame={frame} /> : null}
        <div className="absolute top-1/2 left-1/2 size-0">
          <span className={cn("absolute top-0 left-0 inline-flex w-max items-center gap-2 rounded-full border border-[#2f2f2f] bg-[#151515] text-[13px] leading-4 text-[#fdfdfd] shadow-lg", small ? "p-1.5" : "px-3 py-1.5")} style={{ transform: `translate(-50%, -50%) scale(${px})` }}>
            <Loader2 className="size-3.5 animate-spin" aria-hidden />{small ? null : step}
          </span>
        </div>
      </div>
    );
  if (!problem) return null;
  const card = (
    <div
      role="alert" data-testid={`site-frame-error-${frame.id}`} data-hotkey-boundary=""
      className="pointer-events-auto absolute bottom-0 left-0 flex origin-bottom items-start gap-2 rounded-[12px] border border-red-400/40 bg-[#2a0f12] px-3 py-2.5 text-[#fdfdfd] shadow-xl"
      style={{ width: maxW, transform: `translateX(-50%) scale(${px})`, transformOrigin: "bottom center" }}
      onPointerDown={stop} onKeyDown={(e) => backToFrame(e, frame.id, problem.dismiss)}
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-300" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="line-clamp-4 text-[13px] leading-[18px] break-words">{problem.text}</p>
        <p className="text-[12px] leading-4 text-[#d4d4d4]">{problem.next}</p>
        {problem.action ? <button type="button" className={cn(btnPrimary, "mt-1 self-start")} onClick={problem.action.run} data-testid={`site-frame-error-action-${frame.id}`}>{problem.action.label}</button> : null}
      </div>
      <button type="button" onClick={problem.dismiss} aria-label="Dismiss" className={cn("-mt-0.5 -mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[#d4d4d4] hover:bg-[#fdfdfd]/10 hover:text-[#fdfdfd]", focusRing)} data-testid={`site-frame-error-dismiss-${frame.id}`}>
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
  if (!small) return <div className="absolute size-0" style={{ left: (r.l + r.r) / 2, top: r.b - 12 * px }}>{card}</div>;
  return (
    <div className="absolute size-0" style={{ left: (r.l + r.r) / 2, top: (r.t + r.b) / 2 }}>
      {expanded ? <div className="absolute size-0" style={{ left: 0, top: -14 * px }}>{card}</div> : null}
      <button
        type="button" aria-expanded={expanded} aria-label={`Site problem: ${problem.text}`}
        data-testid={`site-frame-error-compact-${frame.id}`} data-hotkey-boundary=""
        className={cn("pointer-events-auto absolute top-0 left-0 inline-flex size-7 items-center justify-center rounded-full border border-red-400/40 bg-[#2a0f12] text-red-300 shadow-lg pointer-coarse:size-11", focusRing)}
        style={{ transform: `translate(-50%, -50%) scale(${px})` }}
        onPointerDown={stop} onClick={() => setExpanded((x) => !x)} onKeyDown={(e) => backToFrame(e, frame.id, () => setExpanded(false))}
      >
        <AlertTriangle className="size-4" aria-hidden />
      </button>
    </div>
  );
}

function Skeleton({ frame }: { frame: FrameNode }) {
  const u = Math.min(frame.width, frame.height * 1.6) / 40;
  const bar = "absolute rounded-[4px] bg-[#fdfdfd]/8 motion-safe:animate-pulse";
  return (
    <div aria-hidden className="absolute inset-0">
      <div className={bar} style={{ left: u * 2, top: u * 2, width: frame.width * 0.3, height: u * 1.2 }} />
      <div className={bar} style={{ right: u * 2, top: u * 2, width: frame.width * 0.2, height: u * 1.2 }} />
      <div className={bar} style={{ left: u * 2, top: u * 6, width: frame.width * 0.6, height: u * 3 }} />
      <div className={bar} style={{ left: u * 2, top: u * 10.5, width: frame.width * 0.45, height: u * 1.2 }} />
      {[0, 1, 2].map((i) => <div key={i} className={bar} style={{ left: u * 2 + i * ((frame.width - u * 4) / 3), top: u * 15, width: (frame.width - u * 4) / 3 - u, height: Math.min(frame.height * 0.3, u * 10) }} />)}
    </div>
  );
}
