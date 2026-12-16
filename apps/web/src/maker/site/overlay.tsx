"use client";
/**
 * Site frames on the canvas (S2a, one entry in MAKER_OVERLAYS). In world space above the frames, chrome at screen size
 * (sizes divided by zoom, the app-screen Play chip idiom):
 * - the frame bar above one selected site frame, right-aligned over its label row, outside the frame: Build or Build
 *   again, Open full, Export, Ask, and Source / Built for a frame with layers. Narrow screens and small on-screen
 *   frames get one compact "Site actions" control that opens the same buttons in place. A locked frame gets no
 *   mutating action (no Build, no Ask); multi-selection gets no bar.
 * - the start card inside a selected, unlocked, empty site frame that has no build yet: one prompt field and three
 *   starters; it sends through the one canvas chat (start.ts) with the frame as a snapshot taken at submit.
 * - progress (step text and a skeleton) and errors (plain words and the next step) drawn on the frame, for every site
 *   frame, from the shared action controller (keyed by make) and the frame's chat start (keyed by frame): they stay
 *   with the panel closed and show whatever is selected.
 * Every command goes through controller.ts, the same owner the panel uses: no hidden clicks on panel buttons.
 * The bar and the cards are hotkey boundaries and stop pointerdown, so the canvas keeps its keys and its marquee;
 * Escape in them puts focus back on the frame, which stays selected, and closes an open rebuild confirmation.
 * Review fixes (S2a fix batch):
 * - one busy state per frame (B5): the make's reservation, a Start in flight and the frame's chat start disable
 *   Build and Export on the bar, the card and the panel alike;
 * - Build asks, a second press (later than CONFIRM_ARM_MS, on the same revision) confirms (B4);
 * - the bar enables commands only for a make this canvas and frame own, and says "Unavailable" after a definitive
 *   refusal (W6, the S1 binding rule in binding.ts);
 * - status is drawn only for frames in view, as a small marker when the frame is small on screen; the job itself
 *   lives in the controller and the chat, and a frame with a chat start stays mounted so its outcome is read (W7);
 * - the compact control sits in free space next to its frame with a tie line, and its menu stays off the resize
 *   handles (W8, W9, place.ts); the bar's buttons follow the frame in the Tab order (W10);
 * - nothing is mounted in Google mode, where the canvas chat is not the person's own (W13).
 * S2b adds to the bar, for a frame that shows its build: Interact (Exit while a view of the frame is active), Devices
 * (tablet and phone beside the frame, interact-layer.tsx) and, with more than one page, a page menu. Interact itself
 * lives in interact.ts and interact-layer.tsx.
 * S3a-2a: "Show all pages" on the owner's bar creates the missing page-view frames (one undo step). A page view's bar
 * offers Interact, Open full (its page) and "Select site owner" only; a view gets no start card and no status.
 * S3b-2b decision 10: for an element picked in the frame's preview, Remove section, Move up, Move down and Remove
 * element (structure.ts). The full bar holds them behind one More trigger, shown whenever the unlocked owner frame
 * shows its build (never because of a pick), and its width is part of the fold threshold; the compact bar lists them
 * in its Site menu. A remove asks once; a move or a confirmed remove rechecks the pick first and sends the rev that
 * was clicked.
 */
import { frameChildIds, getFrame, isSitePageView, setFrameMake, showSitePages } from "@stash/doc";
import { AGENT_MESSAGE_MAX, SITE_NEEDS_REBUILD, type FrameNode, type NativeNode, type SiteRead } from "@stash/schema";
import { useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { AlertTriangle, ArrowDown, ArrowUp, Blocks, ChevronDown, FolderDown, Layers, Loader2, Lock, LogOut, Maximize2, MessageSquare, MonitorSmartphone, MoreHorizontal, MousePointerClick, Sparkles, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useAgentCapabilities } from "@/agent-ui/capabilities";
import { promptLimitText } from "@/agent-ui/dock/Composer";
import { beginGesture } from "@/canvas/gesture";
import type * as Y from "yjs";
import type { AssistantTurn } from "@/agent-ui/thread";
import { useChatSession } from "@/agent-ui/store";
import Link from "@/lib/auth/scoped-link";
import { cn } from "@/lib/cn";
import { openAgentDock } from "@/library/hotkeys";
import { showToast } from "@/library/Toast";
import type { MakerOverlay, MakerOverlayProps } from "../types";
import { drawableState, owns, resolveFramePage, shownPage, useSiteBinding, viewOwner } from "./binding";
import { previewUrl, siteApi } from "./client";
import { siteController, useSiteCommands, useSiteStart, type SitePending } from "./controller";
import { canvasSourced, replaceQuestion } from "./versions";
import { getFrameBuiltView, getFramePage, setFrameBarWidth, setFrameBuiltView, setFrameDevices, setFramePage, useDevicesFrame, useFrameBuiltView, useFramePage } from "./frame-view";
import { enterInteract, exitInteract, useActivePreview } from "./interact";
import { FrameDevices, InteractLayer } from "./interact-layer";
import { CARD_W, cardVariant, overlaps, placeCompact, placeMenu, type Box, type Size } from "./place";
import { STALE_SELECTION } from "./recheck";
import { clearSiteSelection, getSiteSelectionEntry, useSiteSelectionEntry } from "./selection-store";
import { canDo, LEGACY_HELP, offersStructure, removeQuestion, sameTarget, structureOps, structureRead, structureTarget, type StructureAction, type StructureTarget } from "./structure";
import { runLabel } from "./SitePlanner";
import { canvasScope, clearFrameStart, startInFrame, startOutcome, useCanvasStarts, useFrameChatRunning, type FrameStart } from "./start";
import { siteKey } from "./useSite";

/** Screen px from the frame's top edge to the bar's bottom edge: on the label row, right-aligned (A1's Play chip idiom),
 *  clear of the corner resize handles (18px, centred on the edge) and below the canvas status chips that the fitted
 *  view keeps above every frame. */
const BAR_LIFT = 12;
/** Below this on-screen frame width the bar folds into one control. */
const BAR_FULL_MIN = 440;
/** The rendered width of "Replace from canvas" on the full bar plus the bar's 4 px gap: 169 + 4 screen px, measured in the 1440 preview. */
const BAR_REPLACE_W = 173;
/** The full bar's structure-actions trigger (icon only) plus the bar's 4 px gap: 34 + 4 screen px (S3b-2b). */
const BAR_MORE_W = 38;
/** Below this on-screen frame size, progress and errors draw as a small marker (W7). */
const STATUS_SMALL_W = 200;
const STATUS_SMALL_H = 120;
/** The compact control and its menu before they are measured (screen px). */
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

const btn =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[13px] pointer-coarse:h-11 pointer-coarse:min-w-11 leading-4 text-[#e5e5e5] transition-colors duration-over hover:bg-[#fdfdfd]/10 hover:text-[#fdfdfd] focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50";
const btnPrimary =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-[#fdfdfd] px-3 pointer-coarse:h-11 pointer-coarse:min-w-11 text-[13px] leading-4 font-medium text-[#0e0e0e] transition-colors duration-over hover:bg-[#fdfdfd]/85 focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[#151515] focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50";
const seg =
  "inline-flex h-6 shrink-0 items-center rounded-full px-2.5 pointer-coarse:h-11 pointer-coarse:min-w-11 text-[12px] leading-4 font-medium text-[#d4d4d4] transition-colors duration-over hover:text-[#fdfdfd] focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:outline-none aria-pressed:bg-[#fdfdfd]/85 aria-pressed:text-[#0e0e0e]";

const rectOf = (f: FrameNode): Box => ({ l: f.left - f.width / 2, t: f.top - f.height / 2, r: f.left + f.width / 2, b: f.top + f.height / 2 });
const frameEl = (frameId: string) => document.querySelector<HTMLElement>(`[data-testid="maker-frame-${CSS.escape(frameId)}"]`);
const TABBABLE = 'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';
const tabbables = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter((el) => !el.closest("[inert]"));
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
/** Escape inside site chrome: focus back on the frame (it stays selected), not the canvas's clear-selection. */
function backToFrame(e: ReactKeyboardEvent, frameId: string, before?: () => void) {
  if (e.key !== "Escape") return;
  e.stopPropagation();
  e.preventDefault();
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
  // Google mode (W13): the canvas chat and the site commands are the operator's, not the person's on this page.
  return useAgentCapabilities().authorityKey === null ? <SiteFrames {...props} /> : null;
};

function SiteFrames({ canvasId, doc, frames, childrenOf, selected, zoom, view, select, undo }: MakerOverlayProps) {
  const px = 1 / Math.max(zoom, 0.01);
  const starts = useCanvasStarts(canvasId);
  const devicesFrame = useDevicesFrame();
  const sites = frames.filter((f) => f.makeType === "site" && f.visible !== false);
  const ownerOf = (id: string) => frames.find((f) => f.id === id);
  if (!sites.length) return <InteractLayer canvasId={canvasId} doc={doc} frames={frames} childrenOf={childrenOf} selected={selected} zoom={zoom} view={view} select={select} />;
  const withDevices = devicesFrame ? sites.find((f) => f.id === devicesFrame) : undefined;
  const only = selected.size === 1 ? sites.find((f) => selected.has(f.id)) : undefined;
  const onlyKids = only ? (childrenOf.get(only.id) ?? []) : [];
  const viewBox = view ? { l: view.left, t: view.top, r: view.right, b: view.bottom } : null;
  const inView = (f: FrameNode) => !viewBox || overlaps(rectOf(f), viewBox);
  const others = only ? frames.filter((f) => f.id !== only.id && f.visible !== false).map(rectOf) : [];
  return (
    <div data-testid="site-frame-overlay" className="pointer-events-none absolute top-0 left-0" style={{ width: 0, height: 0 }}>
      <InteractLayer canvasId={canvasId} doc={doc} frames={frames} childrenOf={childrenOf} selected={selected} zoom={zoom} view={view} select={select} />
      {withDevices ? (
        <FrameDevices key={`devices-${withDevices.id}`} canvasId={canvasId} frame={withDevices} kids={childrenOf.get(withDevices.id)?.length ?? 0} zoom={zoom} view={view} select={select} />
      ) : null}
      {sites.map((f) =>
        !isSitePageView(f) && (inView(f) || starts.has(f.id)) ? (
          <FrameStatus key={f.id} canvasId={canvasId} frame={f} empty={!childrenOf.get(f.id)?.length} zoom={zoom} px={px} start={starts.get(f.id) ?? null} shown={inView(f)} />
        ) : null,
      )}
      {only && !only.locked && !onlyKids.length && !isSitePageView(only) ? <StartCard key={`start-${only.id}`} canvasId={canvasId} frame={only} zoom={zoom} px={px} /> : null}
      {only && (only.makeId || !isSitePageView(only)) ? (
        <FrameBar key={`bar-${only.id}`} canvasId={canvasId} doc={doc} frame={only} kids={onlyKids} zoom={zoom} px={px} others={others} view={viewBox} ownerOf={ownerOf} select={select} undo={undo} />
      ) : null}
    </div>
  );
}

function FrameBar({
  canvasId,
  doc,
  frame,
  kids,
  zoom,
  px,
  others,
  view,
  ownerOf,
  select,
  undo,
}: {
  canvasId: string;
  doc: Y.Doc;
  frame: FrameNode;
  kids: readonly NativeNode[];
  zoom: number;
  px: number;
  others: readonly Box[];
  /** The visible canvas in world units, when known: the open menu stays inside it. */
  view: Box | null;
  /** The frame on this canvas with an id (a page view's owner lookup). */
  ownerOf: (frameId: string) => FrameNode | undefined;
  select?: (ids: string[]) => void;
  undo?: Y.UndoManager | null;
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
  // S3b-2b: the full bar's structure menu, and the remove waiting for its yes (captured at the first click).
  const [structOpen, setStructOpen] = useState(false);
  const [asking, setAsking] = useState<{ action: "remove-section" | "remove-element"; target: StructureTarget } | null>(null);
  const sending = useRef(false);
  // Fix batch WARN 6: focus moves only with the person's place in the menu. `refocus` names where focus goes after
  // the next draw (the first candidate still drawn and enabled, else the frame).
  const cancelRef = useRef<HTMLButtonElement>(null);
  const structTrigger = useRef<HTMLButtonElement>(null);
  const structMenu = useRef<HTMLDivElement>(null);
  const refocus = useRef<Array<() => HTMLElement | null | undefined> | null>(null);
  // A 409 refreshes the state; until that settles, no structure action is confirmed (fix batch WARN 5).
  const refreshing = useRef(false);
  const [refreshPending, setRefreshPending] = useState(false);
  const picked = useSiteSelectionEntry();
  const [pill, setPill] = useState<Size>(PILL_EST);
  const [menuSize, setMenuSize] = useState<Size>(MENU_EST);
  const toggle = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // W6: a make is trusted only when its state is this canvas's and this frame's; a definitive refusal or a state that
  // belongs elsewhere makes it unavailable. Until the state answers, commands stay off.
  // S3a-2a: a page view is never a make owner, even when the make record names it (B3); it reads its site through
  // the presentation rule (binding.ts).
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
  // S3b-1 decision 13: a site built from frames also offers Replace from canvas.
  const canReplace = canBuild && !!makeId && !!state && rev > 0 && kids.length > 0 && canvasSourced(state);
  // S2b: the build drawn on the frame now (Built view or a frame without layers), at the page chosen here.
  // A page view: its own page (S3a-2a).
  const showing = pageView
    ? viewPage && "page" in viewPage
      ? viewPage.page
      : null
    : state && makeId && (!kids.length || built)
      ? shownPage(state, makeId, canvasId, frame.id, chosenPage)
      : null;
  // S3b-2b: the structure trigger is there whenever this owner frame shows its build, with or without a pick.
  const hasStructure = offersStructure(frame, state, showing?.path ?? null);
  // The full bar stays while it fits with Replace and the structure trigger too; below that it folds into the Site
  // control (review FRAMEBAR). Width only: a pick never folds the bar.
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
    // A pick on another page is not an element of this one (decision 13): the canvas selection of this frame goes.
    setFramePage(frame.id, path);
    const picked = getSiteSelectionEntry();
    if (picked && picked.owner.surface === "canvas" && picked.owner.frameId === frame.id) clearSiteSelection(picked.seq);
  };

  // Decision 2: views for every other page, in one undo step; the owner goes back to its home page. The canvas's
  // gesture boundary keeps that step apart from a local edit just before or after (fix batch W2).
  const showAll = () => {
    if (!state) return;
    const end = beginGesture(undo);
    try {
      const made = showSitePages(doc, frame.id, state.pages, "local-user");
      pickPage("index");
      if (!made.length) showToast({ message: "Every page already has a frame." });
    } catch (e) {
      showToast({ message: e instanceof Error ? e.message : "Could not show the pages." });
    } finally {
      end();
    }
  };

  const build = async () => {
    // A build that would replace changes asks; a second press on the same revision confirms (B4). The panel's Build
    // again makes the same press.
    if (makeId) return void (await cmd.press(rev));
    // A frame with layers and no make yet: start the make (shared with the panel's Start), then build from frames.
    const id = await starter.start(frame.name.trim() || "Site", (m) => setFrameMake(doc, frame.id, m, "local-user"));
    if (id) await siteController(qc).build(id);
  };
  // Ask and Export close the compact menu; Build keeps it open so its "Replace N edits?" confirmation stays in view.
  // Export puts focus back on the menu toggle (W10), not on the page body.
  const exportSite = async () => {
    if (open) {
      setOpen(false);
      toggle.current?.focus();
    }
    const res = await cmd.exportSite(rev);
    if (res) showToast({ message: `Version ${res.rev} exported: ${res.files.length} file${res.files.length === 1 ? "" : "s"} in ${res.folder}` });
  };
  const ask = () => {
    // Ask is about this frame: a site element picked in another make's preview is not sent with it.
    const picked = getSiteSelectionEntry();
    if (picked && picked.owner.makeId !== makeId) clearSiteSelection(picked.seq);
    setOpen(false);
    openAgentDock();
  };

  const asks = (choice: "again" | "replace") => (cmd.confirmFor === choice ? replaceQuestion(cmd.confirm) : null);

  // S3b-2b decision 10: the pick's target on this frame now, and the actions on it.
  // Remove element needs the writer's listing of the picked fragment at the picked rev (fix batch WARN 3).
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
  /** The control that stays when the structure menu closes: the Site control folded, the structure trigger wide. */
  const control = () => (compact ? toggle.current : structTrigger.current);
  const menuItem = (action: StructureAction) => barRef.current?.querySelector<HTMLElement>(`[data-structure-action="${action}"]`);
  /** Whether focus is in the structure menu (wide) or the Site menu (folded) now. */
  const focusInMenu = () => {
    const at = document.activeElement;
    return !!at && (!!structMenu.current?.contains(at) || !!menuRef.current?.contains(at));
  };
  // A question takes focus on its Cancel (the safe answer).
  useLayoutEffect(() => {
    if (asking) cancelRef.current?.focus();
  }, [asking]);
  useLayoutEffect(() => {
    const want = refocus.current;
    if (!want) return;
    refocus.current = null;
    const usable = (el: HTMLElement | null | undefined) => (el && el.isConnected && !(el as HTMLButtonElement).disabled ? el : null);
    (want.map((f) => usable(f())).find(Boolean) ?? frameEl(frame.id))?.focus();
  });
  /** Cancel: wide, the structure menu closes and focus returns to its trigger; folded, the Site menu shows its list
   *  again with focus on the item that asked. */
  const cancelAsk = () => {
    const from = asking?.action;
    setAsking(null);
    if (!compact) setStructOpen(false);
    refocus.current = compact && from ? [() => menuItem(from), control] : [control];
  };
  // A menu left open by a pick that has gone closes; an open question stays, so its Remove answers "pick it again".
  const hasTarget = !!target;
  const isAsking = !!asking;
  useEffect(() => {
    if (!hasTarget && !isAsking) setStructOpen(false);
  }, [hasTarget, isAsking]);
  /** The target as it is now, read live, never from the last render: the frame from the document (a peer may have
   *  hidden, locked or rebound it, or a source layer arrived), its view and page from their stores, the state the
   *  frame may draw from the cache, the shown page by the same rule as the render, and the pick from the store. */
  const liveTarget = (): StructureTarget | null => {
    const live = getFrame(doc, frame.id);
    if (!live || live.visible === false || live.makeType !== "site" || isSitePageView(live) || !makeId || live.makeId !== makeId) return null;
    const drawable = drawableState(qc, makeId);
    const fresh = drawable && owns(drawable, makeId, canvasId, live.id) ? drawable : null;
    const drawsBuild = !frameChildIds(doc, live.id).length || getFrameBuiltView(live.id);
    const shownNow = fresh && drawsBuild ? shownPage(fresh, makeId, canvasId, live.id, getFramePage(live.id)) : null;
    const entry = getSiteSelectionEntry();
    const want = structureRead(entry, fresh);
    const read = want ? qc.getQueryData<SiteRead>(want.key) : undefined;
    return structureTarget({ entry, canvasId, frame: live, state: fresh, showing: shownNow?.path ?? null, read });
  };
  const send = async (action: StructureAction, captured: StructureTarget) => {
    if (sending.current || refreshing.current || cmd.busy) return;
    if (!sameTarget(captured, liveTarget(), action) || !canDo(captured, action)) {
      if (focusInMenu()) refocus.current = [control];
      closeStructure();
      setOpen(false);
      return void showToast({ message: STALE_SELECTION });
    }
    sending.current = true;
    try {
      const out = await siteController(qc).attempt(captured.makeId, { kind: "change", expectRev: captured.rev, ops: structureOps(captured, action) });
      // Not sent (another write holds the make): the question stays for another try.
      if (out.kind === "reserved") return;
      // Refused (422 and the like): the frame's notice says why; the question is consumed, the pick stays.
      if (out.kind === "refused") {
        if (focusInMenu()) refocus.current = [() => menuItem(action), control];
        return void setAsking(null);
      }
      // Done, or a stale rev: the pick is consumed (its element moved or went, or its rev is gone); a newer pick stays.
      if (focusInMenu()) refocus.current = [control];
      clearSiteSelection(captured.seq);
      closeStructure();
      if (out.kind === "conflict") {
        setOpen(false);
        refreshing.current = true;
        setRefreshPending(true);
        void out.refreshed.finally(() => ((refreshing.current = false), setRefreshPending(false)));
        return;
      }
      showToast({ message: `${out.res.version.note}. Version ${out.res.version.rev} is live in the preview.` });
    } finally {
      sending.current = false;
    }
  };
  const press = (action: StructureAction) => {
    if (!target || !canDo(target, action)) return;
    if (action === "remove-section" || action === "remove-element") return setAsking({ action, target });
    void send(action, target);
  };
  const structureItems: ReactNode[] = [];
  if (asking)
    structureItems.push(
      // w-0 min-w-full: the question wraps at the width the menu's other items set and never widens it, so the
      // compact Site menu keeps its placement (a wider menu was moved under the side panel).
      <p key="ask" role="status" className="w-0 min-w-full px-2.5 py-1 text-[13px] leading-[18px] text-[#e5e5e5]" data-testid={`site-bar-structure-question-${frame.id}`}>
        {removeQuestion(asking.target, asking.action)}
      </p>,
      <span key="ask-buttons" className="inline-flex items-center gap-1">
        <button type="button" className={btnPrimary} onClick={() => void send(asking.action, asking.target)} disabled={busy || refreshPending} data-testid={`site-bar-structure-confirm-${frame.id}`}>
          <Trash2 className="size-3.5" aria-hidden />
          Remove
        </button>
        <button ref={cancelRef} type="button" className={btn} onClick={cancelAsk} data-testid={`site-bar-structure-cancel-${frame.id}`}>
          Cancel
        </button>
      </span>,
    );
  else if (target?.legacy)
    structureItems.push(
      // Folded, it wraps at the Site menu's width like the question; wide, it is the menu's only child, so it sets
      // its own readable width (a w-0 note there collapsed to a 20 px column, last batch R2).
      <p key="legacy" role="note" className={`${compact ? "w-0 min-w-full" : "w-[260px]"} px-2.5 py-1 text-[13px] leading-[18px] text-[#d4d4d4]`} data-testid={`site-bar-structure-legacy-${frame.id}`}>
        {LEGACY_HELP}
      </p>,
    );
  else if (target) {
    const item = (action: StructureAction, label: string, icon: ReactNode) => (
      <button key={action} type="button" className={btn} onClick={() => press(action)} disabled={busy || !canDo(target, action)} data-structure-action={action} data-testid={`site-bar-${action}-${frame.id}`}>
        {icon}
        {label}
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
  const actions: ReactNode[] = [];
  if (canBuild)
    actions.push(
      <button key="build" type="button" className={btnPrimary} onClick={() => void build()} disabled={busy || !ready} data-testid={`site-bar-build-${frame.id}`}>
        {building ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Blocks className="size-3.5" aria-hidden />}
        {asks("again") ?? (rev > 0 ? "Build again" : "Build")}
      </button>,
    );
  // S3b-1 decision 13: a site built from frames regenerates from them only by this named action, which asks first.
  if (canReplace)
    actions.push(
      <button key="replace" type="button" className={btn} onClick={() => void cmd.press(rev, undefined, "replace")} disabled={busy} data-testid={`site-bar-replace-${frame.id}`}>
        <Layers className="size-3.5" aria-hidden />
        {asks("replace") ?? "Replace from canvas"}
      </button>,
    );
  if (makeId && state)
    actions.push(
      <Link key="open" href={`/makes/site/${makeId}`} className={btn} data-testid={`site-bar-open-${frame.id}`}>
        <Maximize2 className="size-3.5" aria-hidden />
        Open full
      </Link>,
    );
  if (makeId && rev > 0)
    actions.push(
      <button key="export" type="button" className={btn} onClick={() => void exportSite()} disabled={busy} aria-label="Export the site folder" data-testid={`site-bar-export-${frame.id}`}>
        {cmd.pending === "export" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <FolderDown className="size-3.5" aria-hidden />}
        Export
      </button>,
    );
  if (unavailable)
    actions.push(
      <span
        key="unavailable"
        className="inline-flex h-7 items-center gap-1 px-2 text-[12px] leading-4 text-[#d4d4d4]"
        title="This site cannot be read from this canvas. Open the site panel."
        data-testid={`site-bar-unavailable-${frame.id}`}
      >
        <AlertTriangle className="size-3.5" aria-hidden />
        Unavailable
      </span>,
    );
  if (!frame.locked && !pageView)
    actions.push(
      <button key="ask" type="button" className={btn} onClick={ask} aria-label={`Ask the canvas chat about ${name}`} data-testid={`site-bar-ask-${frame.id}`}>
        <MessageSquare className="size-3.5" aria-hidden />
        Ask
      </button>,
    );
  const interactControl =
    interacting ? (
      <button key="interact" type="button" className={btnPrimary} onClick={interact} aria-keyshortcuts="Escape" data-site-interact-control="" data-testid={`site-bar-exit-${frame.id}`}>
        <LogOut className="size-3.5" aria-hidden />
        Exit
      </button>
    ) : (
      <button key="interact" type="button" className={btn} onClick={interact} aria-label={`Interact with the page in ${name}`} data-site-interact-control="" data-testid={`site-bar-interact-${frame.id}`}>
        <MousePointerClick className="size-3.5" aria-hidden />
        Interact
      </button>
    );
  if (pageView && makeId && viewState) {
    if (showing)
      actions.push(
        interactControl,
        <Link
          key="open"
          href={previewUrl(makeId, viewState.rev, showing.file)}
          target="_blank"
          rel="noopener noreferrer"
          className={btn}
          aria-label={`Open the ${showing.title || showing.path} page in a new tab`}
          data-testid={`site-bar-open-${frame.id}`}
        >
          <Maximize2 className="size-3.5" aria-hidden />
          Open full
        </Link>,
      );
    actions.push(
      siteOwner ? (
        <button key="owner" type="button" className={seg} onClick={() => select?.([siteOwner.id])} data-testid={`site-bar-select-owner-${frame.id}`}>
          Select site owner
        </button>
      ) : (
        <span key="owner" className="inline-flex h-7 items-center gap-1 px-2 text-[12px] leading-4 text-[#d4d4d4]" data-testid={`site-bar-owner-gone-${frame.id}`}>
          Site owner unavailable
        </span>
      ),
    );
  }
  if (showing && state) {
    actions.push(
      interacting ? (
        <button key="interact" type="button" className={btnPrimary} onClick={interact} aria-keyshortcuts="Escape" data-site-interact-control="" data-testid={`site-bar-exit-${frame.id}`}>
          <LogOut className="size-3.5" aria-hidden />
          Exit
        </button>
      ) : (
        <button key="interact" type="button" className={btn} onClick={interact} aria-label={`Interact with the page in ${name}`} data-site-interact-control="" data-testid={`site-bar-interact-${frame.id}`}>
          <MousePointerClick className="size-3.5" aria-hidden />
          Interact
        </button>
      ),
      <button
        key="devices"
        type="button"
        className={cn(btn, "aria-pressed:bg-[#fdfdfd]/85 aria-pressed:text-[#0e0e0e]")}
        aria-pressed={devicesOn}
        onClick={() => setFrameDevices(frame.id, !devicesOn)}
        title="Tablet and phone beside the frame"
        data-testid={`site-bar-devices-${frame.id}`}
      >
        <MonitorSmartphone className="size-3.5" aria-hidden />
        Devices
      </button>,
    );
    if (state.pages.length > 1)
      actions.push(
        <span key="page" className="relative inline-flex shrink-0 items-center">
          <label className="sr-only" htmlFor={`site-bar-page-${frame.id}`}>
            Page shown in {name}
          </label>
          <select
            id={`site-bar-page-${frame.id}`}
            value={showing.path}
            onChange={(e) => pickPage(e.target.value)}
            className={cn(btn, "max-w-[160px] cursor-pointer appearance-none truncate bg-[#151515] pr-6")}
            data-testid={`site-bar-page-${frame.id}`}
          >
            {state.pages.map((p) => (
              <option key={p.path} value={p.path}>
                {p.title || p.path}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-[#a3a3a3]" aria-hidden />
        </span>,
      );
  }
  if (state && rev > 0 && state.pages.length > 1)
    actions.push(
      <button key="show-pages" type="button" className={seg} onClick={showAll} title="A frame for every page, right of this one" data-testid={`site-bar-show-pages-${frame.id}`}>
        Show all pages
      </button>,
    );
  // A gone make has no usable rev; the toggle stays while Built is shown so the person can get back to Source.
  if (kids.length && makeId && (rev > 0 || built))
    actions.push(
      <div key="view" role="group" aria-label="Frame view" className="inline-flex items-center gap-0.5 rounded-full bg-[#fdfdfd]/5 p-0.5">
        <button type="button" className={seg} aria-pressed={!built} onClick={() => (setFrameBuiltView(frame.id, false), setFrameDevices(frame.id, false))} data-testid={`site-bar-source-${frame.id}`}>
          Source
        </button>
        <button type="button" className={seg} aria-pressed={built} onClick={() => setFrameBuiltView(frame.id, true)} data-testid={`site-bar-built-${frame.id}`}>
          Built
        </button>
      </div>,
    );
  // S3b-2b: the structure actions. Compact: in the Site menu, for a qualifying pick. Full: one More trigger, there
  // whenever the frame offers them; it opens only for a qualifying pick.
  if (hasStructure && compact) actions.push(...structureItems);
  else if (hasStructure)
    actions.push(
      <span key="structure" className="relative inline-flex shrink-0">
        <button
          ref={structTrigger}
          type="button"
          className={btn}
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
          <div
            ref={structMenu}
            data-testid={`site-bar-structure-menu-${frame.id}`}
            className="absolute top-full right-0 mt-2 flex w-max flex-col items-stretch gap-1 rounded-[14px] border border-[#2f2f2f] bg-[#151515] p-1 shadow-lg"
          >
            {structureItems}
          </div>
        ) : null}
      </span>,
    );
  if (frame.locked)
    actions.push(
      <span key="locked" className="inline-flex h-7 items-center gap-1 px-2 text-[12px] leading-4 text-[#a3a3a3]" data-testid={`site-bar-locked-${frame.id}`}>
        <Lock className="size-3.5" aria-hidden />
        Locked
      </span>,
    );
  const shown = actions.length > 0;
  const side = compact ? placeCompact(r, pill, px, others).side : null;
  // Publish the bar's screen width (it is scaled by 1/zoom, so its layout width is screen px) for the label row. The
  // compact control measures itself; it publishes its width only when it sits above the frame's right end (on the
  // label row, S2b: Exit widens it), and hides the label when it sits above the left end.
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
  // W10: the bar's buttons come right after their frame in the Tab order (the overlay is drawn after every frame).
  // Tab on the frame enters the bar, Tab past its last button goes on to what followed the frame, and Shift+Tab
  // walks the same way back.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const bar = barRef.current;
      const own = frameEl(frame.id);
      if (!bar || !own) return;
      const controls = tabbables(bar);
      if (!controls.length) return;
      const rest = tabbables(document).filter((el) => !bar.contains(el));
      const after = rest[rest.indexOf(own) + 1] ?? null;
      const active = document.activeElement;
      let to: HTMLElement | null = null;
      if (!e.shiftKey && active === own) to = controls[0]!;
      else if (e.shiftKey && active === controls[0]) to = own;
      else if (!e.shiftKey && active === controls[controls.length - 1]) to = after;
      else if (e.shiftKey && after && active === after) to = controls[controls.length - 1]!;
      if (!to) return;
      e.preventDefault();
      to.focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [frame.id]);
  if (!actions.length) return null;

  const onKeyDown = (e: ReactKeyboardEvent) =>
    backToFrame(e, frame.id, () => {
      setOpen(false);
      closeStructure();
      if (makeId) cmd.cancelConfirm();
    });

  if (!compact)
    return (
      <div className="absolute size-0" style={{ left: r.r, top: r.t - BAR_LIFT * px }}>
        <div
          ref={barRef}
          role="toolbar"
          aria-label={`Site ${name}`}
          data-testid={`site-bar-${frame.id}`}
          data-hotkey-boundary=""
          className="pointer-events-auto absolute right-0 bottom-0 flex w-max origin-bottom-right items-center gap-1 rounded-[18px] border border-[#2f2f2f] bg-[#151515] p-1 text-[#fdfdfd] shadow-lg"
          style={{ transform: `scale(${px})` }}
          onPointerDown={stop}
          onWheel={stop}
          onKeyDown={onKeyDown}
        >
          {actions}
        </div>
      </div>
    );

  // W8: the compact control in free space beside its frame, tied to it by a short line in the selection colour.
  const spot = placeCompact(r, pill, px, others);
  const tie = tieLine(r, spot.box, spot.side, px);
  const menuAt = placeMenu(spot.box, menuSize, px, r, others, view);
  return (
    <>
      <div aria-hidden data-testid={`site-bar-tie-${frame.id}`} className="absolute bg-[rgb(var(--brand))]" style={tie} />
      <div className="absolute size-0" style={{ left: spot.box.l, top: spot.box.t }}>
        <div
          ref={barRef}
          role="toolbar"
          aria-label={`Site ${name}`}
          data-testid={`site-bar-${frame.id}`}
          data-compact=""
          data-side={spot.side}
          data-hotkey-boundary=""
          className="pointer-events-auto absolute top-0 left-0 flex w-max origin-top-left items-center gap-1 rounded-[18px] border border-[rgb(var(--brand))] bg-[#151515] p-1 text-[#fdfdfd] shadow-lg"
          style={{ transform: `scale(${px})` }}
          onPointerDown={stop}
          onWheel={stop}
          onKeyDown={onKeyDown}
        >
          <button
            ref={toggle}
            type="button"
            className={btn}
            aria-expanded={open}
            aria-label={`Site actions for ${name}`}
            onClick={() => setOpen((o) => !o)}
            data-testid={`site-bar-more-${frame.id}`}
          >
            {building || cmd.pending === "export" || chatRunning ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <MoreHorizontal className="size-3.5" aria-hidden />}
            Site
          </button>
          {interacting && !open ? (
            <button type="button" className={btnPrimary} onClick={interact} aria-keyshortcuts="Escape" data-site-interact-control="" data-testid={`site-bar-exit-${frame.id}`}>
              <LogOut className="size-3.5" aria-hidden />
              Exit
            </button>
          ) : null}
          {open ? (
            // W9: placed off the frame's resize handles (place.ts), over the fewest other frames.
            <div
              ref={menuRef}
              data-testid={`site-bar-menu-${frame.id}`}
              className="absolute flex w-max flex-col items-stretch gap-1 rounded-[14px] border border-[#2f2f2f] bg-[#151515] p-1 shadow-lg"
              style={{ left: menuAt.x, top: menuAt.y }}
            >
              {actions}
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

/** The short line from the compact control to its frame's edge (world units, 2 screen px thick). */
function tieLine(frame: Box, c: Box, side: string, px: number): { left: number; top: number; width: number; height: number } {
  const t = 2 * px;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  if (side === "right" || side === "left") {
    const y = clamp((c.t + c.b) / 2, frame.t, frame.b);
    const from = side === "right" ? frame.r : c.r;
    const to = side === "right" ? c.l : frame.l;
    return { left: from, top: y - t / 2, width: Math.max(0, to - from), height: t };
  }
  const x = clamp((c.l + c.r) / 2, frame.l, frame.r);
  const from = side.startsWith("above") ? c.b : frame.b;
  const to = side.startsWith("above") ? frame.t : c.t;
  return { left: x - t / 2, top: from, width: t, height: Math.max(0, to - from) };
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
  const w = frame.width * zoom;
  const h = frame.height * zoom;
  const variant = cardVariant(w, h, fullH);
  // W11: the full card's real height decides between full and compact; measured only while the full card is drawn.
  useLayoutEffect(() => {
    const el = form.current;
    if (variant !== "full" || !el || !el.offsetHeight) return;
    if (el.offsetHeight !== fullH) setFullH(el.offsetHeight);
  });
  // B1/B3: the card builds only into this frame as it is now: no make, or a rev-0 draft this canvas and frame own.
  // A frame with a build, a make that is not readable as ours, or a run on the frame (B5) gets no card.
  if (frame.makeId) {
    const state = binding.data;
    if (!state || binding.gone || !owns(state, frame.makeId, canvasId, frame.id) || state.rev > 0) return null;
  }
  if (cmd.busy || starter.pending || chatRunning) return null;
  if (w < 120 || h < 60) return null;
  const r = rectOf(frame);
  const centre = { left: (r.l + r.r) / 2, top: (r.t + r.b) / 2 };

  // The full card when its measured height fits; a compact card (field and Start only) from 240 x 150, e.g. a
  // fitted desktop frame on a 390 px phone; below that a hint.
  if (variant === "hint")
    return (
      <div className="absolute size-0" style={centre}>
        <p
          data-testid={`site-start-hint-${frame.id}`}
          className="absolute top-0 left-0 w-max max-w-[220px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#151515]/90 px-3 py-1.5 text-center text-[12px] leading-4 text-[#d4d4d4]"
          style={{ transform: `translate(-50%, -50%) scale(${px})` }}
        >
          Zoom in to start this site here, or press Ask.
        </p>
      </div>
    );
  const compact = variant === "compact";
  const limit = promptLimitText(text, AGENT_MESSAGE_MAX);

  const submit = () => {
    if (limit.over) return;
    // The snapshot (B1): this frame and the make it holds now (none, or its rev-0 draft). The server refuses a build
    // when either has changed by the time the chat builds.
    const submitted = text;
    const result = startInFrame({
      canvasId,
      frameId: frame.id,
      makeId: frame.makeId,
      text: submitted,
      onSettled: ({ refused }) => {
        if (!refused) setText((cur) => (cur === submitted ? "" : cur));
      },
    });
    if (result === "sent") return setNote(null);
    if (result === "empty") return field.current?.focus();
    if (result === "too-long") return;
    setNote(result === "busy" ? "The canvas chat is still answering. Wait for it, or stop it in the chat, then press Start again." : "The canvas chat is not available on this page.");
  };

  return (
    <div className="absolute size-0" style={centre}>
      <form
        ref={form}
        data-testid={`site-start-card-${frame.id}`}
        aria-label={`Start the site ${frame.name || ""}`.trim()}
        data-hotkey-boundary=""
        data-compact={compact || undefined}
        className={cn("pointer-events-auto absolute top-0 left-0 flex flex-col rounded-[16px] border border-[#2f2f2f] bg-[#151515] text-[#fdfdfd] shadow-xl", compact ? "gap-2 p-3" : "gap-3 p-4")}
        style={{ width: Math.min(CARD_W, w - 24), transform: `translate(-50%, -50%) scale(${px})` }}
        onPointerDown={(e) => {
          e.stopPropagation();
          if ((e.target as Element).closest("button, textarea, label")) return;
          // The overlay is a sibling of the frame. Let the frame start its normal captured drag.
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
        <label className="sr-only" htmlFor={`site-start-field-${frame.id}`}>
          What should this site be?
        </label>
        <textarea
          ref={field}
          id={`site-start-field-${frame.id}`}
          aria-invalid={limit.over || undefined}
          aria-describedby={limit.text ? `site-start-limit-${frame.id}` : undefined}
          rows={compact ? 2 : 3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) (e.preventDefault(), submit());
          }}
          placeholder={compact ? "Start this site: a site for…" : "A site for…"}
          className="w-full resize-none rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2.5 py-2 text-[16px] leading-[22px] text-[#fdfdfd] transition-colors duration-100 placeholder:text-[#737373] focus:border-[#737373] focus:outline-none"
          data-testid={`site-start-field-${frame.id}`}
        />
        {limit.text ? (
          <p
            id={`site-start-limit-${frame.id}`}
            data-testid={`site-start-limit-${frame.id}`}
            role={limit.over ? "alert" : "status"}
            className={cn("text-xs tabular-nums", limit.over ? "text-amber-200" : "text-[#a3a3a3]")}
          >
            {limit.text}
          </p>
        ) : null}
        {compact ? null : (
          <ul className="flex flex-col gap-1" aria-label="Starters">
            {STARTERS.map((s, i) => (
              <li key={s}>
                <button
                  type="button"
                  className="w-full rounded-[10px] px-2.5 py-1.5 text-left text-[13px] leading-[18px] text-[#d4d4d4] transition-colors duration-over hover:bg-[#fdfdfd]/5 hover:text-[#fdfdfd] focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:outline-none"
                  onClick={() => (setText(s), field.current?.focus())}
                  data-testid={`site-start-starter-${i}`}
                >
                  {s}
                </button>
              </li>
            ))}
          </ul>
        )}
        {note ? (
          <p role="status" className="text-[13px] leading-[18px] text-amber-200" data-testid={`site-start-note-${frame.id}`}>
            {note}
          </p>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] leading-4 text-[#737373]">{session.busy ? "The chat is answering…" : "Enter to start"}</span>
          <button type="submit" className={btnPrimary} disabled={!text.trim() || limit.over} data-testid={`site-start-send-${frame.id}`}>
            <Sparkles className="size-3.5" aria-hidden />
            Start
          </button>
        </div>
      </form>
    </div>
  );
}

function FrameStatus({
  canvasId,
  frame,
  empty,
  zoom,
  px,
  start,
  shown,
}: {
  canvasId: string;
  frame: FrameNode;
  empty: boolean;
  zoom: number;
  px: number;
  start: FrameStart | null;
  shown: boolean;
}) {
  const qc = useQueryClient();
  const cmd = useSiteCommands(frame.makeId ?? "");
  const starter = useSiteStart(canvasId, frame.id);
  const session = useChatSession(canvasScope(canvasId));
  const binding = useSiteBinding(start ? frame.makeId : null);
  const [expanded, setExpanded] = useState(false);
  const turn = start ? (session.turns.find((t): t is AssistantTurn => t.id === start.turnId && t.role === "assistant") ?? null) : null;
  const built = !!turn && turn.parts.some((p) => p.kind === "tool" && p.name === "build_site" && p.status === "ok");
  // W14: the outcome comes from the frame's own make and rev, not from the chat alone. The state counts once it is
  // this canvas's and frame's. A build by the chat changes the make outside this page's commands, so once the turn
  // ends the state is read again, and the outcome waits for that read.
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
  // A start that built its frame is done (W3): nothing is left to show for it.
  const isBuilt = outcome?.kind === "built";
  useEffect(() => {
    if (isBuilt) clearFrameStart(canvasId, frame.id);
  }, [isBuilt, canvasId, frame.id]);

  let step: string | null = null;
  if (frame.makeId && cmd.pending && STEP[cmd.pending] && cmd.pending !== "export") step = STEP[cmd.pending]!;
  else if (starter.pending) step = "Starting the site…";
  else if (turn?.status === "running") step = runLabel(turn, "build");

  let problem: { text: string; next: string; dismiss: () => void; action?: { label: string; run: () => void } } | null = null;
  // S3b-1 decision 11: a version that cannot be edited in place gets its named state and its one action.
  if (frame.makeId && cmd.needsRebuild)
    problem = { text: SITE_NEEDS_REBUILD.message, next: SITE_NEEDS_REBUILD.detail, dismiss: cmd.clearError, action: { label: SITE_NEEDS_REBUILD.action, run: () => void cmd.rebuildStored() } };
  else if (frame.makeId && cmd.error) problem = { text: cmd.error, next: NEXT[cmd.failed ?? "build-canvas"], dismiss: cmd.clearError };
  else if (starter.error) problem = { text: starter.error, next: "Press Build on the frame bar to try again.", dismiss: starter.clearError };
  else if (outcome?.kind === "problem") problem = { text: outcome.text, next: outcome.next, dismiss: () => clearFrameStart(canvasId, frame.id) };
  // W7: the status is drawn with its frame; a culled frame draws nothing while its job runs on.
  if (!shown || (!step && !problem)) return null;

  const r = rectOf(frame);
  const small = frame.width * zoom < STATUS_SMALL_W || frame.height * zoom < STATUS_SMALL_H;
  const maxW = Math.max(160, Math.min(360, frame.width * zoom - 24));
  if (step)
    return (
      <div
        data-testid={`site-frame-progress-${frame.id}`}
        data-compact={small || undefined}
        role="status"
        aria-live="polite"
        aria-label={small ? step : undefined}
        className="pointer-events-none absolute overflow-hidden"
        style={{ left: r.l, top: r.t, width: frame.width, height: frame.height, background: empty ? "rgba(21, 21, 21, 0.92)" : "rgba(21, 21, 21, 0.55)" }}
      >
        {empty && !small ? <Skeleton frame={frame} /> : null}
        <div className="absolute top-1/2 left-1/2 size-0">
          <span
            className={cn(
              "absolute top-0 left-0 inline-flex w-max items-center gap-2 rounded-full border border-[#2f2f2f] bg-[#151515] text-[13px] leading-4 text-[#fdfdfd] shadow-lg",
              small ? "p-1.5" : "px-3 py-1.5",
            )}
            style={{ transform: `translate(-50%, -50%) scale(${px})` }}
          >
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            {small ? null : step}
          </span>
        </div>
      </div>
    );
  if (!problem) return null;
  const card = (
    <div
      role="alert"
      data-testid={`site-frame-error-${frame.id}`}
      data-hotkey-boundary=""
      className="pointer-events-auto absolute bottom-0 left-0 flex origin-bottom items-start gap-2 rounded-[12px] border border-red-400/40 bg-[#2a0f12] px-3 py-2.5 text-[#fdfdfd] shadow-xl"
      style={{ width: maxW, transform: `translateX(-50%) scale(${px})`, transformOrigin: "bottom center" }}
      onPointerDown={stop}
      onKeyDown={(e) => backToFrame(e, frame.id, problem.dismiss)}
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-300" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="line-clamp-4 text-[13px] leading-[18px] break-words">{problem.text}</p>
        <p className="text-[12px] leading-4 text-[#d4d4d4]">{problem.next}</p>
        {problem.action ? (
          <button type="button" className={cn(btnPrimary, "mt-1 self-start")} onClick={problem.action.run} data-testid={`site-frame-error-action-${frame.id}`}>
            {problem.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        onClick={problem.dismiss}
        aria-label="Dismiss"
        className="-mt-0.5 -mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-[#d4d4d4] hover:bg-[#fdfdfd]/10 hover:text-[#fdfdfd] focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:outline-none"
        data-testid={`site-frame-error-dismiss-${frame.id}`}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
  if (!small) return <div className="absolute size-0" style={{ left: (r.l + r.r) / 2, top: r.b - 12 * px }}>{card}</div>;
  // A small frame gets a marker on its centre that opens the full message above it.
  return (
    <div className="absolute size-0" style={{ left: (r.l + r.r) / 2, top: (r.t + r.b) / 2 }}>
      {expanded ? <div className="absolute size-0" style={{ left: 0, top: -14 * px }}>{card}</div> : null}
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`Site problem: ${problem.text}`}
        data-testid={`site-frame-error-compact-${frame.id}`}
        data-hotkey-boundary=""
        className="pointer-events-auto absolute top-0 left-0 inline-flex size-7 items-center justify-center rounded-full border border-red-400/40 bg-[#2a0f12] text-red-300 shadow-lg focus-visible:ring-2 focus-visible:ring-[#fdfdfd]/60 focus-visible:outline-none pointer-coarse:size-11"
        style={{ transform: `translate(-50%, -50%) scale(${px})` }}
        onPointerDown={stop}
        onClick={() => setExpanded((x) => !x)}
        onKeyDown={(e) => backToFrame(e, frame.id, () => setExpanded(false))}
      >
        <AlertTriangle className="size-4" aria-hidden />
      </button>
    </div>
  );
}

/** A page-shaped placeholder in world units: header, hero, three cards. Static under reduced motion. */
function Skeleton({ frame }: { frame: FrameNode }) {
  const u = Math.min(frame.width, frame.height * 1.6) / 40;
  const bar = "absolute rounded-[4px] bg-[#fdfdfd]/8 motion-safe:animate-pulse";
  return (
    <div aria-hidden className="absolute inset-0">
      <div className={bar} style={{ left: u * 2, top: u * 2, width: frame.width * 0.3, height: u * 1.2 }} />
      <div className={bar} style={{ right: u * 2, top: u * 2, width: frame.width * 0.2, height: u * 1.2 }} />
      <div className={bar} style={{ left: u * 2, top: u * 6, width: frame.width * 0.6, height: u * 3 }} />
      <div className={bar} style={{ left: u * 2, top: u * 10.5, width: frame.width * 0.45, height: u * 1.2 }} />
      {[0, 1, 2].map((i) => (
        <div key={i} className={bar} style={{ left: u * 2 + i * ((frame.width - u * 4) / 3), top: u * 15, width: (frame.width - u * 4) / 3 - u, height: Math.min(frame.height * 0.3, u * 10) }} />
      ))}
    </div>
  );
}
