"use client";
import {
  addCard, agentOrigin, CARD_SIZE, createUndoManager, deletedGroup, DETACH_META, duplicate, findFreeCentre,
  get as getEntity, getFrame, groupMemberIds, groupNodes, listCards, listGroups, listItemNodes, listLivePanels, liveGroupOf, LOCAL, lockedPartOf,
  markMembershipStep, membershipUndoProblem, ops, partBase, pinWidgetPanel, placedSize, referenceTargetProblem, renameGroup, reorder,
  reorderInFrame, replaceItemNode, replaceItemProblem, setBounds, setGroup, setGroupProblem, setItemParts, setLocked,
  setReference, setText, toWorld, trackMembership, undoStepItemIds, ungroup,
  type GroupInfo, type ItemNode, type OpOrigin, type ReferencePatch,
} from "@stash/doc";
import {
  appPath, CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, cardLabel, ClientCommandSchema, FRAME_EDGE_MAX, ItemSummarySchema, PartSnapshotSchema,
  TRAY_WIDTH, WORLD_LIMIT, type CanvasCardNode as CanvasCard, type CanvasItemNode, type CanvasToolDef, type CardKind, type ClientCommand, type ItemSummary,
  type LayerNode, type StashItem,
} from "@stash/schema";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { motion, useReducedMotion } from "motion/react";
import {
  ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Check, Circle, Film, Layers, Library, ListChecks, Lock, LockOpen,
  Magnet, Maximize2, Minus, PanelBottom, PanelLeft, PanelRight, PanelTop, Pipette, Plus, RotateCcw, Scissors, Slash, Sparkles, Square, StickyNote, Trash2, Type, Unlink,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type * as Y from "yjs";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { markReceiptUndone } from "@/agent-ui/store";
import { openCanvasChat } from "@/agent-ui/dock/canvas-draft";
import { PIN_WIDTH } from "@/agent-ui/dock/DockShell";
import { clearFileIn, fileIn, onScreen } from "@/agent-ui/dock/fileIn";
import { EO, REDUCED } from "@/agent-ui/dock/motion";
import { visibleBand } from "@/agent-ui/dock/visibleBand";
import { RecipeMenu } from "@/agent-ui/RecipeMenu";
import { useFrameReview } from "@/agent-ui/review/FrameReview";
import { ResultCardActionsContext, type ResultCardActions } from "@/agent-ui/thread/actions";
import type { RequestScope } from "@/app/(library)/(browse)/new/_lib/client";
import { installStashApi } from "@/contracts";
import { LivePanelNode } from "@/genui/canvas/LivePanelNode";
import { pinFrameFor, registerPinHost } from "@/genui/canvas/pin";
import { installLivePanelQa } from "@/genui/canvas/qa";
import { useLivePanels } from "@/genui/canvas/useLivePanels";
import { KIND_RENDERERS } from "@/kinds/registry";
import { AGENT_DOCK_KEY, openAgentDock } from "@/library/hotkeys";
import { showToast } from "@/library/Toast";
import { cardToMotion, motionBlock } from "@/maker-canvas/card-to-motion";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { layersOutside, membershipItemIds, membershipNodes, moveTargetFor, settleFrameMove } from "@/maker-canvas/frame-move";
import { DragOutPreview, FrameLayer } from "@/maker-canvas/FrameLayer";
import { insertIntoFrame, newFrame, type InsertKind } from "@/maker-canvas/insert";
import { Inspector, NARROW_PX } from "@/maker-canvas/Inspector";
import { itemDragOver } from "@/maker-canvas/ItemDrop";
import { layerLabel } from "@/maker-canvas/layer-label";
import { NewFrameMenu } from "@/maker-canvas/NewFrameMenu";
import { nearTargets, sameGuides, snapActive, snapBox, snapMove, snapResize, snapThreshold, unionBox, worldBox, type Guide, type SnapBox } from "@/maker-canvas/snap";
import { useLibraryFonts } from "@/maker-canvas/useLibraryFonts";
import { readMakerNodes, useMakerNodes } from "@/maker-canvas/useMakerNodes";
import { MakerPanelHost } from "@/maker/MakerPanelHost";
import { frameLocalBox } from "@/maker/node-css";
import { MAKER_OVERLAYS, MAKER_PANELS } from "@/maker/registry";
import { isInteracting } from "@/maker/site/interact";
import { beginItemDrop, dropOnTarget, ITEM_DROP_ATTR } from "@/maker/site/item-drop";
import { frameDropTarget } from "@/maker/site/page-view";
import { placeInGroups, resolveGroup, type AddSelection, type GroupResult } from "@/tray/placement";
import { TRAY_DRAG_MAX } from "@/tray/selection";
import { cn } from "@/lib/cn";
import { Button, EmptyState, IconButton, Tooltip } from "@/ui";
import { AGENT_RUN_EVENT, createAgentUndo, undoAgentRun, type AgentRunNotice } from "./agent-undo";
import { CanvasDots } from "./CanvasDots";
import { CanvasNode, fetchItem, itemQueryKey } from "./CanvasNode";
import { STASH_ITEM_MIME } from "./CanvasTray";
import { CanvasCardNode } from "./cards/CanvasCardNode";
import { canScrollBy, guardSwipeBack } from "./back-swipe";
import { FLOAT } from "./chrome";
import { CLIENT_COMMAND_EVENT, matchesToolShortcut, normalizeBuiltInRef, useCanvasChrome, type ClientCommandEventDetail, type ClientCommandResponse } from "./chrome-config";
import { interactWithPreview } from "./client-command";
import { contentRect, cullNodes, nodeRect, revealViewport } from "./cull";
import { currentRequestScope, droppedFiles, dropNotice, hasFiles, ingestFiles, installFileDropGuard, placeDropped, recheckCreated, splitDroppedFiles, type CreatedBatch, type DropFailure, type DropTarget } from "./file-drop";
import { CanvasAnnotationMarkers, CanvasAnnotationOverlay, useCanvasAnnotations } from "./CanvasAnnotations";
import { FramePoint, useFramePoint } from "./FramePoint";
import { beginGesture, beginMoveGesture, marqueeHits, pinchViewport, rectFrom, unionIds } from "./gesture";
import { Handles } from "./Handles";
import type { CanvasHostProps } from "./index";
import { BOTTOM_RAIL_HEIGHT, DOCK_GAP, dockInsets, dockLayout, INSPECT_CHIP_WIDTH, inspectorYields, railWidth, sidebarFit, toolbarCentre } from "./layout";
import { partCaption, partCaptionText, partRatios, partSnapshot } from "./part";
import { rememberCanvas } from "./recent";
import { ReferenceEditor } from "./ReferenceEditor";
import { dropOnGroup, groupAt, GroupOutline, SelectionTools, titleInView } from "./ReferenceGroups";
import { boundsFromBox, boundsOf, boxOf, groupLocksRatio, isMediaNode, resizeBox, resizeGroup, type Box, type Handle } from "./resize";
import { scriptApi } from "./script-api";
import { CanvasRail, ChromeToolIcon, CustomRailTool, RailButton, ZoomScrubButton } from "./sidebar/CanvasRail";
import { CanvasSidebar } from "./sidebar/CanvasSidebar";
import { RailMoreMenu, type MoreItem } from "./sidebar/RailMoreMenu";
import { readRailOffset, readRailPosition, writeRailOffset, writeRailPosition, type RailEdge, type RailPosition } from "./sidebar/state";
import { useCanvasSidebar } from "./sidebar/useCanvasSidebar";
import { canvasEmpty, statusLabel } from "./status-label";
import { cacheFromItem, cacheFromSummary, summaryFromItem } from "./summary";
import { OFFLINE_SAVE_FAILED_MESSAGE, REFUSED_MESSAGE, REFUSED_PENDING_MESSAGE, REFUSED_STOPPED_MESSAGE, useCanvasDoc, useItemNodes } from "./useCanvasDoc";
import { useChrome } from "./useChrome";
import { useLiveCanvas } from "./useLiveCanvas";
import { composing, errMsg, on, scaledSize, useDocStore } from "./utils";
import { centredViewport, clampZoom, fitInsets, fitViewport, screenToWorld, visibleWorldRect, zoomAt, type Rect, type Size, type Viewport } from "./viewport";

export { TRAY_DRAG_MAX };
export const SNAP_STORAGE_KEY = "stash:canvas-snap";

type ArrangeWhere = "front" | "back" | "forward" | "backward";
type Pt = { x: number; y: number };
type CanvasHostTestProps = { doc?: Y.Doc; initialViewport?: Viewport; viewportSize?: Size; trayOpen?: boolean };
type Drag =
  | { kind: "pan"; pointerId: number; x: number; y: number; vp: Viewport }
  | { kind: "marquee"; pointerId: number; x: number; y: number; base: string[] }
  | { kind: "move"; pointerId: number; x: number; y: number; ids: string[]; clicked: string | null; moved: boolean; end: () => void; takeBack: () => void; snap?: { id: string; start: SnapBox }; frames: boolean; groups?: GroupInfo[]; settling?: boolean; x0: number; y0: number; z0: number; raw0: Pt; alt: boolean; on: boolean; applied: Pt; peer?: boolean; hold?: string[]; noDrop?: boolean; focusInput?: HTMLInputElement; renameGroupId?: string }
  | { kind: "locked"; pointerId: number; x: number; y: number; name: string; told: boolean; clicked: string | null; moved: boolean }
  | { kind: "resize"; pointerId: number; x: number; y: number; id: string; handle: Handle; box: Box; end: () => void; takeBack: () => void; last?: { x: number; y: number; shift: boolean; alt: boolean; on: boolean }; peer?: boolean; stale?: boolean }
  | { kind: "group"; pointerId: number; x: number; y: number; handle: Handle; bounds: Box; boxes: { id: string; box: Box }[]; allMedia: boolean; end: () => void; takeBack: () => void; peer?: boolean; stale?: boolean }
  | { kind: "pinch"; a: number; b: number; a0: Pt; b0: Pt; vp: Viewport };
interface FileDropJob { id: number; doc: Y.Doc; batch: CreatedBatch; failed: DropFailure[]; refused: string[]; target: DropTarget; scope: RequestScope; readGen: number; rereads: number }

const AGENT = agentOrigin("window"), SNAP_KEY = "s", ANNOTATE_KEY = "c", ARRANGE_LOCK_KEY = "l", TRAY_DROP_STEP = 440, PIN_HANDLE = 9, PHONE_RAIL_BOTTOM = 76, PHONE_RAIL_MIN = 3 * 44 + 4;
const FALLBACK_SIZE = { width: 1280, height: 800 }, NO_CARDS: CanvasCard[] = [];
const STALE_CANVAS = "this canvas was reloaded; the change was not made (read window.stash.canvas again)";
const MEDIA_PREFIX = () => appPath("/media/x").slice(0, -"/media/x".length);
const PANNABLE = '[data-testid="canvas-world"]', PANEL_SEL = '[data-testid="canvas-tray"], [data-testid="canvas-rail"], [data-hotkey-boundary]';
const TEXT_ENTRY = "textarea, [contenteditable]:not([contenteditable=false]), input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=tel], input[type=password], input[type=number]";
const FIELD_SEL = "input, textarea, select, [contenteditable]:not([contenteditable=false])", CONTROL_SEL = "button, a[href], [role=button], [role=menuitem], [role=option], [role=radio], [role=tab]";
const ALERT_CLS = cn(FLOAT, "max-w-[min(20rem,calc(100vw-1.5rem))] rounded-card px-4 py-3 text-sm [overflow-wrap:anywhere] text-destructive");
const HELD_NOTICE = "did nothing while a drag was held. Try again.", OFFLINE_NOTICE = "you are offline. Nothing was placed.";
const STALE_NOTICE = "Resize: someone else moved or resized this. Release and try again.";
const BOX_KEYS = new Set(["left", "top", "width", "height", "scaleX", "scaleY", "angle", "parentId"]);
const RUN_VIEW_KEYS = new Set(["viewTitle", "viewNote", "viewSampleText", "viewFontSize", "viewFontWeight", "viewAxes", "viewTrimIn", "viewTrimOut", "viewScroll"]);
const SNAPSHOT_PARTS = new Set(["palette", "swatches", "prompt", "text", "body"]);
const NARROW_MOVED_REFS = new Set(["zoom-out", "zoom-in", "fit", "snap"]);

const artboards = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>("artboards");
const nodeMaps = (doc: Y.Doc) => [doc.getMap("artboards"), doc.getMap("sections")];
const owns = (d: Drag, id: number) => (d.kind === "pinch" ? d.a === id || d.b === id : d.pointerId === id);
const ownsCapture = (d: { kind: string } | null) => !!d && (d.kind === "move" || d.kind === "resize" || d.kind === "group" || d.kind === "pinch");
const releaseCapture = (host: HTMLElement | null, id: number) => { if (host?.hasPointerCapture?.(id)) host.releasePointerCapture(id); };
const hitEl = (x: number, y: number) => (typeof document.elementFromPoint === "function" ? document.elementFromPoint(x, y) : null);
const isLockedNode = (doc: Y.Doc, id: string) => ((doc.getMap("artboards").get(id) ?? doc.getMap("sections").get(id)) as { get?: (k: string) => unknown } | undefined)?.get?.("locked") === true;
const panelCanScroll = (el: HTMLElement | null, dy: number) => !!el && el.scrollHeight > el.clientHeight && (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0);
const readCards = (doc: Y.Doc) => { const c = listCards(doc); return c.length ? c : NO_CARDS; };

function saveCardField(host: HTMLElement | null) {
  const el = document.activeElement;
  if (el instanceof HTMLElement && host?.contains(el) && ((el.matches("input, textarea") && el.closest("[data-card-id], [data-group-title]")) || el.matches('[data-testid^="maker-text-editor-"]'))) el.blur();
}

function changesBox(e: Y.YEvent<Y.AbstractType<unknown>>, ids: ReadonlySet<string>): boolean {
  if (!("keysChanged" in e)) return false;
  const keys = [...(e as Y.YMapEvent<unknown>).keysChanged];
  return !e.path.length ? keys.some((k) => ids.has(k)) : e.path.length === 1 && ids.has(String(e.path[0])) && keys.some((k) => BOX_KEYS.has(k));
}

function useHostSize(ref: React.RefObject<HTMLElement | null>, fixed?: Size): Size {
  const [size, setSize] = useState<Size>(fixed ?? FALLBACK_SIZE);
  useLayoutEffect(() => {
    if (fixed) return setSize(fixed);
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      setSize(r.width > 0 && r.height > 0 ? { width: r.width, height: r.height } : typeof window !== "undefined" ? { width: window.innerWidth, height: window.innerHeight } : FALLBACK_SIZE);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure); ro.observe(el); return () => ro.disconnect();
  }, [ref, fixed?.width, fixed?.height]); // eslint-disable-line react-hooks/exhaustive-deps
  return size;
}

export function CanvasHost({ canvasId, authority, doc: injected, initialViewport, viewportSize, trayOpen = false }: CanvasHostProps & CanvasHostTestProps) {
  const { doc, status, refusal, offlineSaveFailed } = useCanvasDoc(canvasId, injected, authority);
  const nodes = useItemNodes(doc), maker = useMakerNodes(doc), panels = useLivePanels(doc), cards = useDocStore(doc, readCards, NO_CARDS);
  const groups = useMemo(() => (doc && doc.getMap("sections").size ? listGroups(doc) : []), [doc, nodes]);
  const cardById = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const floats = useMemo(() => [...cards, ...panels], [cards, panels]);
  const floatById = useMemo(() => new Map<string, (typeof floats)[number]>(floats.map((p) => [p.id, p])), [floats]);
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n as ItemNode])), [nodes]);

  const hostRef = useRef<HTMLDivElement>(null), size = useHostSize(hostRef, viewportSize);
  const [vp, setVp] = useState<Viewport>(() => initialViewport ?? centredViewport(viewportSize ?? FALLBACK_SIZE));
  const vpRef = useRef(vp), docRef = useRef(doc), trayStop = useRef<(() => void) | null>(null);
  vpRef.current = vp; docRef.current = doc;
  useEffect(() => () => trayStop.current?.(), []);

  const [selecting, setSelecting] = useState(false), [renaming, setRenaming] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ id: string; replacing: boolean } | null>(null), [groupTarget, setGroupTarget] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]), [hold, setHold] = useState<string[] | null>(null), [error, setError] = useState<string | null>(null);
  const [ghost, setGhost] = useState<{ s: ItemSummary; x: number; y: number; frameId: string | null } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null), [guides, setGuides] = useState<Guide[]>([]), [snapOn, setSnapOn] = useState(true);
  const [moveTarget, setMoveTarget] = useState<string | null>(null), [inspectorOpen, setInspectorOpen] = useState(false);
  const [spaceDown, setSpaceDown] = useState(false), [panning, setPanning] = useState(false), [marquee, setMarquee] = useState<Rect | null>(null);
  const [hoveredLayers, setHoveredLayers] = useState<string[]>([]), [highlighted, setHighlighted] = useState<string[]>([]);
  const [uploading, setUploading] = useState<{ id: number; files: number; waiting: boolean }[]>([]), [dragOut, setDragOut] = useState<string[]>([]);
  const [motionReading, setMotionReading] = useState(false), [position, setPosition] = useState<RailPosition | null>(null);
  const [railOffset, setRailOffset] = useState<number | null>(null);
  const [dockPinned, setDockPinned] = useState(false), [inspectWins, setInspectWins] = useState(false), [dockClose, setDockClose] = useState(0);

  const pressedNode = useRef<string | null>(null), known = useRef(new Map<string, ItemSummary>()), drag = useRef<Drag | null>(null);
  const touches = useRef(new Map<number, Pt>()), spaceRef = useRef(false), dropSeq = useRef(0), held = useRef<FileDropJob[]>([]);
  const dropReads = useRef(new Set<AbortController>()), ownerGen = useRef(0), mounted = useRef(true), undoBusy = useRef(false);
  const motionBusy = useRef(false), pendingAdds = useRef(new Set<string>()), queryClient = useQueryClient();

  useEffect(() => { if (refusal) setError(refusal.stopped ? null : refusal.message ?? (refusal.recovered ? REFUSED_MESSAGE : REFUSED_PENDING_MESSAGE)); }, [refusal]);
  const showGuides = useCallback((next: Guide[]) => setGuides((g) => (sameGuides(g, next) ? g : next)), []);
  useEffect(() => { try { if (window.localStorage.getItem(SNAP_STORAGE_KEY) === "off") setSnapOn(false); } catch {} }, []);
  const toggleSnap = useCallback(() => setSnapOn((s) => { try { window.localStorage.setItem(SNAP_STORAGE_KEY, s ? "off" : "on"); } catch {} return !s; }), []);
  const snapLabel = snapOn ? "Snapping on (S; hold Alt to drag without)" : "Snapping off (S; hold Alt to snap)";
  const snapIcon = <span className="relative grid place-items-center" aria-hidden><Magnet className="size-4" />{!snapOn && <Slash data-testid="canvas-snap-off-mark" className="absolute size-4" />}</span>;
  useEffect(() => { mounted.current = true; const off = installFileDropGuard(window); return () => { mounted.current = false; off(); }; }, []);

  const undo = useMemo(() => (doc ? createUndoManager(doc, LOCAL) : null), [doc]);
  useEffect(() => () => undo?.destroy(), [undo]);
  useEffect(() => (undo ? trackMembership(undo) : undefined), [undo]);
  const agentUndo = useMemo(() => (undo ? createAgentUndo(undo) : null), [undo]);
  useEffect(() => {
    if (!agentUndo) return;
    const onRun = (e: Event) => {
      const n = (e as CustomEvent<AgentRunNotice>).detail;
      if (n.canvasId !== canvasId) return;
      if (n.phase === "receipt") agentUndo.receipt(n.run, n.canvas === canvasId ? n.receiptId : null);
      else agentUndo[n.phase](n.run);
    };
    const onUndone = (e: Event) => { const id = (e as CustomEvent<{ receiptId?: string }>).detail?.receiptId; if (id) agentUndo.drop(id); };
    window.addEventListener(AGENT_RUN_EVENT, onRun);
    window.addEventListener("stash:undo-completed", onUndone);
    return () => { window.removeEventListener(AGENT_RUN_EVENT, onRun); window.removeEventListener("stash:undo-completed", onUndone); };
  }, [agentUndo, canvasId]);
  const cachedItem = useCallback((id: string) => queryClient.getQueryData<StashItem | null>(itemQueryKey(id)), [queryClient]);
  const fetchItems = useCallback(async (ids: readonly string[]) => {
    const got = await Promise.all(ids.map((id) => fetchItem(id)));
    ids.forEach((id, i) => queryClient.setQueryData(itemQueryKey(id), got[i] ?? null));
    return new Map(ids.map((id, i) => [id, got[i] ?? null]));
  }, [queryClient]);

  const cbRef = useRef<{
    held: () => boolean; noDrop: () => void; cancel: () => boolean; resnap: (alt?: boolean) => void; drainDrops: () => void;
    reveal: (r: Rect) => void; focusNodes: (ids: readonly string[]) => void; pick: (id: string) => void;
    step: (what: string, fn: () => void) => void; undo: (dir: "undo" | "redo") => void;
    sel: string[]; activeFrameId: string | null; narrow: boolean; sheetNow: boolean; phonePinWidth: number; pinCentre: () => Pt;
  }>(null!);

  const stepUndo = useCallback((dir: "undo" | "redo") => {
    if (!undo || !doc || undoBusy.current) return;
    const label = dir === "undo" ? "Undo" : "Redo";
    if (cbRef.current.held()) return setError(`${label} ${HELD_NOTICE}`);
    const receiptId = dir === "undo" ? agentUndo?.next() : null;
    if (receiptId) {
      undoBusy.current = true; ownerGen.current++;
      void undoAgentRun(receiptId).then((out) => {
        if (out.state === "undone") {
          agentUndo!.took(receiptId);
          markReceiptUndone({ type: "canvas", canvasId }, receiptId, out.summary);
          window.dispatchEvent(new CustomEvent("stash:undo-completed", { detail: { receiptId } }));
        } else if (out.state === "refused") agentUndo!.drop(receiptId);
        if (docRef.current === doc) setError(out.notice);
      }).finally(() => { undoBusy.current = false; ownerGen.current++; cbRef.current.drainDrops(); });
      return;
    }
    if (dir === "redo" && agentUndo?.noRedo()) return setError("Redo: an undone change by the agent cannot be redone. Ask the agent to make it again.");
    const take = (opts: Parameters<typeof membershipUndoProblem>[3]) => {
      if (docRef.current !== doc) return;
      if (cbRef.current.held()) return setError(`${label} ${HELD_NOTICE}`);
      const problem = membershipUndoProblem(doc, undo, dir, opts);
      if (problem) {
        if (dir === "undo" && problem.startsWith("someone else detached this part")) {
          const i = undo.undoStack.findLastIndex((item) => item.meta.has(DETACH_META));
          if (i >= 0) undo.undoStack.splice(i);
        }
        return setError(`${label}: ${problem}`);
      }
      if (dir === "undo") undo.undo(); else undo.redo();
    };
    const ids = undoStepItemIds(doc, undo, dir);
    if (!ids.length) return take({});
    const stack = () => (dir === "undo" ? undo.undoStack : undo.redoStack), target = stack().at(-1);
    undoBusy.current = true; ownerGen.current++;
    fetchItems(ids).then(
      (items) => {
        if (stack().at(-1) !== target) { if (docRef.current === doc) setError(`${label}: the canvas changed while the library was read; nothing was ${dir === "undo" ? "undone" : "redone"}`); return; }
        take({ resolveItem: (id) => (items.has(id) ? items.get(id)! : (cachedItem(id) ?? null)), mediaPathPrefix: MEDIA_PREFIX() });
      },
      (err: unknown) => { if (docRef.current === doc) setError(`${label}: the library could not be read (${errMsg(err)})`); },
    ).finally(() => { undoBusy.current = false; ownerGen.current++; cbRef.current.drainDrops(); });
  }, [doc, undo, agentUndo, canvasId, fetchItems, cachedItem]);

  const dragOutSet = useMemo(() => new Set(dragOut), [dragOut]);
  const clearDragUi = useCallback(() => {
    setDragOut((cur) => (cur.length ? [] : cur)); setPanning(false); setMarquee(null); setGroupTarget(null); showGuides([]); setMoveTarget(null);
  }, [showGuides]);
  useLayoutEffect(() => () => {
    const d = drag.current; drag.current = null;
    if (d && "end" in d) d.end();
    for (const id of d ? (d.kind === "pinch" ? [d.a, d.b] : [d.pointerId]) : []) releaseCapture(hostRef.current, id);
    touches.current.clear(); trayStop.current?.();
    for (const ctl of dropReads.current) ctl.abort();
    dropReads.current.clear(); held.current = [];
    setHold(null); setUploading([]); setSelecting(false); setRenaming(null); setEditor(null); setEditingId(null); clearDragUi();
  }, [doc, clearDragUi]);
  useEffect(() => { if (authority) rememberCanvas(canvasId, authority.workspaceId, authority.mode); }, [canvasId, authority]);

  const visible = useMemo(() => cullNodes(nodes, vp, size), [nodes, vp, size]);
  const visiblePanels = useMemo(() => cullNodes(panels, vp, size), [panels, vp, size]);
  const visibleCards = useMemo(() => cullNodes(cards, vp, size), [cards, vp, size]);
  const entityOf = useCallback((id: string) => byId.get(id) ?? maker.byId.get(id) ?? floatById.get(id), [byId, maker, floatById]);
  const allNodes = () => [...nodes, ...maker.frames, ...floats];
  const sel = useMemo(() => selected.filter((id) => !!entityOf(id)), [selected, entityOf]);
  const liveRect = visibleWorldRect(vp, size);
  useLiveCanvas(canvasId, doc, status, sel, { x: liveRect.left, y: liveRect.top, width: liveRect.right - liveRect.left, height: liveRect.bottom - liveRect.top, zoom: vp.zoom });
  const panelSel = useMemo(() => (hold ? hold.filter((id) => maker.byId.has(id)) : sel), [hold, sel, maker]);
  const selSet = useMemo(() => new Set(sel), [sel]);
  const toggleSel = (id: string) => setSelected(selSet.has(id) ? sel.filter((s) => s !== id) : [...sel, id]);
  const capturePtr = (id: number) => hostRef.current?.setPointerCapture?.(id);
  const one = sel.length === 1 ? byId.get(sel[0]!) : undefined, selectedMaker = sel.length === 1 ? maker.byId.get(sel[0]!) : undefined;
  const point = useFramePoint(canvasId, doc, selectedMaker?.type === "frame" ? selectedMaker : undefined, liveRect);
  const annotations = useCanvasAnnotations(canvasId, doc, maker.frames, nodes, cards);
  const toggleAnnotate = annotations.control.toggle;
  useEffect(() => { if (annotations.control.armed && point.control?.armed) point.control.clear(); }, [annotations.control.armed, point.control]);
  const reference = one ?? (selectedMaker?.type === "layer" ? selectedMaker : undefined);
  const groupedSelection = groups.some((g) => g.memberIds.some((id) => selSet.has(id)));
  const attachedPart = groupedSelection && sel.some((id) => byId.has(byId.get(id)?.parentId ?? ""));
  const movableOf = useCallback((ids: string[]) => ids.filter((id) => {
    if (entityOf(id)?.locked) return false;
    const m = maker.byId.get(id);
    return !(m && m.type !== "frame" && ids.includes(m.parentId));
  }), [entityOf, maker]);
  const frameOf = useCallback((ids: string[]) => {
    for (const id of ids) {
      const m = maker.byId.get(id);
      if (m?.type === "frame") return m;
      const f = m ? maker.byId.get(m.parentId ?? "") : undefined;
      if (f?.type === "frame") return f;
    }
    return null;
  }, [maker]);
  const activeFrame = useMemo(() => frameOf(sel), [frameOf, sel]);
  const panelFrame = useMemo(() => (hold ? frameOf(panelSel) : activeFrame), [hold, frameOf, panelSel, activeFrame]);
  const panelKids = panelFrame ? (maker.children.get(panelFrame.id) ?? []) : [];
  const review = useFrameReview(canvasId, maker, hold || authority?.mode === "google" ? [] : sel);
  const oneMaker = panelSel.length === 1 ? maker.byId.get(panelSel[0]!) : undefined;
  const resizeMembers = useMemo(() => sel
    .map((id) => byId.get(id) ?? floatById.get(id) ?? (maker.byId.get(id)?.type === "frame" ? maker.byId.get(id) : undefined))
    .filter((n): n is NonNullable<typeof n> => !!n && !n.locked)
    .map((n) => ({ id: n.id, box: boxOf(n), media: isMediaNode(n) })), [sel, byId, maker, floatById]);
  const group = useMemo(() => {
    const bounds = resizeMembers.length >= 2 ? boundsOf(resizeMembers.map((m) => m.box)) : null;
    return bounds ? { members: resizeMembers, bounds, allMedia: resizeMembers.every((m) => m.media) } : null;
  }, [resizeMembers]);

  // ---------- chrome & responsive layout ----------
  const narrow = size.width < NARROW_PX, sidebar = useCanvasSidebar({ initialAssets: trayOpen, narrow }), hideSidebar = sidebar.hide;
  useLayoutEffect(() => { setPosition(readRailPosition()); setRailOffset(readRailOffset()); }, []);
  const railPos: RailPosition = position ?? "left";
  const horizontal = railPos === "bottom" || railPos === "top", collapsed = railPos === "collapsed";
  const railW = railPos === "left" ? railWidth(narrow) : 0;
  const railRightW = railPos === "right" ? railWidth(narrow) : 0;
  const phoneLeft = (collapsed ? 44 : railW) + 8, railH = railPos === "bottom" ? BOTTOM_RAIL_HEIGHT : 0;
  const moveRail = (next: RailPosition, nextOffset: number | null = null) => {
    writeRailPosition(next);
    setPosition(next);
    if (next !== "collapsed") {
      writeRailOffset(nextOffset);
      setRailOffset(nextOffset);
    }
  };
  const fonts = useLibraryFonts(maker.frames.length > 0), chromeM = useChrome(hostRef), canvasChrome = useCanvasChrome(canvasId);
  const pinColumn = dockPinned && !narrow ? PIN_WIDTH : 0, rightReserve = pinColumn + railRightW, chatW = narrow ? 0 : Math.max(chromeM.chatWidth, pinColumn) + railRightW;
  const layoutFor = (makeType: string | null, docked: boolean, leftWidth: number, chatWidth = chatW) =>
    dockLayout(size, { docked, panel: !!makeType && makeType !== "board" && !!MAKER_PANELS[makeType as keyof typeof MAKER_PANELS], chatWidth, chrome: chromeM.chrome, railHeight: railH, leftWidth });
  const sidebarRight = (makeType: string | null, inspector: boolean) =>
    narrow ? 0 : rightReserve + (inspector && !(dockPinned && !inspectWins) ? layoutFor(makeType, true, 0, 0).fitRight : 0);
  const fitSidebar = (right: number) => sidebarFit({ viewport: size.width - railW, right, width: sidebar.width, open: sidebar.open, narrow, min: TRAY_WIDTH.min });
  const onDockPinned = useCallback((p: boolean) => { setDockPinned(p); if (p) setInspectWins(false); }, []);
  const onDockOpen = useCallback((o: boolean) => { if (o) setInspectWins(false); if (o && cbRef.current.narrow) { hideSidebar(false); setInspectorOpen(false); } }, [hideSidebar]);
  const dockedLayout = layoutFor(panelFrame?.makeType ?? null, !!panelFrame && !narrow, 0);
  const inspectorYielded = !!panelFrame && inspectorYields(size, dockedLayout, { narrow, pinned: dockPinned, inspectWins });
  const sideFit = fitSidebar(sidebarRight(panelFrame?.makeType ?? null, !!panelFrame)), leftW = railW + sideFit.reserve, sidebarSheet = sideFit.mode === "sheet";
  const layout = { ...(inspectorYielded ? layoutFor(panelFrame?.makeType ?? null, false, 0) : dockedLayout), fitLeft: leftW };
  const inspectorDock = inspectorYielded && dockPinned ? { ...layout, right: Math.max(layout.right, DOCK_GAP + PIN_WIDTH + railRightW) } : layout;
  const statusRight = inspectorYielded ? inspectorDock.right + INSPECT_CHIP_WIDTH + DOCK_GAP : layout.statusRight;
  const reduceMotion = useReducedMotion(), slide = { duration: reduceMotion ? 0 : 0.35, ease: [0.16, 1, 0.3, 1] as const };
  const sheetOpen = narrow && !!panelFrame && inspectorOpen, phoneInspect = narrow && !!panelFrame && !inspectorOpen;
  const topRoom = size.width - leftW - statusRight - DOCK_GAP, navLayout = topRoom < 168 ? "below" : topRoom < 460 ? "compact" : "full";
  const stackStatus = phoneInspect || (navLayout === "compact" && topRoom < 272);
  const statusWidth = stackStatus || navLayout === "below" ? Math.max(0, topRoom) : topRoom - (navLayout === "compact" ? 168 : 220);
  const syncLabel = statusLabel(status, nodes.length + cards.length, maker.frames.length);
  const railBottom = sheetOpen ? "calc(46dvh + 16px)" : Math.min(Math.max(PHONE_RAIL_BOTTOM, chromeM.chrome ? Math.round(size.height - chromeM.chrome.top + 8) : 0), size.height - PHONE_RAIL_MIN);
  const railRoom = size.height - (typeof railBottom === "number" ? railBottom : Math.ceil(size.height * 0.46) + 16);

  useEffect(() => { if (narrow && sidebar.open) setInspectorOpen(false); }, [narrow, sidebar.open]);
  useEffect(() => { if (narrow && inspectorOpen) hideSidebar(false); }, [inspectorOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  const panelFrameId = panelFrame?.id ?? null;
  useEffect(() => { if (panelFrameId && !narrow && sidebar.open && cbRef.current.sheetNow && fitSidebar(sidebarRight(null, false)).mode === "column") hideSidebar(false); }, [panelFrameId]); // eslint-disable-line react-hooks/exhaustive-deps
  const dropRowsShown = useCallback(() => !(narrow ? !inspectorOpen : inspectorYielded) && [...(hostRef.current?.querySelectorAll(`[${ITEM_DROP_ATTR}]`) ?? [])].some((el) => !el.closest("[hidden]")), [narrow, inspectorOpen, inspectorYielded]);

  // ---------- edits, undo capture, arrange, lock, delete, motion ----------
  const withUndo = useCallback(<T,>(fn: () => T): T => { const end = beginGesture(undo); try { return fn(); } finally { end(); } }, [undo]);
  const run = useCallback((what: string, fn: () => void) => withUndo(() => { try { fn(); setError(null); } catch (e) { setError(`${what}: ${errMsg(e)}`); } }), [withUndo]);
  const capture = useRef<{ tag: string; el: Element | null; item: unknown } | null>(null);
  const captured = (tag: string, fn: () => void) => {
    if (!undo) return fn();
    const s = capture.current, top = undo.undoStack.at(-1), el = typeof document === "undefined" ? null : document.activeElement;
    const join = !!top && !!s && s.tag === tag && s.el === el && s.item === top;
    if (join) undo.lastChange = Date.now(); else undo.stopCapturing();
    try { fn(); }
    finally { const after = undo.undoStack.at(-1); capture.current = after && (join || after !== top) ? { tag, el, item: after } : null; }
  };
  const endCapture = () => { if (capture.current) { capture.current = null; undo?.stopCapturing(); } };
  const runHeld = (what: string, fn: () => void) => { try { fn(); setError((cur) => (cur && (cur.endsWith(HELD_NOTICE) || cur === STALE_NOTICE) ? cur : null)); } catch (e) { setError(`${what}: ${errMsg(e)}`); } };
  const refuseHeld = (what: string) => {
    if (!cbRef.current.held()) return false;
    setError(`${what} ${HELD_NOTICE}`);
    if (what === "Delete") cbRef.current.noDrop();
    return true;
  };
  const step = (what: string, fn: () => void) => (ownsCapture(drag.current) ? setError(`${what} ${HELD_NOTICE}`) : run(what, fn));

  const readLiveDoc = (d: Y.Doc | null) => {
    if (!d || d.isDestroyed) return null;
    const liveItems = listItemNodes(d);
    const liveMaker = readMakerNodes(d);
    const liveCards = listCards(d);
    const livePanels = listLivePanels(d);
    const liveGroups = d.getMap("sections").size ? listGroups(d) : [];
    const itemById = new Map(liveItems.map((n) => [n.id, n]));
    const cardMap = new Map(liveCards.map((c) => [c.id, c]));
    const floatMap = new Map<string, (typeof liveCards)[number] | (typeof livePanels)[number]>([
      ...liveCards.map((c) => [c.id, c] as const),
      ...livePanels.map((p) => [p.id, p] as const),
    ]);
    const entity = (id: string) => itemById.get(id) ?? liveMaker.byId.get(id) ?? floatMap.get(id);
    const arrangeable = (ids: readonly string[]) =>
      ids.length === 1 ? (itemById.get(ids[0]!) ?? liveMaker.byId.get(ids[0]!) ?? cardMap.get(ids[0]!) ?? null) : null;
    const lockable = (ids: readonly string[]) =>
      ids.flatMap((id) => itemById.get(id) ?? liveMaker.byId.get(id) ?? floatMap.get(id) ?? []);
    const frameFor = (ids: readonly string[]) => {
      for (const id of ids) {
        const m = liveMaker.byId.get(id);
        if (m?.type === "frame") return m;
        const f = m ? liveMaker.byId.get(m.parentId ?? "") : undefined;
        if (f?.type === "frame") return f;
      }
      return null;
    };
    return { liveItems, liveMaker, liveCards, livePanels, liveGroups, itemById, cardMap, floatMap, entity, arrangeable, lockable, frameFor };
  };
  const arrangeableOf = (ids: readonly string[]) =>
    ids.length === 1 ? (byId.get(ids[0]!) ?? maker.byId.get(ids[0]!) ?? cardById.get(ids[0]!) ?? null) : null;
  const lockableOf = (ids: readonly string[]) =>
    ids.flatMap((id) => byId.get(id) ?? maker.byId.get(id) ?? floatById.get(id) ?? []);
  const arrangeable = arrangeableOf(sel);
  const lockable = lockableOf(sel);
  const allLocked = lockable.length > 0 && lockable.every((n) => n.locked);
  const arrange = (where: ArrangeWhere, ids: readonly string[] = sel) => {
    const liveState = readLiveDoc(doc);
    const n = liveState ? liveState.arrangeable(ids) : arrangeableOf(ids);
    if (!doc || !n) return;
    if (n.locked) {
      const name = n.type === "item" ? n.cache.title : n.type === "frame" ? n.name : n.type === CANVAS_CARD_NODE_TYPE ? cardLabel(n) : layerLabel(n.name);
      return setError(`Arrange: ${name || "this node"} is locked; unlock it first`);
    }
    step("Arrange", () => (n.type === "item" || n.type === "frame" || n.type === CANVAS_CARD_NODE_TYPE ? reorder(doc, n.id, where, LOCAL) : reorderInFrame(doc, n.id, where, LOCAL)));
  };
  const canDelete = !!doc && sel.some((id) => !isLockedNode(doc, id));
  const deleteSelection = (ids: readonly string[] = sel): string[] => {
    if (!doc || refuseHeld("Delete")) return [...ids];
    const blockedBy = ids.find((id) => !isLockedNode(doc, id) && lockedPartOf(doc, id));
    const open = ids.filter((id) => !isLockedNode(doc, id) && !lockedPartOf(doc, id));
    if (open.length) run("Delete", () => ops.deleteNodes(doc, open, LOCAL));
    if (blockedBy) {
      const title = (artboards(doc).get(blockedBy)?.toJSON() as ItemNode | undefined)?.cache?.title ?? byId.get(blockedBy)?.cache.title;
      setError(`Delete: the ${partCaptionText(partCaption(null, lockedPartOf(doc, blockedBy)!.part ?? ""))} part of ${title || "this card"} is locked; unlock it first`);
    }
    const kept = ids.filter((id) => !open.includes(id));
    setSelected(kept);
    return kept;
  };
  const toggleLock = (ids: readonly string[] = sel): boolean => {
    const liveState = readLiveDoc(doc);
    const targets = liveState ? liveState.lockable(ids) : lockableOf(ids);
    if (!doc || !targets.length) return false;
    const lockedNow = targets.every((n) => n.locked);
    if (document.activeElement?.closest("[data-testid^=canvas-node-resize-]")) hostRef.current?.focus();
    let ok = false;
    step(lockedNow ? "Unlock" : "Lock", () => { setLocked(doc, targets.map((n) => n.id), !lockedNow, LOCAL); ok = true; });
    return ok;
  };
  const motionWhy = sel.length === 1 ? motionBlock(one) : "select one image or video card";
  const makeMotion = async (ids: readonly string[] = sel, workingSel?: { ids: string[] }): Promise<boolean> => {
    const liveState = readLiveDoc(doc);
    const n = ids.length === 1 ? (liveState ? liveState.itemById.get(ids[0]!) : byId.get(ids[0]!)) : undefined;
    if (!doc || !n || motionBlock(n) || motionBusy.current || undoBusy.current) return false;
    if (ownsCapture(drag.current)) { setError(`Make motion ${HELD_NOTICE}`); return false; }
    motionBusy.current = true; setMotionReading(true);
    try {
      const item = await fetchItem(n.itemId);
      if (!live() || undoBusy.current || ownsCapture(drag.current)) return false;
      const cur = workingSel ? workingSel.ids : cbRef.current.sel, now = artboards(doc).get(n.id)?.toJSON() as ItemNode | undefined;
      if (cur.length !== 1 || cur[0] !== n.id || now?.type !== "item" || (now.parentId != null && !liveGroupOf(doc, now.parentId) && !deletedGroup(doc, now.parentId)) || motionBlock(now)) return false;
      if (!item) { setError("Make motion: the item is no longer in the library"); return false; }
      let ok = false;
      step("Make motion", () => {
        const { frameId, layerId } = cardToMotion(doc, now, item);
        setSelected([layerId]);
        if (workingSel) workingSel.ids = [layerId];
        if (cbRef.current.narrow) setInspectorOpen(true);
        fitFrame(frameId, true);
        ok = true;
      });
      return ok;
    } catch (e) { if (docRef.current === doc) setError(`Make motion: ${errMsg(e)}`); return false; }
    finally { motionBusy.current = false; if (mounted.current) setMotionReading(false); }
  };
  const arrangeKey = (e: KeyboardEvent) => {
    if (e.altKey || composing(e)) return false;
    const mod = e.metaKey || e.ctrlKey;
    if ((e.key === "]" || e.key === "[") && !e.shiftKey && arrangeable) { e.preventDefault(); arrange(e.key === "]" ? (mod ? "front" : "forward") : mod ? "back" : "backward"); return true; }
    if (mod && e.shiftKey && e.key.toLowerCase() === ARRANGE_LOCK_KEY && lockable.length) { e.preventDefault(); if (!e.repeat) toggleLock(); return true; }
    return false;
  };
  const onSeen = useCallback((items: ItemSummary[]) => { for (const s of items) known.current.set(s.id, s); }, []);

  // ---------- placing, explode, detach ----------
  const live = useCallback((d: Y.Doc | null = doc) => !!d && !d.isDestroyed && docRef.current === d, [doc]);
  const place = useCallback((s: ItemSummary, at: Pt, origin: OpOrigin = LOCAL, opts?: { part?: string | null; display?: "card" | "sheet" }) => {
    if (!doc) throw new Error("the canvas is not loaded yet");
    if (doc.isDestroyed) throw new Error(STALE_CANVAS);
    known.current.set(s.id, s);
    return ops.placeItem(doc, { itemId: s.id, itemKind: s.kind, x: at.x, y: at.y, cache: cacheFromSummary(s), part: opts?.part ?? null, display: opts?.display }, origin);
  }, [doc]);
  const centreX = toolbarCentre(size.width, leftW, rightReserve), centreY = (size.height - railH - (narrow ? PHONE_RAIL_BOTTOM : 0)) / 2;
  const started = useRef(!!initialViewport);
  useLayoutEffect(() => { if (!started.current && position && size !== FALLBACK_SIZE) { started.current = true; setVp({ x: centreX, y: centreY, zoom: 1 }); } }, [position, size, centreX, centreY]);
  const viewCentre = useCallback(() => screenToWorld(vpRef.current, { x: centreX, y: centreY }), [centreX, centreY]);
  const placeFree = useCallback((s: ItemSummary, origin: OpOrigin = LOCAL, opts?: { part?: string | null; display?: "card" | "sheet" }) =>
    !doc || doc.isDestroyed ? place(s, { x: 0, y: 0 }, origin, opts) : place(s, findFreeCentre(doc, { near: viewCentre(), ...placedSize({ cache: cacheFromSummary(s), display: opts?.display }) }), origin, opts), [doc, place, viewCentre]);

  const placeFresh = useCallback(async (list: readonly ItemSummary[], write: (s: ItemSummary, index: number) => string, signal?: AbortSignal): Promise<GroupResult> => {
    const stopped = { added: [], stopped: true }, scope = currentRequestScope();
    const current = () => live() && mounted.current && !signal?.aborted && currentRequestScope().workspaceId === scope.workspaceId;
    if (!current() || !list.length) return stopped;
    const refuse = (msg: string) => (setError(msg), stopped);
    if (!onlineManager.isOnline()) return refuse(`Place: ${OFFLINE_NOTICE}`);
    const reads = await Promise.allSettled(list.map((s) => fetchItem(s.id, signal, scope)));
    if (!current()) return stopped;
    if (!onlineManager.isOnline()) return refuse(`Place: ${OFFLINE_NOTICE}`);
    if (cbRef.current.held()) return refuse(`Place ${HELD_NOTICE}`);
    if (undoBusy.current) return refuse("Place: wait for undo or redo to finish.");
    const { fresh, notice } = resolveGroup(list, reads, (id, item) => queryClient.setQueryData(itemQueryKey(id), item));
    const added: string[] = [], ids: string[] = [];
    if (fresh.length) run("Place", () => { try { for (const s of fresh) { ids.push(write(s, ids.length)); added.push(s.id); } } finally { if (ids.length) setSelected(ids); } });
    if (notice && added.length === fresh.length) setError(`Place: ${notice}`);
    return { added, stopped: added.length < fresh.length };
  }, [live, queryClient, run]);

  const addTray = async (s: ItemSummary) => {
    if (pendingAdds.current.has(s.id)) return;
    pendingAdds.current.add(s.id);
    try { if ((await placeFresh([s], (item) => placeFree(item))).added.length && cbRef.current.sheetNow) hideSidebar(false); }
    finally { pendingAdds.current.delete(s.id); }
  };
  const addSelection: AddSelection = async (list, job, progress) => {
    const workspace = currentRequestScope().workspaceId, stop = () => job.abort("undo");
    undo?.on("stack-item-popped", stop);
    try {
      const remaining = await placeInGroups(list, job.signal, progress, (grp) => {
        if (currentRequestScope().workspaceId !== workspace) job.abort("workspace");
        return placeFresh(grp, (item) => placeFree(item), job.signal);
      });
      if (job.signal.reason === "tray-closed" && remaining.length && mounted.current && docRef.current === doc && currentRequestScope().workspaceId === workspace)
        showToast({ message: `Add stopped. ${list.length - remaining.length} added, ${remaining.length} left.` });
      if (!remaining.length && !job.signal.aborted && cbRef.current.sheetNow) hideSidebar(false);
      return remaining;
    } finally { undo?.off("stack-item-popped", stop); }
  };
  const panelCardActions = useMemo<ResultCardActions>(() => ({
    async place(card) {
      const item = await fetchItem(card.itemId);
      if (!item) throw new Error("the item no longer exists");
      if (cbRef.current.held()) throw new Error("a drag was held. Try again");
      withUndo(() => setSelected([placeFree(summaryFromItem(item))]));
    },
  }), [placeFree, withUndo]);

  const ensureParts = useCallback((n: ItemNode, item: StashItem | null | undefined, origin: OpOrigin) => {
    if (!doc || n.parts?.length) return;
    if (!item) throw new Error(`item ${n.itemId} is not loaded`);
    setItemParts(doc, n.id, item.canvas.parts, origin);
  }, [doc]);
  const explodeNode = useCallback(async (id: string, workingSel?: { ids: string[] }) => {
    if (!doc) return false;
    const raw = artboards(doc).get(id)?.toJSON() as ItemNode | undefined;
    const n = raw?.type === "item" ? raw : byId.get(id);
    if (!n) return false;
    try {
      const item = await queryClient.fetchQuery({ queryKey: itemQueryKey(n.itemId), queryFn: () => fetchItem(n.itemId) });
      if (docRef.current !== doc || !artboards(doc).has(id)) return false;
      if (artboards(doc).get(id)!.get("itemId") !== n.itemId) { setError("Explode: The item changed while loading. Try again."); return false; }
      if (cbRef.current.held()) { setError(`Explode ${HELD_NOTICE}`); return false; }
      let created: string[] = [];
      run("Explode", () => {
        ensureParts(n, item, LOCAL);
        created = ops.explode(doc, id, LOCAL, partRatios(item));
        setSelected(created);
        if (workingSel) workingSel.ids = [...created];
      });
      return created.length > 0;
    } catch (e) { if (docRef.current === doc) setError(`Explode: ${errMsg(e)}`); return false; }
  }, [byId, doc, ensureParts, queryClient, run]);

  const detachPart = async (n: ItemNode, workingSel?: { ids: string[] }) => {
    if (!doc || refuseHeld("Detach")) return false;
    const was = artboards(doc).get(n.id);
    try {
      const item = (await fetchItems([n.itemId])).get(n.itemId) ?? null;
      if (!live()) return false;
      const cur = artboards(doc).get(n.id), now = cur?.toJSON() as ItemNode | undefined;
      if (!cur || cur !== was || now?.type !== "item" || now.part == null || now.detachedFrom || now.parentId == null) {
        setError("Detach: someone else changed this part meanwhile; nothing was detached");
        return false;
      }
      if (cbRef.current.held()) { setError(`Detach ${HELD_NOTICE}`); return false; }
      if (!item) { setError(`Detach: ${n.cache.title || "this item"} is no longer in the library`); return false; }
      const copy = partSnapshot(item, now.part);
      if (SNAPSHOT_PARTS.has(partBase(now.part)) && !PartSnapshotSchema.safeParse(copy).success) {
        setError(`Detach: its ${partCaptionText(partCaption(null, now.part)).toLowerCase()} is no longer in ${n.cache.title || "this item"}, or is too large to keep; nothing was detached`);
        return false;
      }
      let detachedId: string | null = null;
      run("Detach", () => {
        detachedId = ops.detach(doc, n.id, LOCAL, copy);
        setSelected([detachedId]);
        if (workingSel) workingSel.ids = [detachedId];
      });
      return detachedId !== null;
    } catch (e) { if (docRef.current === doc) setError(`Detach: ${errMsg(e)}`); return false; }
  };

  // ---------- window.stash agent API ----------
  const freeRef = useRef(placeFree);
  useLayoutEffect(() => { freeRef.current = placeFree; }, [placeFree]);
  useEffect(() => {
    if (!doc) return;
    let isLive = true;
    const assertLive = () => { if (!isLive || doc.isDestroyed) throw new Error(STALE_CANVAS); };
    const need = (id: string) => { const n = artboards(doc).get(id); if (!n || n.get("type") !== "item") throw new Error(`node ${id} not found`); return n.toJSON() as ItemNode; };
    const loadItem = async (itemId: string, prefix = "") => {
      const item = (await fetchItems([itemId])).get(itemId) ?? null; assertLive();
      if (!item) throw new Error(`${prefix}item ${itemId} is not in the library`);
      return summaryFromItem(item);
    };
    const write = (ids: string[], apply: () => void, isGroup = false) => {
      const snap = (id: string) => { const row = doc.getMap<Y.Map<unknown>>(isGroup ? "sections" : "artboards").get(id) ?? (isGroup ? undefined : doc.getMap<Y.Map<unknown>>("sections").get(id)); return row && JSON.stringify(row.toJSON()); };
      const before = new Map(ids.map((id) => [id, snap(id)])), changed: string[] = [], missing: string[] = [], unchanged: string[] = [];
      for (const [id, v] of before) if (v === undefined) missing.push(id);
      if (missing.length < before.size) { apply(); for (const [id, v] of before) if (v !== undefined) (v === snap(id) ? unchanged : changed).push(id); }
      return { changed, missing, unchanged };
    };
    const baseNode = (n: { id: string; left: number; top: number; width: number; height: number; scaleX?: number; scaleY?: number; parentId?: string | null }) => {
      const { w, h } = scaledSize(n);
      return { id: n.id, x: n.left, y: n.top, width: w, height: h, parentId: n.parentId ?? null };
    };
    const surface = scriptApi({
      openChat: (text: string) => openCanvasChat(canvasId, text),
      canvasId: () => canvasId,
      place: async (itemId: string, at?: Pt, opts?: { part?: string | null; display?: "card" | "sheet" }) => {
        const s = await loadItem(itemId);
        return at ? place(s, at, AGENT, opts) : freeRef.current(s, AGENT, opts);
      },
      move: (ids: string[], dx: number, dy: number) => write(ids, () => ops.moveNodes(doc, ids, dx, dy, AGENT)),
      setView: (id: string, view: Parameters<typeof ops.setView>[2]) => write([id], () => ops.setView(doc, id, view, AGENT)),
      explode: async (id: string) => {
        const { itemId } = need(id);
        const item = cachedItem(itemId) ?? await queryClient.fetchQuery({ queryKey: itemQueryKey(itemId), queryFn: () => fetchItem(itemId) });
        assertLive();
        const n = need(id);
        if (n.itemId !== itemId) throw new Error("The item changed while loading. Try again.");
        if (!item) throw new Error(`item ${itemId} is not in the library`);
        ensureParts(n, item, AGENT);
        return ops.explode(doc, id, AGENT, partRatios(item));
      },
      remove: (ids: string[]) => write(ids, () => ops.deleteNodes(doc, ids, AGENT)),
      nodes: (options?: { frames?: boolean }) => {
        const items = ops.listItemNodes(doc).map((n) => ({
          ...baseNode(n), itemId: n.itemId, itemKind: n.itemKind, part: n.part ?? null,
          view: structuredClone(Object.fromEntries(Object.entries(n).filter(([k]) => CANVAS_SPEC[n.itemKind].viewKeys.includes(k)))),
          ...(n.referenceNote !== undefined ? { referenceNote: n.referenceNote } : {}), ...(n.referenceRole !== undefined ? { referenceRole: n.referenceRole } : {}),
        }));
        if (!options?.frames) return items;
        const native = Array.from(readMakerNodes(doc).byId.values(), (n) => ({
          kind: n.type, ...baseNode(n), name: n.name, ...(n.type === "layer" ? { itemId: n.itemId, mediaKind: n.mediaKind, fit: n.fit } : {}),
        }));
        return [...items.map((n) => ({ ...n, kind: "item" })), ...native];
      },
      viewport: () => ({ ...vpRef.current }),
      setReference: (id: string, patch: ReferencePatch) => write([id], () => setReference(doc, id, patch, AGENT)),
      groups: () => listGroups(doc),
      group: (ids: string[], name?: string) => groupNodes(doc, ids, name, AGENT),
      renameGroup: (id: string, name: string) => write([id], () => renameGroup(doc, id, name, AGENT), true),
      setGroup: (ids: string[], groupId: string | null) => setGroup(doc, ids, groupId, AGENT),
      replaceMember: async (id: string, itemId: string) => {
        const s = await loadItem(itemId, "replaceMember: ");
        return replaceItemNode(doc, id, { itemId: s.id, itemKind: s.kind, cache: cacheFromSummary(s) }, AGENT);
      },
      ungroup: (id: string) => ungroup(doc, id, AGENT),
    }, canvasId, assertLive);
    installStashApi(surface);
    return () => { isLive = false; if (typeof window !== "undefined" && window.stash?.canvas === surface.canvas) installStashApi({ canvas: undefined, help: undefined, report: undefined }); };
  }, [canvasId, cachedItem, doc, ensureParts, fetchItems, place, queryClient]);

  // ---------- pinned panels & file-in ----------
  useEffect(() => {
    if (!doc) return;
    const host = hostRef.current;
    const off = registerPinHost({
      doc, frameId: () => pinFrameFor(doc, cbRef.current.activeFrameId, cbRef.current.sel),
      viewCentre: () => cbRef.current.pinCentre(), select: setSelected,
      nodeEl: (id) => host?.querySelector<HTMLElement>(`[data-live-panel-id="${CSS.escape(id)}"]`) ?? null,
      reveal: (r) => cbRef.current.reveal(r), narrow: () => cbRef.current.narrow, phoneWidth: () => cbRef.current.phonePinWidth,
    });
    const offQa = installLivePanelQa(doc);
    return () => { off(); offQa(); };
  }, [doc]);

  const shown = useRef<{ doc: Y.Doc | null; ids: Set<string> }>({ doc: null, ids: new Set() });
  const ready = status === "synced" || status === "syncing" || status === "local";
  useLayoutEffect(() => {
    if (shown.current.doc !== doc) shown.current = { doc, ids: new Set(nodes.map((n) => n.id)) };
    const seen = shown.current.ids;
    for (const n of nodes) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      if (!ready) continue;
      const card = document.querySelector<HTMLElement>(`[data-testid="agent-result-card"][data-item-id="${CSS.escape(n.itemId)}"]`), img = card?.querySelector("img");
      const from = (img ?? card)?.getBoundingClientRect() ?? null, el = hostRef.current?.querySelector<HTMLElement>(`[data-testid="canvas-node-${CSS.escape(n.id)}"]`) ?? null;
      if (card && el && onScreen(from)) void fileIn({ from, node: el, thumb: img?.currentSrc || img?.src || null, label: n.cache.title });
    }
  }, [doc, nodes, ready]);
  useEffect(() => () => clearFileIn(), []);

  // ---------- wheel & global keyboard listeners ----------
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const sideways = (e: WheelEvent) => Math.abs(e.deltaX) > Math.abs(e.deltaY);
    const onSideways = (e: WheelEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      // Menus, dialogs and the dock are drawn outside the canvas; a slide that starts on one must not leave the page either.
      const outside = !el.contains(t);
      if (!sideways(e)) {
        if (e.deltaX && !e.ctrlKey && !e.metaKey && !canScrollBy(t, "y", e.deltaY) && !canScrollBy(t, "x", e.deltaX)) e.preventDefault();
        return;
      }
      if (outside) { if (!canScrollBy(t, "x", e.deltaX)) e.preventDefault(); return; }
      const panel = t.closest('[data-hotkey-boundary], [data-testid="canvas-rail"], [data-testid="canvas-tray"], [data-panel-scroll], [data-agent-dock-root]'), strips = panel ?? t.closest('[data-lod="sheet"]');
      if (strips && canScrollBy(t, "x", e.deltaX, strips)) return;
      e.preventDefault();
      if (!panel || (panel.hasAttribute("data-panel-scroll") && panel.closest(PANNABLE))) setVp((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
    };
    const onWheel = (e: WheelEvent) => {
      if (sideways(e)) return;
      const t = e.target as Element | null;
      if (t?.closest?.("[data-hotkey-boundary]") || (!e.ctrlKey && !e.metaKey && t?.closest?.('[data-testid="canvas-tray"], [data-testid="canvas-rail"], [data-lod="sheet"]'))) return;
      if (!e.ctrlKey && !e.metaKey && e.deltaY) {
        const panel = t?.closest?.<HTMLElement>("[data-panel-scroll]") ?? null;
        if (panelCanScroll(panel, e.deltaY) || (panel && t instanceof HTMLTextAreaElement && panelCanScroll(t, e.deltaY))) return;
      }
      e.preventDefault();
      const r = el.getBoundingClientRect();
      setVp((v) => (e.ctrlKey || e.metaKey ? zoomAt(v, v.zoom * Math.exp(-e.deltaY * 0.01), { x: e.clientX - r.left, y: e.clientY - r.top }) : { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
    };
    const offWheel = on([document, "wheel", onSideways as EventListener, { capture: true, passive: false }], [el, "wheel", onWheel as EventListener, { passive: false }]), offGuard = guardSwipeBack();
    return () => { offWheel(); offGuard(); };
  }, []);

  useEffect(() => cbRef.current.resnap(), [snapOn]);
  useEffect(() => {
    const setSpace = (v: boolean) => { spaceRef.current = v; setSpaceDown(v); };
    const onCapture = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (trayStop.current) trayStop.current(); else if (!cbRef.current.cancel()) return;
      e.preventDefault(); e.stopPropagation();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt" && !e.repeat) return cbRef.current.resnap(true);
      if (e.key === " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const t = e.target as Element | null, host = hostRef.current;
        if (host && (t === document.body || host.contains(t)) && !t?.closest?.(`${FIELD_SEL}, ${CONTROL_SEL}, [data-hotkey-boundary]`)) { e.preventDefault(); if (!spaceRef.current) setSpace(true); }
        return;
      }
      if (e.defaultPrevented || composing(e)) return;
      const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
      if (doc && !sidebarSheet && !e.altKey && !e.shiftKey && mod && k === "a" && !isInteracting() && !cbRef.current.held()) {
        const t = e.target;
        if (t instanceof HTMLElement && (t === document.body || hostRef.current?.contains(t)) && !t.closest(`${FIELD_SEL}, [data-hotkey-boundary]`)) {
          e.preventDefault(); setSelected([...nodes, ...maker.frames, ...floats].filter((n) => n.visible !== false && !n.locked).map((n) => n.id));
        }
        return;
      }
      if (undo && !sidebarSheet && mod && !e.altKey && k === "z" && !isInteracting() && !cbRef.current.held()) {
        const t = e.target;
        const inCanvasUndo = t instanceof HTMLElement && !!t.closest("[data-canvas-undo]");
        const blocked = t instanceof HTMLElement && (!!t.closest(TEXT_ENTRY) || !!t.closest("select") || (!inCanvasUndo && !!t.closest("[data-hotkey-boundary]")));
        if (!blocked) { e.preventDefault(); stepUndo(e.shiftKey ? "redo" : "undo"); }
        return;
      }
      if (e.target !== document.body) return;
      if (!e.repeat && !mod && !e.altKey && !e.shiftKey) {
        if (k === SNAP_KEY) { e.preventDefault(); toggleSnap(); }
        else if (!sheetOpen && k === ANNOTATE_KEY) { e.preventDefault(); toggleAnnotate(); }
        else if (!sheetOpen && k === AGENT_DOCK_KEY && openAgentDock()) e.preventDefault();
      }
    };
    const onKeyUp = (e: KeyboardEvent) => { if (e.key === " " && spaceRef.current) setSpace(false); else if (e.key === "Alt" && !e.repeat) cbRef.current.resnap(false); };
    return on([window, "keydown", onCapture as EventListener, true], [window, "keydown", onKeyDown as EventListener], [window, "keyup", onKeyUp as EventListener], [window, "blur", () => { if (spaceRef.current) setSpace(false); showGuides([]); }]);
  }, [showGuides, doc, sidebarSheet, nodes, maker.frames, floats, undo, stepUndo, toggleSnap, toggleAnnotate, sheetOpen]);

  // ---------- pointer gestures ----------
  const startPan = (e: ReactPointerEvent) => { drag.current = { kind: "pan", pointerId: e.pointerId, x: e.clientX, y: e.clientY, vp: vpRef.current }; setPanning(true); capturePtr(e.pointerId); };
  const hostPoint = (e: ReactPointerEvent): Pt => { const r = hostRef.current?.getBoundingClientRect(); return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) }; };
  const onPointerDownCapture = (e: ReactPointerEvent) => {
    endCapture();
    if (highlighted.length) setHighlighted([]);
    const t = e.target as Element, onCanvas = t === e.currentTarget || !!t.closest?.(PANNABLE);
    pressedNode.current = null;
    if (onCanvas) setError(null);
    if (e.pointerType === "touch" && onCanvas) {
      touches.current.set(e.pointerId, hostPoint(e));
      if (touches.current.size === 2) {
        saveCardField(hostRef.current); endGesture();
        const [[a, a0], [b, b0]] = [...touches.current] as [[number, Pt], [number, Pt]];
        drag.current = { kind: "pinch", a, b, a0, b0, vp: vpRef.current };
        ownerGen.current++; setPanning(false); setMarquee(null); capturePtr(e.pointerId);
        e.stopPropagation(); e.preventDefault(); return;
      }
    }
    const cur = drag.current;
    if (cur && onCanvas) { if (!owns(cur, e.pointerId)) { e.stopPropagation(); e.preventDefault(); return; } endGesture(); }
    if ((e.button === 1 || (e.button === 0 && spaceRef.current)) && onCanvas) { e.stopPropagation(); e.preventDefault(); startPan(e); }
  };
  const onBackgroundDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (e.button === 0 && e.pointerType !== "touch") {
      e.preventDefault(); hostRef.current?.focus({ preventScroll: true });
      const base = e.shiftKey || selecting ? sel : [];
      setSelected(base); drag.current = { kind: "marquee", pointerId: e.pointerId, x: e.clientX, y: e.clientY, base }; capturePtr(e.pointerId);
      return;
    }
    if (!selecting) setSelected([]);
    startPan(e);
  };
  function watchPeers(d: Extract<Drag, { kind: "move" | "resize" | "group" }>) {
    if (!doc) return;
    const maps = nodeMaps(doc), mine = new Set(d.kind === "resize" ? [d.id] : d.kind === "group" ? d.boxes.map((m) => m.id) : []);
    for (const id of [...mine]) { const m = maker.byId.get(id); if (m && m.type !== "frame") mine.add(m.parentId); }
    const onChange = (events: Y.YEvent<Y.AbstractType<unknown>>[], tr: Y.Transaction) => {
      if (tr.local) return;
      if (!d.peer) { d.peer = true; showGuides([]); }
      if (d.kind !== "move" && !d.stale && events.some((e) => changesBox(e, mine))) { d.stale = true; setError(STALE_NOTICE); }
    };
    maps.forEach((m) => m.observeDeep(onChange));
    const end = d.end; d.end = () => { maps.forEach((m) => m.unobserveDeep(onChange)); end(); };
  }
  const startDocDrag = <T extends Extract<Drag, { kind: "move" | "resize" | "group" }>>(e: ReactPointerEvent, build: (g: { end: () => void; takeBack: () => void }) => T): T => {
    const next = build(doc ? beginMoveGesture(doc, undo, LOCAL, nodeMaps(doc)) : { end: beginGesture(undo), takeBack: () => {} });
    ownerGen.current++; drag.current = next; watchPeers(next); capturePtr(e.pointerId);
    return next;
  };
  const onNodeDown = useCallback((e: ReactPointerEvent, id: string) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    e.stopPropagation();
    const cardTitle = target.closest<HTMLInputElement>('input[data-testid="canvas-card-title"]');
    const unfocusedCardTitle = cardTitle && document.activeElement !== cardTitle && !cardTitle.readOnly ? cardTitle : undefined;
    if (unfocusedCardTitle) e.preventDefault();
    else if (target.closest("button, input, textarea, select, a, [contenteditable=true]") && target !== e.currentTarget) return;
    saveCardField(hostRef.current);
    const edited = editingId && editingId !== id ? maker.byId.get(editingId) : undefined;
    const textEl = edited ? hostRef.current?.querySelector<HTMLTextAreaElement>(`[data-testid="maker-text-editor-${editingId}"]`) : null;
    if (edited?.type === "text" && edited.locked && textEl && textEl.value !== edited.text) return void textEl.focus();
    if (selecting) return toggleSel(id);
    const source = byId.get(id) ?? maker.byId.get(id), card = source?.type === "item" || source?.type === "layer" ? source : null;
    pressedNode.current = source?.id ?? null;
    const plain = !e.shiftKey && !e.metaKey && !e.ctrlKey;
    const dragFrame = plain && selectedMaker?.type === "frame" && !selectedMaker.locked && (selectedMaker.makeType === "motion" || selectedMaker.makeType === "ad") && source?.parentId === selectedMaker.id && !source.locked;
    const next = e.shiftKey ? (sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id]) : dragFrame || sel.includes(id) ? sel : [id];
    const keep = plain && !sel.includes(id) && !!card && !card.locked && sel.length === 1 && maker.byId.get(sel[0]!)?.type === "frame" && dropRowsShown() ? sel : undefined;
    setSelected(next);
    const scroller = e.pointerType === "touch" ? target.closest<HTMLElement>("[data-panel-scroll]") : null;
    if (scroller && scroller.scrollHeight > scroller.clientHeight) return;
    const pressed = entityOf(id), clicked = dragFrame || (!e.shiftKey && sel.includes(id) && sel.length > 1) ? id : null;
    if (pressed?.locked) {
      drag.current = { kind: "locked", pointerId: e.pointerId, x: e.clientX, y: e.clientY, name: ("name" in pressed && pressed.name) || "This node", told: false, clicked, moved: false };
      return capturePtr(e.pointerId);
    }
    const movable = movableOf(next), lone = movable.length === 1 ? maker.byId.get(movable[0]!) : undefined;
    const loneFrame = lone && lone.type !== "frame" ? maker.byId.get(lone.parentId) : undefined;
    const snap = lone && loneFrame?.type === "frame" ? { id: lone.id, start: frameLocalBox(loneFrame, lone) } : undefined;
    if (editingId && editingId !== id) setEditingId(null);
    startDocDrag(e, (g) => ({
      kind: "move", pointerId: e.pointerId, x: e.clientX, y: e.clientY, ids: movable, clicked, moved: false, snap,
      frames: !!doc && !!membershipNodes(doc, movable), ...g, x0: e.clientX, y0: e.clientY, z0: vpRef.current.zoom,
      raw0: { x: 0, y: 0 }, alt: e.altKey, on: false, applied: { x: 0, y: 0 }, hold: keep,
      groups: groups.length && movable.some((mid) => !maker.byId.has(mid) || maker.byId.get(mid)?.type === "frame") ? groups : undefined,
      focusInput: unfocusedCardTitle,
    }));
    if (keep) setHold(keep);
  }, [byId, doc, dropRowsShown, editingId, maker, movableOf, floatById, sel, selectedMaker, undo, groups, selecting]); // eslint-disable-line react-hooks/exhaustive-deps

  const onGroupTitleDown = useCallback((e: ReactPointerEvent, g: GroupInfo) => {
    if (e.button !== 0 || g.locked || selecting) return;
    e.stopPropagation();
    saveCardField(hostRef.current);
    const movable = movableOf(g.memberIds);
    if (g.memberIds.length > 0 && !movable.length) { startTitle(g); return; }
    const ids = g.autoFitEnabled && movable.length ? movable : [g.id];
    setSelected(movable);
    if (editingId) setEditingId(null);
    startDocDrag(e, (dragGuard) => ({
      kind: "move", pointerId: e.pointerId, x: e.clientX, y: e.clientY, ids, clicked: null, moved: false,
      frames: !!doc && !!membershipNodes(doc, ids), ...dragGuard, x0: e.clientX, y0: e.clientY, z0: vpRef.current.zoom,
      raw0: { x: 0, y: 0 }, alt: e.altKey, on: false, applied: { x: 0, y: 0 }, renameGroupId: g.id,
    }));
  }, [doc, editingId, movableOf, selecting, undo]); // eslint-disable-line react-hooks/exhaustive-deps

  const snapping = (altKey: boolean) => snapActive(snapOn, altKey);
  const snapTargets = (moving: readonly string[], frameId: string | null): SnapBox[] => {
    const skip = new Set(moving), shownNode = (n: { visible?: boolean }) => n.visible !== false;
    if (frameId) { const f = maker.byId.get(frameId); return f?.type === "frame" ? [worldBox(f), ...(maker.children.get(frameId) ?? []).filter((k) => !skip.has(k.id) && shownNode(k)).map(worldBox)] : []; }
    for (let grew = true; grew; ) { grew = false; for (const n of nodes) if (n.parentId && skip.has(n.parentId) && !skip.has(n.id)) (skip.add(n.id), (grew = true)); }
    return nearTargets(allNodes().filter((n) => !skip.has(n.id) && shownNode(n as { visible?: boolean })).map(worldBox), visibleWorldRect(vpRef.current, size), snapThreshold(vpRef.current.zoom));
  };
  const onResizeDown = useCallback((e: ReactPointerEvent, id: string, handle: Handle = "se") => {
    e.stopPropagation();
    const n = entityOf(id);
    if (!n || n.locked) return;
    saveCardField(hostRef.current);
    startDocDrag(e, (g) => ({ kind: "resize", pointerId: e.pointerId, x: e.clientX, y: e.clientY, id, handle, box: boxOf(n), ...g }));
  }, [entityOf, doc, undo]); // eslint-disable-line react-hooks/exhaustive-deps
  const onGroupResizeDown = (e: ReactPointerEvent, handle: Handle) => {
    e.stopPropagation();
    if (!group) return;
    saveCardField(hostRef.current);
    startDocDrag(e, (g) => ({ kind: "group", pointerId: e.pointerId, x: e.clientX, y: e.clientY, handle, bounds: group.bounds, boxes: group.members, allMedia: group.allMedia, ...g }));
  };
  const resizeMembersBy = (members: { id: string; box: Box }[], handle: Handle, dx: number, dy: number, lock: boolean) => {
    if (!doc) return;
    const boxes = members.length === 1 ? [resizeBox(members[0]!.box, handle, dx, dy, { lock })] : resizeGroup(members.map((m) => m.box), handle, dx, dy, { lock });
    doc.transact(() => { members.forEach((m, i) => setBounds(doc, m.id, boundsFromBox(boxes[i]!), LOCAL)); }, LOCAL);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, hostPoint(e));
    const d = drag.current;
    if (d && !owns(d, e.pointerId)) return;
    if (d?.kind === "pinch") { const a1 = touches.current.get(d.a), b1 = touches.current.get(d.b); if (a1 && b1) setVp(pinchViewport(d.vp, d.a0, d.b0, a1, b1)); return; }
    if (!d || !doc || doc.isDestroyed) return;
    const z = vpRef.current.zoom;
    if (d.kind === "pan") setVp({ ...d.vp, x: d.vp.x + e.clientX - d.x, y: d.vp.y + e.clientY - d.y });
    else if (d.kind === "marquee") {
      const r = hostRef.current?.getBoundingClientRect(), ox = r?.left ?? 0, oy = r?.top ?? 0;
      const box = rectFrom({ x: d.x - ox, y: d.y - oy }, { x: e.clientX - ox, y: e.clientY - oy });
      setMarquee(box);
      const a = screenToWorld(vpRef.current, { x: box.left, y: box.top }), b = screenToWorld(vpRef.current, { x: box.right, y: box.bottom });
      setSelected(unionIds(d.base, marqueeHits({ left: a.x, top: a.y, right: b.x, bottom: b.y }, allNodes())));
    } else if (d.kind === "move") {
      if (!d.settling) {
        moveTo(d, e.clientX, e.clientY, e.altKey);
        if (panelFrame && d.moved && !d.noDrop && d.ids.some((id) => { const n = byId.get(id) ?? maker.byId.get(id); return n && !n.locked && (n.type === "layer" || (n.type === "item" && !n.genJobId)); }))
          itemDragOver(hostRef.current, e.nativeEvent);
      }
    } else if (d.kind === "locked") {
      if (e.clientX === d.x && e.clientY === d.y) return;
      d.moved = true;
      if (!d.told) { setError(`Move: ${d.name} is locked; unlock it to move it`); d.told = true; }
    } else if (d.kind === "resize") resizeTo(d, e.clientX, e.clientY, e.shiftKey, e.altKey);
    else if (!d.stale) runHeld("Resize", () => resizeMembersBy(d.boxes, d.handle, (e.clientX - d.x) / z, (e.clientY - d.y) / z, groupLocksRatio(d.handle, d.allMedia, e.shiftKey)));
  };
  function resizeTo(d: Extract<Drag, { kind: "resize" }>, clientX: number, clientY: number, shiftKey: boolean, altKey: boolean) {
    if (!doc || doc.isDestroyed || d.stale) return;
    const onSnap = !d.peer && snapping(altKey), l = d.last;
    if (l && l.x === clientX && l.y === clientY && l.shift === shiftKey && l.on === onSnap) return;
    d.last = { x: clientX, y: clientY, shift: shiftKey, alt: altKey, on: onSnap };
    const z = vpRef.current.zoom, dx = (clientX - d.x) / z, dy = (clientY - d.y) / z;
    let b = resizeBox(d.box, d.handle, dx, dy, { lock: shiftKey });
    if (onSnap) {
      const m = maker.byId.get(d.id);
      const s = snapResize({ left: d.box.x, top: d.box.y, width: d.box.w, height: d.box.h }, d.handle, dx, dy, snapTargets([d.id], m && m.type !== "frame" ? m.parentId : null), z, shiftKey, m?.type === "frame" ? FRAME_EDGE_MAX : WORLD_LIMIT);
      b = { x: s.box.left, y: s.box.top, w: s.box.width, h: s.box.height }; showGuides(s.guides);
    } else showGuides([]);
    runHeld("Resize", () => setBounds(doc, d.id, boundsFromBox(b), LOCAL));
  }
  const currentBox = (ids: readonly string[]): SnapBox | null => {
    if (!doc) return null;
    const boxes: SnapBox[] = [];
    for (const id of ids) {
      const n = (doc.getMap("artboards").get(id) ?? doc.getMap("sections").get(id)) as Y.Map<unknown> | undefined;
      if (n && !n.get("locked")) boxes.push(worldBox(n.toJSON() as { left: number; top: number; width: number; height: number }));
    }
    return unionBox(boxes);
  };
  function moveTo(d: Extract<Drag, { kind: "move" }>, clientX: number, clientY: number, altKey: boolean) {
    if (!doc || doc.isDestroyed) return;
    const bounds = hostBoundsAt(clientX, clientY);
    if (!bounds) return;
    const onSnap = !d.peer && snapping(altKey);
    d.alt = altKey;
    if (clientX === d.x && clientY === d.y && (!d.moved || onSnap === d.on)) return;
    d.on = onSnap;
    const z = vpRef.current.zoom;
    if (z !== d.z0) { d.raw0 = { x: d.raw0.x + (d.x - d.x0) / d.z0, y: d.raw0.y + (d.y - d.y0) / d.z0 }; d.x0 = d.x; d.y0 = d.y; d.z0 = z; }
    const total = { x: d.raw0.x + (clientX - d.x0) / z, y: d.raw0.y + (clientY - d.y0) / z };
    const t = d.frames || d.groups ? releaseTarget(clientX, clientY, bounds) : null;
    if (d.groups) setGroupTarget(t && !t.frameId ? groupAt(d.groups, t.at) : null);
    const next = d.frames && t ? moveTargetFor(doc, d.ids, t.at, t.frameId, cachedItem) : null;
    const lone = d.snap ? maker.byId.get(d.snap.id) : undefined, frame = lone && lone.type !== "frame" ? maker.byId.get(lone.parentId) : undefined;
    const inFrame = (f: { left: number; top: number; width: number; height: number }) => !t || (Math.abs(t.at.x - f.left) <= f.width / 2 && Math.abs(t.at.y - f.top) <= f.height / 2);
    if (d.snap && !d.peer && lone && frame?.type === "frame" && inFrame(frame)) {
      const s = d.snap, raw = { ...s.start, left: s.start.left + total.x, top: s.start.top + total.y };
      const others = (maker.children.get(frame.id) ?? []).filter((k) => k.id !== lone.id && k.visible !== false).map((k) => frameLocalBox(frame, k));
      const snapped = !onSnap ? { box: raw, guides: [] } : snapBox(raw, { left: 0, top: 0, width: frame.width, height: frame.height }, others, z), b = snapped.box;
      runHeld("Move", () => setBounds(doc, lone.id, toWorld(frame, b.left, b.top, b.width, b.height), LOCAL));
      d.applied = { x: b.left - s.start.left, y: b.top - s.start.top };
      const fx = frame.left - frame.width / 2, fy = frame.top - frame.height / 2;
      showGuides(snapped.guides.map((g) => ({ axis: g.axis, at: g.at + (g.axis === "x" ? fx : fy) })));
    } else {
      let mx = total.x - d.applied.x, my = total.y - d.applied.y, lines: Guide[] = [];
      const cur = onSnap ? currentBox(d.ids) : null;
      if (cur) {
        const parents = new Set(d.ids.map((id) => maker.byId.get(id)).map((m) => (m && m.type !== "frame" ? m.parentId : null)));
        const own = parents.size === 1 ? maker.byId.get([...parents][0] ?? "") : undefined;
        const r = snapMove({ ...cur, left: cur.left + mx, top: cur.top + my }, snapTargets(d.ids, next ?? (own?.type === "frame" && t && inFrame(own) ? own.id : null)), z);
        mx = r.box.left - cur.left; my = r.box.top - cur.top; lines = r.guides;
      }
      if (mx || my) runHeld("Move", () => ops.moveNodes(doc, d.ids, mx, my, LOCAL));
      d.applied = { x: d.applied.x + mx, y: d.applied.y + my }; showGuides(lines);
    }
    d.moved = true; d.x = clientX; d.y = clientY;
    if (!d.frames) return;
    setMoveTarget((cur) => (cur === next ? cur : next));
    const out = t ? layersOutside(doc, d.ids, t.at) : [];
    setDragOut((cur) => (cur.join() === out.join() ? cur : out));
  }
  const onTouchEndCapture = (e: ReactPointerEvent) => { touches.current.delete(e.pointerId); };
  function endGesture(keep = false) {
    const d = drag.current; drag.current = null;
    if (d?.kind === "move" && !keep && live()) try { d.takeBack(); } catch (err) { setError(`Move: ${errMsg(err)}`); }
    if (d && "end" in d) d.end();
    if (d?.kind === "move" && d.hold) setHold(null);
    if (ownsCapture(d)) ownerGen.current++;
    if (held.current.length) queueMicrotask(() => cbRef.current.drainDrops());
    clearDragUi();
  }
  const onPointerEnd = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || !owns(d, e.pointerId) || doc?.isDestroyed) return;
    if (e.type === "lostpointercapture" && e.target !== e.currentTarget) return;
    if (d.kind === "move" && d.settling) return;
    const up = e.type === "pointerup";
    if (up) {
      if ((d.kind === "move" || d.kind === "locked") && d.clicked && !d.moved) setSelected([d.clicked]);
      if (d.kind === "move" && !d.moved && d.focusInput) d.focusInput.focus();
      if (d.kind === "move" && !d.moved && d.renameGroupId) {
        const g = groups.find((item) => item.id === d.renameGroupId);
        if (g && !g.locked) startTitle(g);
      }
      if (d.kind === "move" && d.moved && doc) { moveTo(d, e.clientX, e.clientY, e.altKey); showGuides([]); return releaseMove(d, e.clientX, e.clientY); }
      if (d.kind === "resize" && d.last && (e.clientX !== d.last.x || e.clientY !== d.last.y || (!d.peer && snapping(e.altKey) !== d.last.on))) resizeTo(d, e.clientX, e.clientY, e.shiftKey, e.altKey);
    }
    endGesture(up);
  };

  // ---------- references, groups & keys ----------
  const editingLayer = editor && maker.byId.get(editor.id);
  const editingNode = editor && (byId.get(editor.id) ?? (editingLayer?.type === "layer" ? editingLayer : undefined));
  useEffect(() => {
    if (editor && !editingNode) setEditor(null);
    if (renaming && !groups.some((g) => g.id === renaming && !g.locked)) setRenaming(null);
  }, [editor, editingNode, renaming, groups]);
  const editFrameText = (id: string) => { if (!refuseHeld("Text")) (setSelected([id]), setEditingId(id)); };
  const openReference = (id: string, replacing = false) => { if (!refuseHeld("Reference")) (setSelecting(false), setSelected([id]), setEditor({ id, replacing })); };
  const closeReference = () => { setEditor(null); hostRef.current?.focus({ preventScroll: true }); };
  const startTitle = (g: GroupInfo) => { setRenaming(g.id); setVp((v) => titleInView(v, size, g, leftW)); };
  const makeGroup = (ids: readonly string[] = sel, workingSel?: { ids: string[] }): boolean => {
    if (!doc || !ids.length || refuseHeld("Group")) return false;
    const liveState = readLiveDoc(doc);
    const idSet = new Set(ids);
    let created = false;
    run("Group", () => {
      const id = groupNodes(doc, ids.filter((nid) => !idSet.has((liveState ? liveState.itemById.get(nid)?.parentId : byId.get(nid)?.parentId) ?? "")), undefined, LOCAL);
      setSelecting(false); setSelected([]); if (workingSel) workingSel.ids = []; startTitle(listGroups(doc).find((g) => g.id === id)!);
      created = true;
    });
    return created;
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!doc || sidebarSheet) return;
    const t = e.target as HTMLElement, mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
    const canvasUndo = mod && k === "z" && !!t.closest("[data-canvas-undo]") && !t.closest(TEXT_ENTRY);
    if (!canvasUndo && (t.closest(FIELD_SEL) || (t !== e.currentTarget && t.closest("[data-hotkey-boundary]")))) return;
    const navKey = e.key === "Delete" || e.key === "Backspace" || e.key === "Enter" || e.key === " " || e.key.startsWith("Arrow");
    const resizeKey = e.key.startsWith("Arrow") && !!t.closest('button[data-handle="se"]');
    if (t.closest(CONTROL_SEL) && navKey && !resizeKey) return;
    if (arrangeKey(e.nativeEvent)) return;
    const isHeld = (what: string) => {
      if (!cbRef.current.held()) return false;
      if (!e.repeat) setError(`${what} ${HELD_NOTICE}`);
      if (what === "Delete") cbRef.current.noDrop();
      return true;
    };
    if (mod && !e.altKey && !e.shiftKey && k === "g" && sel.length) { e.preventDefault(); if (!e.repeat) makeGroup(); }
    else if (mod && k === "z") {
      e.preventDefault();
      if (isInteracting() || isHeld(e.shiftKey ? "Redo" : "Undo")) return;
      stepUndo(e.shiftKey ? "redo" : "undo");
      if (canvasUndo) requestAnimationFrame(() => { if (!document.activeElement || document.activeElement === document.body) hostRef.current?.focus(); });
    } else if ((e.key === "Delete" || e.key === "Backspace") && sel.length) {
      e.preventDefault(); if (!isHeld("Delete")) { deleteSelection(); hostRef.current?.focus(); }
    } else if (mod && k === "d" && sel.length) {
      e.preventDefault(); if (!isHeld("Duplicate")) run("Duplicate", () => setSelected(duplicate(doc, sel, LOCAL)));
    } else if (e.key === "Escape") { setSelecting(false); setSelected([]); }
    else if (sel.length && e.key.startsWith("Arrow")) {
      e.preventDefault();
      if (drag.current?.kind === "locked" || isHeld(resizeKey ? "Resize" : "Move")) return;
      const dist = (e.shiftKey ? 50 : 10) / vp.zoom, dx = e.key === "ArrowLeft" ? -dist : e.key === "ArrowRight" ? dist : 0, dy = e.key === "ArrowUp" ? -dist : e.key === "ArrowDown" ? dist : 0;
      if (!e.repeat) capture.current = null;
      try {
        if (resizeKey) captured("resize", () => resizeMembersBy(resizeMembers, "se", dx, dy, !!group?.allMedia));
        else captured("arrow", () => ops.moveNodes(doc, movableOf(sel), dx, dy, LOCAL));
        setError(null);
      } catch (err) { setError(`${resizeKey ? "Resize" : "Move"}: ${errMsg(err)}`); }
    } else if (!mod && !e.shiftKey && !e.altKey && !e.repeat && !composing(e) && k === SNAP_KEY) { e.preventDefault(); toggleSnap(); }
    else if (!mod && !e.shiftKey && !e.altKey && !e.repeat && !composing(e) && !sheetOpen && k === ANNOTATE_KEY) { e.preventDefault(); toggleAnnotate(); }
    else if (!mod && !e.shiftKey && !e.altKey && !e.repeat && !sheetOpen && k === AGENT_DOCK_KEY) { if (openAgentDock()) e.preventDefault(); }
    else if (e.key === "Enter" && t.dataset.testid?.startsWith("canvas-node-")) {
      const id = t.dataset.testid.slice("canvas-node-".length);
      if (e.shiftKey || selecting) toggleSel(id);
      else if (one?.id === id) openReference(id); else setSelected([id]);
    } else if (e.key === "Enter" && /^maker-(node|frame)-[^-]/.test(t.dataset.testid ?? "") && t.getAttribute("role") === "group") {
      e.preventDefault();
      const id = t.dataset.testid!.replace(/^maker-(node|frame)-/, ""), m = maker.byId.get(id);
      if (m?.type === "layer" && reference?.id === id) openReference(id);
      else if (m?.type === "text" && sel.length === 1 && sel[0] === id && !m.locked) { if (!refuseHeld("Text")) setEditingId(id); }
      else setSelected([id]);
    } else if (!e.repeat && !composing(e) && !t.closest(FIELD_SEL)) {
      const customShortcutTool = canvasChrome.tools.find(
        (tool) => !tool.hidden && tool.action.kind !== "builtin" && matchesToolShortcut(tool.shortcut, e.nativeEvent),
      );
      if (customShortcutTool) {
        e.preventDefault();
        void runChromeTool(customShortcutTool);
      }
    }
  };

  // ---------- drops, moves & tray drags ----------
  const dropInFrame = useCallback(async (list: readonly ItemSummary[], frameId: string, at: Pt) => {
    const d = docRef.current;
    if (!d) return;
    if (!onlineManager.isOnline()) return setError(`Drop into frame: ${OFFLINE_NOTICE}`);
    try {
      const read = await fetchItems(list.map((s) => s.id)), items = list.map((s) => read.get(s.id) ?? null);
      if (docRef.current !== d || d.isDestroyed) return;
      if (cbRef.current.held()) return setError(`Drop into frame ${HELD_NOTICE}`);
      const frame = getFrame(d, frameId);
      if (frame?.locked) return setError("Drop into frame: the frame is locked");
      const found = items.filter((i): i is StashItem => !!i);
      const r = withUndo(() => frame ? (() => { const into = dropIntoFrame(d, frameId, found, at); return { ids: into.ids, skipped: into.skipped.map((x) => `${x.title}: ${x.reason}`) }; })() : placeDropped(d, found, { at, frameId: null }));
      if (r.ids.length) setSelected(r.ids);
      const gone = list.filter((_, i) => !items[i]);
      const problems = [...(!frame && found.length ? ["the frame was deleted, so the items were placed on the canvas"] : []), ...r.skipped, ...(gone.length ? [`${gone.map((s) => s.title || "Untitled").join(", ")} ${gone.length === 1 ? "is" : "are"} no longer in the library`] : [])];
      setError(problems.length ? `Drop into frame: ${problems.join("; ")}` : null);
    } catch (e) { if (docRef.current === d) setError(`Drop into frame: ${errMsg(e)}`); }
  }, [fetchItems, withUndo]);

  const clientToWorld = (r: DOMRect, x: number, y: number) => screenToWorld(vpRef.current, { x: x - r.left, y: y - r.top });
  const hitFrameId = (hit: ReturnType<typeof frameDropTarget>) => (hit && "frame" in hit ? hit.frame.id : null);
  const frameUnder = useCallback((clientX: number, clientY: number) => {
    const host = hostRef.current, d = docRef.current;
    return host && d ? frameDropTarget(d, clientToWorld(host.getBoundingClientRect(), clientX, clientY)) : null;
  }, []);
  const hostBoundsAt = (x: number, y: number) => { const r = hostRef.current?.getBoundingClientRect(); return r && x >= r.left && x < r.right && y >= r.top && y < r.bottom ? r : null; };
  const releaseTarget = (clientX: number, clientY: number, r = hostBoundsAt(clientX, clientY)) => {
    if (!r) return null;
    const at = clientToWorld(r, clientX, clientY);
    return { at, frameId: hitEl(clientX, clientY)?.closest(PANEL_SEL) ? null : hitFrameId(frameUnder(clientX, clientY)) };
  };
  const releaseMove = (d: Extract<Drag, { kind: "move" }>, clientX: number, clientY: number) => {
    const t = releaseTarget(d.x, d.y);
    if (!doc || !t) return endGesture(false);
    if (handOver(d, clientX, clientY)) return;
    if (!d.frames) return endGesture(settleMove(d, t, () => undefined));
    const need = membershipItemIds(doc, d.ids, t.at, t.frameId);
    if (!need.length) return endGesture(settleMove(d, t, cachedItem));
    d.settling = true;
    fetchItems(need).then(
      (items) => { if (drag.current === d && live()) endGesture(settleMove(d, t, (id) => items.get(id))); },
      (err: unknown) => { if (drag.current === d && live()) { setError(`Move: the library could not be read (${errMsg(err)})`); endGesture(false); } },
    );
  };
  const handOver = (d: Extract<Drag, { kind: "move" }>, clientX: number, clientY: number): boolean => {
    const target = hitEl(clientX, clientY)?.closest(`[${ITEM_DROP_ATTR}]`);
    if (!target || !doc) return false;
    if (d.noDrop) return (endGesture(false), true);
    const ids = [...new Set(d.ids.flatMap((id) => { const n = getEntity<ItemNode | LayerNode>(doc, "artboards", id); return n && !n.locked && (n.type === "layer" || (n.type === "item" && !n.genJobId)) ? [n.itemId] : []; }))].slice(0, TRAY_DRAG_MAX);
    if (!ids.length) return false;
    endGesture(false);
    const back = d.hold?.filter((id) => getEntity(doc, "artboards", id));
    if (back?.length) setSelected(back);
    const knownMap = new Map(ids.map((id) => { const item = cachedItem(id); return [id, item ? summaryFromItem(item) : undefined] as const; }));
    const need = ids.filter((id) => !knownMap.get(id));
    if (!need.length) return (void dropOnTarget(target, ids.map((id) => knownMap.get(id)!)), true);
    const latest = beginItemDrop(target), current = () => latest() && live() && target.isConnected;
    fetchItems(need).then(
      (items) => {
        if (!current()) return;
        const gone = need.filter((id) => !items.get(id));
        if (gone.length) return setError(`Add to section: ${gone.length} item(s) are no longer in the library`);
        void dropOnTarget(target, ids.map((id) => knownMap.get(id) ?? summaryFromItem(items.get(id)!)));
      },
      (err: unknown) => { if (current()) setError(`Add to section: the library could not be read (${errMsg(err)})`); },
    );
    return true;
  };
  const settleMove = (d: Extract<Drag, { kind: "move" }>, t: { at: Pt; frameId: string | null }, itemOf: (itemId: string) => StashItem | null | undefined): boolean => {
    if (!doc) return false;
    try {
      if (d.frames) {
        const r = settleFrameMove(doc, d.ids, t.at, t.frameId, itemOf, cacheFromItem);
        setError(r.problem);
        if (r.refused) return false;
        if (undo && r.steps.length) markMembershipStep(undo, r.steps);
        if (d.groups && t.frameId) doc.transact(() => { for (const g of d.groups!) if (g.autoFitEnabled && g.memberIds.some((m) => d.ids.includes(m)) && doc.getMap("sections").has(g.id) && !groupMemberIds(doc, g.id).length) setBounds(doc, g.id, g.bounds, LOCAL); }, LOCAL);
      }
      if (d.groups && (!d.frames || !t.frameId)) setError(dropOnGroup(doc, d.groups, d.ids, t.at));
      return true;
    } catch (err) { setError(`Move: ${errMsg(err)}`); return false; }
  };

  const dropSpot = (hit: ReturnType<typeof frameDropTarget>, r: DOMRect, x: number, y: number) =>
    hit && "frame" in hit ? hit.at : hit && "beside" in hit ? hit.beside : clientToWorld(r, x, y);
  const dropAt = useCallback((list: readonly ItemSummary[], clientX: number, clientY: number) => {
    const r = hostBoundsAt(clientX, clientY);
    if (!r) return;
    const under = hitEl(clientX, clientY);
    if (dropOnTarget(under, list) || under?.closest(PANEL_SEL)) return;
    const hit = frameUnder(clientX, clientY);
    if (hit && "frame" in hit) return void dropInFrame(list, hit.frame.id, hit.at);
    const at = dropSpot(hit, r, clientX, clientY);
    void placeFresh(list, (s, i) => place(s, { x: at.x + i * TRAY_DROP_STEP, y: at.y }));
  }, [dropInFrame, frameUnder, place, placeFresh]);

  const startTrayDrag = useCallback((input: ItemSummary | readonly ItemSummary[], e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    const list = Array.isArray(input) ? input : [input], s = list[0];
    if (list.length > TRAY_DRAG_MAX) return setError(`Drag up to ${TRAY_DRAG_MAX} items or use Add all in Assets.`);
    if (!s) return;
    if (e.pointerType === "mouse") e.preventDefault();
    const pointerId = e.pointerId, start = { x: e.clientX, y: e.clientY };
    let active = false;
    trayStop.current?.();
    const stop = () => { if (trayStop.current === stop) trayStop.current = null; off(); setGhost(null); };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!active && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 5) return;
      if (!active && cbRef.current.sheetNow) hideSidebar(false);
      active = true; itemDragOver(hostRef.current, ev);
      setGhost({ s, x: ev.clientX, y: ev.clientY, frameId: hitFrameId(frameUnder(ev.clientX, ev.clientY)) });
    };
    const off = on(
      [window, "pointermove", onMove as EventListener],
      [window, "pointerup", ((ev: PointerEvent) => { if (ev.pointerId === pointerId) (stop(), active && dropAt(list, ev.clientX, ev.clientY)); }) as EventListener],
      [window, "pointercancel", ((ev: PointerEvent) => { if (ev.pointerId === pointerId) stop(); }) as EventListener],
      [window, "blur", stop],
    );
    trayStop.current = stop;
  }, [dropAt, frameUnder, hideSidebar]);

  // ---------- desktop file drop & native drop ----------
  const dropBlocked = () => undoBusy.current || ownsCapture(drag.current);
  const dropAlive = (job: FileDropJob) => mounted.current && live(job.doc) && currentRequestScope().workspaceId === job.scope.workspaceId;
  const dropDone = (id: number) => setUploading((u) => u.filter((x) => x.id !== id));
  const readDrop = async (job: FileDropJob) => {
    if (!dropAlive(job)) return dropDone(job.id);
    const ctl = new AbortController(), gen = ownerGen.current;
    dropReads.current.add(ctl);
    const fresh = await recheckCreated(job.batch, (id, signal) => fetchItem(id, signal, job.scope), { signal: ctl.signal });
    dropReads.current.delete(ctl);
    if (ctl.signal.aborted || !dropAlive(job)) return dropDone(job.id);
    held.current.push({ ...job, batch: fresh, failed: [...job.failed, ...fresh.failed], readGen: gen });
    held.current.sort((a, b) => a.id - b.id);
    cbRef.current.drainDrops();
  };
  const writeDrop = (job: FileDropJob) => {
    dropDone(job.id);
    if (!job.batch.created.length) return setError(dropNotice(job.refused, job.failed));
    withUndo(() => {
      try { const r = placeDropped(job.doc, job.batch.created, job.target); if (r.ids.length) setSelected(r.ids); setError(dropNotice(job.refused, job.failed, r.skipped)); }
      catch (err) { setError(`Drop: ${errMsg(err)}`); }
    });
  };
  const onFileDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const d = docRef.current, host = hostRef.current;
    if (!d || d.isDestroyed || !host) return;
    const files = droppedFiles(e.dataTransfer);
    if (!files.length) return;
    if ((e.target as Element | null)?.closest?.(PANEL_SEL)) return setError("Drop: drop files on the canvas, not on a panel");
    const hit = frameUnder(e.clientX, e.clientY), target: DropTarget = { at: dropSpot(hit, host.getBoundingClientRect(), e.clientX, e.clientY), frameId: hitFrameId(hit) };
    const { ok, refused } = splitDroppedFiles(files);
    if (!ok.length) return setError(dropNotice(refused, []));
    const id = ++dropSeq.current, scope = currentRequestScope();
    setUploading((u) => [...u, { id, files: ok.length, waiting: false }]);
    void ingestFiles(ok, undefined, scope).then(({ created, names, failed }) => {
      if (!mounted.current || currentRequestScope().workspaceId !== scope.workspaceId) return dropDone(id);
      if (created.length) for (const queryKey of [["canvas-tray"], ["items"], ["facets"]]) void queryClient.invalidateQueries({ queryKey });
      if (docRef.current !== d || d.isDestroyed) return dropDone(id);
      setUploading((u) => u.map((x) => (x.id === id ? { ...x, waiting: true } : x)));
      void readDrop({ id, doc: d, batch: { created, names }, failed, refused, target, scope, readGen: ownerGen.current, rereads: 0 });
    });
  };
  const onDrop = (e: React.DragEvent) => {
    const raw = e.dataTransfer.getData(STASH_ITEM_MIME);
    if (!raw) return hasFiles(e.dataTransfer) ? onFileDrop(e) : undefined;
    e.preventDefault();
    const r = hostRef.current!.getBoundingClientRect();
    run("Place", () => {
      const parsed = ItemSummarySchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw new Error("the dropped data is not a library item");
      const s = parsed.data, hit = frameUnder(e.clientX, e.clientY);
      if (hit && "frame" in hit) return void dropInFrame([s], hit.frame.id, hit.at);
      void placeFresh([s], (f) => place(f, dropSpot(hit, r, e.clientX, e.clientY)));
    });
  };

  // ---------- viewport, fit, thread reveal & creation ----------
  const zoomBy = (f: number) => setVp((v) => zoomAt(v, clampZoom(v.zoom * f), { x: centreX, y: centreY }));
  const floatingThread = () => {
    if (narrow || dockPinned || sidebarSheet) return null;
    const dock = document.querySelector<HTMLElement>('[data-testid="agent-dock"][data-dock-view="thread"]:not([data-pinned])');
    const panel = dock?.querySelector('[data-testid="agent-panel"]')?.getBoundingClientRect(), host = hostRef.current?.getBoundingClientRect();
    if (!host || !dock || !panel?.width || !panel.height || dock.style.visibility === "hidden") return null;
    return { dock, left: panel.left - host.left, right: panel.right - host.left, top: panel.top - host.top, bottom: panel.bottom - host.top };
  };
  const insets = (withInspector: boolean, makeType: string | null = activeFrame?.makeType ?? null, panel = floatingThread()) => {
    const margins = fitInsets(size), bottom = Math.max(150 + railH, narrow && chromeM.chrome && !sheetOpen ? size.height - chromeM.chrome.top + DOCK_GAP : 0);
    const base = { ...margins, bottom, left: margins.left + railW };
    const docked = withInspector && !narrow && !inspectorYields(size, layoutFor(makeType, true, 0), { narrow, pinned: dockPinned, inspectWins });
    const padding = dockInsets(base, size, { ...layoutFor(makeType, docked, 0), fitLeft: fitSidebar(sidebarRight(makeType, withInspector)).reserve }, narrow, withInspector && (narrow || docked), railH);
    if (!panel) return padding;
    const band = visibleBand({ x: 0, y: 0, zoom: 1 }, size.width - padding.right, size.height, panel, padding.bottom, padding.left);
    return band ? { left: band.x, top: Math.max(padding.top, band.y), right: size.width - band.x - band.width, bottom: size.height - band.y - band.height } : padding;
  };
  const openingView = useRef<Viewport | null>(null), revealedThread = useRef(false);
  useEffect(() => {
    const panel = floatingThread();
    if (!panel) { openingView.current = null; revealedThread.current = false; return; }
    if (revealedThread.current) return;
    const v = (openingView.current ??= vpRef.current);
    const reveal = (rect: typeof panel) => {
      if (vpRef.current !== v || drag.current || trayStop.current) return;
      const bounds = contentRect(allNodes().filter((n) => {
        if (n.visible === false) return false;
        const r = nodeRect(n);
        return r.left * v.zoom + v.x >= rect.left && r.right * v.zoom + v.x <= rect.right && r.top * v.zoom + v.y >= rect.top && r.bottom * v.zoom + v.y <= rect.bottom;
      }));
      if (!bounds) return;
      revealedThread.current = true;
      setVp(revealViewport(v, size, bounds, insets(!!activeFrame, activeFrame?.makeType, rect)));
    };
    reveal(panel);
    if (revealedThread.current) return;
    const settle = (event: Event) => {
      if (event.target !== panel.dock) return;
      panel.dock.removeEventListener("transitionend", settle);
      const final = floatingThread();
      if (final) (reveal(final), (revealedThread.current = true));
    };
    return on([panel.dock, "transitionend", settle]);
  }, [chromeM.chrome]); // eslint-disable-line react-hooks/exhaustive-deps

  const fit = () => {
    const liveState = readLiveDoc(doc);
    const liveNodes = liveState
      ? [...liveState.liveItems, ...liveState.liveMaker.frames, ...liveState.liveCards, ...liveState.livePanels]
      : allNodes();
    const liveGroups = liveState ? liveState.liveGroups : groups;
    const rect = contentRect([...liveNodes, ...liveGroups.map((g) => g.bounds)]), pad = insets(!!activeFrame && (!narrow || inspectorOpen));
    if (liveGroups.length) pad.top = Math.max(pad.top, 100);
    setVp(rect ? fitViewport(rect, size, pad) : { x: centreX, y: centreY, zoom: 1 });
  };
  // A group is not a node: show its outline, and select what is in it.
  const focusOn = (ids: readonly string[], select = true, currentSel: readonly string[] = sel) => {
    const liveState = readLiveDoc(doc);
    const liveGroups = liveState ? liveState.liveGroups : groups;
    const groupById = new Map(liveGroups.map((g) => [g.id, g])), wanted = [...new Set(ids)];
    const lookup = (id: string) => (liveState ? liveState.entity(id) : entityOf(id));
    const found = wanted.flatMap((id) => lookup(id) ?? []) as unknown as CanvasItemNode[], shown = wanted.flatMap((id) => groupById.get(id) ?? []);
    if (!found.length && !shown.length) return null;
    const there = new Set([...found, ...shown].map((n) => n.id)), focused = wanted.filter((id) => there.has(id));
    const picked = [...new Set(focused.flatMap((id) => groupById.get(id)?.memberIds ?? [id]))];
    if (select) setSelected(picked);
    // selecting anything in a frame opens the inspector: keep clear of it
    const frame = select ? (liveState ? liveState.frameFor(picked) : frameOf(picked)) : activeFrame, pad = frame ? insets(!narrow || inspectorOpen, frame.makeType) : insets(false);
    if (shown.length) pad.top = Math.max(pad.top, 100);
    setVp(fitViewport(contentRect([...found, ...shown.map((g) => g.bounds)]), size, pad));
    return { focused, selected: select ? picked : [...currentSel] };
  };
  const focusNodes = (ids: readonly string[]) => { focusOn(ids); };
  const focusNodesStable = useCallback((ids: readonly string[]) => cbRef.current.focusNodes(ids), []);
  const pickLayer = useCallback((id: string) => cbRef.current.pick(id), []);
  const cardEdit = useCallback((what: string, fn: () => void) => cbRef.current.step(what, fn), []);
  const layerEdit = useMemo(() => (doc ? { doc, run: (what: string, fn: () => void) => cbRef.current.step(what, fn), undo: (dir: "undo" | "redo") => cbRef.current.undo(dir) } : null), [doc]);
  const highlightNodeIds = useCallback((ids: readonly string[]) => setHighlighted(ids.length ? [...new Set(ids)] : []), []);
  const fitFrame = (id: string, withInspector: boolean) => { const f = doc ? getFrame(doc, id) : null; if (f) setVp(fitViewport(nodeRect(f), size, insets(withInspector, f.makeType))); };
  const createFrame = (makeType: Parameters<typeof newFrame>[1], presetId: string): string | null => {
    if (!doc || refuseHeld("New frame")) return null;
    let id: string | null = null;
    run("New frame", () => { id = newFrame(doc, makeType, presetId, viewCentre(), LOCAL); setSelected([id]); fitFrame(id, !narrow || inspectorOpen); });
    return id;
  };
  const createCard = (cardKind: CardKind): string | null => {
    const label = cardKind === "note" ? "New note" : "New checklist";
    if (!doc || refuseHeld(label)) return null;
    let id: string | null = null;
    run(label, () => {
      const at = findFreeCentre(doc, { near: viewCentre(), ...CARD_SIZE[cardKind] });
      id = addCard(doc, { cardKind, x: at.x, y: at.y }, LOCAL);
      setSelected([id]);
      const focusId = id;
      requestAnimationFrame(() => hostRef.current?.querySelector<HTMLInputElement>(`[data-card-id="${CSS.escape(focusId)}"] [data-testid=canvas-card-title]`)?.focus());
    });
    return id;
  };
  const insert = (kind: InsertKind) => {
    if (!doc || !activeFrame || refuseHeld("Add")) return;
    run("Add", () => { const id = insertIntoFrame(doc, activeFrame, kind, LOCAL); setSelected([id]); if (kind === "text") setEditingId(id); });
  };
  const commitText = (id: string, text: string, measured: number) => {
    if (refuseHeld("Text")) return false;
    const n = maker.byId.get(id);
    if (n?.type === "text" && n.locked) { setError("Text is locked. Unlock it to save, or press Escape to discard."); return false; }
    setEditingId(null); hostRef.current?.focus();
    if (!doc || !n || n.type !== "text") return;
    const frame = maker.byId.get(n.parentId);
    run("Text", () => doc.transact(() => {
      if (text !== n.text) setText(doc, id, text, LOCAL);
      // measured is the height on screen; the layer stores it before its scale, and its first line stays put, turned or not
      const scale = Math.abs(n.scaleY || 1), shown = n.height * scale;
      if (frame?.type === "frame" && measured > shown + 0.5) {
        const height = Math.min(WORLD_LIMIT, Math.max(1, measured / scale)), down = (height * scale - shown) / 2, turn = ((n.angle ?? 0) * Math.PI) / 180;
        setBounds(doc, id, { left: n.left - Math.sin(turn) * down, top: n.top + Math.cos(turn) * down, height }, LOCAL);
      }
    }, LOCAL));
  };

  cbRef.current = {
    sel, activeFrameId: activeFrame?.id ?? null, narrow, sheetNow: sidebarSheet, phonePinWidth: size.width - railW - 2 * (PIN_HANDLE + 4), pinCentre: viewCentre,
    focusNodes, step, undo: stepUndo,
    pick: (id) => { const f = frameOf([id]); if (fitSidebar(sidebarRight(f?.makeType ?? null, !!f)).mode === "sheet") hideSidebar(false); focusNodes([id]); },
    noDrop: () => { if (drag.current?.kind === "move") drag.current.noDrop = true; },
    held: () => {
      const d = drag.current;
      if (d?.kind === "move" && !d.moved && !d.settling) { endGesture(true); releaseCapture(hostRef.current, d.pointerId); return false; }
      return ownsCapture(d);
    },
    cancel: () => {
      const d = drag.current;
      if (!d || !(d.kind === "move" || d.kind === "resize" || d.kind === "group")) return false;
      if (d.kind !== "move" && live()) try { d.takeBack(); } catch (err) { setError(`Resize: ${errMsg(err)}`); }
      endGesture(false); releaseCapture(hostRef.current, d.pointerId);
      return true;
    },
    resnap: (alt) => {
      const d = drag.current;
      if (d?.kind === "move" && d.moved && !d.settling) moveTo(d, d.x, d.y, alt ?? d.alt);
      else if (d?.kind === "resize" && d.last) resizeTo(d, d.last.x, d.last.y, d.last.shift, alt ?? d.last.alt);
    },
    drainDrops: () => {
      while (held.current.length && !dropBlocked()) {
        const job = held.current.shift()!;
        if (!dropAlive(job)) dropDone(job.id);
        else if (job.readGen !== ownerGen.current && job.rereads < 3) void readDrop({ ...job, rereads: job.rereads + 1 });
        else writeDrop(job);
      }
    },
    reveal: (r) => setVp((v) => {
      const at = narrow && v.zoom < 1 ? { ...v, zoom: 1 } : v, base = insets(false, null, null), w = (r.right - r.left) * at.zoom;
      const left = narrow ? Math.max(railW + PIN_HANDLE, railW + Math.floor((size.width - railW - w) / 2)) : 0;
      const band = narrow ? { ...base, left, right: Math.max(0, size.width - left - w) } : base;
      const dock = document.querySelector<HTMLElement>("[data-testid=agent-dock]:not([data-pinned]) [data-testid=agent-panel]")?.getBoundingClientRect();
      const bottom = dock && dock.height > 0 ? Math.max(band.bottom, size.height - (dock.top - (hostRef.current?.getBoundingClientRect().top ?? 0)) + DOCK_GAP) : band.bottom;
      return revealViewport(at, size, r, { ...band, bottom, left: narrow ? band.left : Math.max(band.left, leftW + DOCK_GAP), right: Math.max(band.right, pinColumn + DOCK_GAP) });
    }),
  };

  // ---------- declarative chrome actions & client-command receiver ----------
  const pinWidget = (title: string, artifactId: string, props?: Record<string, unknown>, ids: readonly string[] = sel) => {
    if (!doc || refuseHeld("Pin widget")) return null;
    const liveState = readLiveDoc(doc);
    const targetFrame = liveState ? liveState.frameFor(ids) : frameOf([...ids]);
    let id: string | null = null;
    run("Pin widget", () => {
      const at = viewCentre();
      id = pinWidgetPanel(doc, {
        title,
        artifactId,
        props,
        x: at.x,
        y: at.y,
        targetIds: targetFrame ? [targetFrame.id] : [],
      }, LOCAL);
      setSelected([id]);
    });
    return id;
  };

  const runBuiltInAction = async (
    rawRef: string,
    args?: Record<string, unknown>,
    visited: Set<string> = new Set(),
    workingSel?: { ids: string[] },
  ): Promise<"ok" | "failed" | "unknown"> => {
    const rawNorm = rawRef.trim().toLowerCase().replace(/_/g, "-");
    const ref = normalizeBuiltInRef(rawRef);
    const activeSel = workingSel ? workingSel.ids : sel;
    const liveState = readLiveDoc(doc);
    const activeOne = activeSel.length === 1 ? (liveState ? liveState.itemById.get(activeSel[0]!) : byId.get(activeSel[0]!)) : undefined;
    const activeLockable = liveState ? liveState.lockable(activeSel) : lockableOf(activeSel);
    const applySel = (next: string[]) => {
      setSelected(next);
      if (workingSel) workingSel.ids = [...next];
    };
    switch (ref) {
      case "zoom-out":
        zoomBy(typeof args?.factor === "number" && args.factor > 0 ? 1 / args.factor : 1 / 1.25);
        return "ok";
      case "zoom-in":
        zoomBy(typeof args?.factor === "number" && args.factor > 0 ? args.factor : 1.25);
        return "ok";
      case "zoom":
      case "fit":
        fit();
        return "ok";
      case "set-viewport":
        if (args?.fit) fit();
        else {
          setVp((v) => ({
            x: typeof args?.x === "number" && Number.isFinite(args.x) ? args.x : v.x,
            y: typeof args?.y === "number" && Number.isFinite(args.y) ? args.y : v.y,
            zoom: typeof args?.zoom === "number" && args.zoom > 0 && Number.isFinite(args.zoom) ? clampZoom(args.zoom) : v.zoom,
          }));
        }
        return "ok";
      case "snap":
        if (typeof args?.enabled === "boolean") {
          setSnapOn(args.enabled);
          try { window.localStorage.setItem(SNAP_STORAGE_KEY, args.enabled ? "on" : "off"); } catch {}
        } else {
          toggleSnap();
        }
        return "ok";
      case "new-frame": {
        const id = createFrame(
          (typeof args?.makeType === "string" ? args.makeType : "board") as Parameters<typeof newFrame>[1],
          typeof args?.presetId === "string" ? args.presetId : "board-free",
        );
        if (!id) return "failed";
        if (workingSel) workingSel.ids = [id];
        return "ok";
      }
      case "add-note": {
        const id = createCard("note");
        if (!id) return "failed";
        if (workingSel) workingSel.ids = [id];
        return "ok";
      }
      case "add-checklist": {
        const id = createCard("checklist");
        if (!id) return "failed";
        if (workingSel) workingSel.ids = [id];
        return "ok";
      }
      case "create-card": {
        const id = createCard(args?.cardKind === "checklist" ? "checklist" : "note");
        if (!id) return "failed";
        if (workingSel) workingSel.ids = [id];
        return "ok";
      }
      case "recipe": {
        const recipeBtn = hostRef.current?.querySelector<HTMLButtonElement>('[data-testid="canvas-tool-recipe"]');
        if (recipeBtn) recipeBtn.click();
        else openCanvasChat(canvasId, typeof args?.prompt === "string" ? args.prompt : "");
        return "ok";
      }
      case "delete": {
        const kept = deleteSelection(activeSel);
        if (workingSel) workingSel.ids = kept;
        return "ok";
      }
      case "duplicate": {
        if (!doc || !activeSel.length || refuseHeld("Duplicate")) return "failed";
        let created: string[] = [];
        run("Duplicate", () => { created = duplicate(doc, activeSel, LOCAL); applySel(created); });
        return created.length ? "ok" : "failed";
      }
      case "group":
        return makeGroup(activeSel, workingSel) ? "ok" : "failed";
      case "tray":
        if (rawNorm === "open-tray") sidebar.show("assets");
        else sidebar.library();
        return "ok";
      case "layers":
      case "open-layers":
        sidebar.show("layers");
        return "ok";
      case "chats":
      case "open-chats":
        sidebar.show("chats");
        return "ok";
      case "display":
        if (activeOne && doc && !activeOne.locked && !refuseHeld("Display")) {
          const nextDisplay = args?.display === "card" || args?.display === "sheet" ? args.display : activeOne.display === "sheet" ? "card" : "sheet";
          run("Display", () => ops.setDisplay(doc, activeOne.id, nextDisplay, LOCAL));
        }
        return "ok";
      case "explode": {
        const id = typeof args?.nodeId === "string" ? args.nodeId : activeOne?.id;
        if (!id || refuseHeld("Explode")) return "failed";
        return (await explodeNode(id, workingSel)) ? "ok" : "failed";
      }
      case "detach": {
        const target = typeof args?.nodeId === "string"
          ? (liveState ? liveState.itemById.get(args.nodeId) : byId.get(args.nodeId))
          : activeOne;
        if (!target) return "failed";
        return (await detachPart(target, workingSel)) ? "ok" : "failed";
      }
      case "motion":
        return (await makeMotion(activeSel, workingSel)) ? "ok" : "failed";
      case "lock": {
        if (typeof args?.locked === "boolean") {
          if (!doc || !activeLockable.length) return "failed";
          const wantLock = args.locked;
          let ok = false;
          step(wantLock ? "Lock" : "Unlock", () => { setLocked(doc, activeLockable.map((n) => n.id), wantLock, LOCAL); ok = true; });
          return ok ? "ok" : "failed";
        }
        return toggleLock(activeSel) ? "ok" : "failed";
      }
      case "unlock": {
        if (!doc || !activeLockable.length) return "failed";
        let ok = false;
        step("Unlock", () => { setLocked(doc, activeLockable.map((n) => n.id), false, LOCAL); ok = true; });
        return ok ? "ok" : "failed";
      }
      case "front":
      case "forward":
      case "backward":
      case "back":
        arrange(ref, activeSel);
        return "ok";
      case "undo":
        stepUndo("undo");
        return "ok";
      case "redo":
        stepUndo("redo");
        return "ok";
      case "select-all": {
        const all = liveState
          ? [...liveState.liveItems, ...liveState.liveMaker.frames, ...liveState.liveCards, ...liveState.livePanels]
          : [...nodes, ...maker.frames, ...floats];
        applySel(all.filter((n) => n.visible !== false && !n.locked).map((n) => n.id));
        return "ok";
      }
      case "clear-selection":
      case "deselect":
        applySel([]);
        return "ok";
      case "focus-nodes": {
        if (!Array.isArray(args?.ids)) return "failed";
        const ids = args.ids.filter((x): x is string => typeof x === "string");
        if (!args.ids.length) {
          applySel([]);
          return "ok";
        }
        if (!ids.length) return "failed";
        const out = focusOn(ids, true, activeSel);
        if (!out) return "failed";
        if (workingSel) workingSel.ids = [...out.selected];
        return "ok";
      }
      case "open-inspector": {
        if (typeof args?.targetId === "string") {
          const exists = liveState ? !!liveState.entity(args.targetId) : !!entityOf(args.targetId);
          if (!exists) return "failed";
          applySel([args.targetId]);
        }
        setInspectorOpen(args?.open !== false);
        if (args?.open !== false && !narrow) { setInspectWins(true); setDockClose((n) => n + 1); }
        return "ok";
      }
      case "prompt":
      case "open-chat":
        openCanvasChat(canvasId, typeof args?.prompt === "string" ? args.prompt : typeof args?.text === "string" ? args.text : "");
        return "ok";
      case "widget":
      case "pin-widget": {
        if (typeof args?.artifactId !== "string" || !args.artifactId) return "failed";
        const id = pinWidget(
          typeof args?.title === "string" && args.title.trim() ? args.title : "Widget",
          args.artifactId,
          typeof args?.props === "object" && args.props && !Array.isArray(args.props) ? (args.props as Record<string, unknown>) : undefined,
          activeSel,
        );
        if (!id) return "failed";
        if (workingSel) workingSel.ids = [id];
        return "ok";
      }
      case "restore-toolbar":
      case "reset-chrome":
        await canvasChrome.resetChrome();
        return "ok";
      case "chrome:refresh":
      case "refresh-chrome":
        canvasChrome.refresh();
        return "ok";
      case "client-command":
      case "command": {
        const parsed = ClientCommandSchema.safeParse(args?.command);
        if (!parsed.success) return "failed";
        const res = await handleClientCommand(parsed.data, "macro", visited, workingSel);
        if (res?.ok === true) return "ok";
        if (res?.error) setError(res.error);
        return "failed";
      }
      default:
        return "unknown";
    }
  };

  const runChromeTool = async (
    tool: CanvasToolDef,
    visited: Set<string> = new Set(),
    workingSel?: { ids: string[] },
    args?: Record<string, unknown>,
  ): Promise<boolean> => {
    if (visited.has(tool.id)) return false;
    visited.add(tool.id);
    const nextSel = workingSel ?? { ids: [...sel] };
    try {
      if (tool.action.kind === "builtin") return (await runBuiltInAction(tool.action.ref, args, visited, nextSel)) === "ok";
      if (tool.action.kind === "prompt") {
        openCanvasChat(canvasId, tool.action.prompt);
        return true;
      }
      if (tool.action.kind === "widget") {
        const id = pinWidget(tool.name, tool.action.artifactId, undefined, nextSel.ids);
        if (!id) return false;
        nextSel.ids = [id];
        return true;
      }
      for (const macroStep of tool.action.steps) {
        const status = await runBuiltInAction(macroStep.command, macroStep.args, visited, nextSel);
        if (status === "ok") continue;
        if (status === "failed") return false;
        const nested = canvasChrome.tools.find((t) => t.id === macroStep.command);
        if (!nested) return false;
        if (visited.has(nested.id)) continue;
        if (!(await runChromeTool(nested, visited, nextSel, macroStep.args))) return false;
      }
      return true;
    } catch (err) {
      setError(`Tool ${tool.name}: ${errMsg(err)}`);
      return false;
    } finally {
      visited.delete(tool.id);
    }
  };

  const handleClientCommand = (
    cmd: ClientCommand,
    commandId: string,
    visited: Set<string> = new Set(),
    workingSel?: { ids: string[] },
  ): ClientCommandResponse | Promise<ClientCommandResponse> | null => {
    const activeSel = workingSel ? workingSel.ids : sel;
    if (cmd.type === "focus_nodes") {
      if (!cmd.ids.length) {
        if (cmd.select === true) { setSelected([]); if (workingSel) workingSel.ids = []; }
        return { ok: true, result: { focused: [], selected: cmd.select === true ? [] : [...activeSel] } };
      }
      const result = focusOn(cmd.ids, cmd.select !== false, activeSel);
      if (result && cmd.select !== false && workingSel) workingSel.ids = [...result.selected];
      return result ? { ok: true, result } : { ok: false, error: "No matching nodes or groups found on canvas" };
    }

    if (cmd.type === "set_viewport") {
      if (cmd.fit) {
        const liveState = readLiveDoc(doc);
        const liveNodes = liveState
          ? [...liveState.liveItems, ...liveState.liveMaker.frames, ...liveState.liveCards, ...liveState.livePanels]
          : allNodes();
        const liveGroups = liveState ? liveState.liveGroups : groups;
        const rect = contentRect([...liveNodes, ...liveGroups.map((g) => g.bounds)]);
        const pad = insets(!!activeFrame && (!narrow || inspectorOpen));
        if (liveGroups.length) pad.top = Math.max(pad.top, 100);
        const nextVp = rect ? fitViewport(rect, size, pad) : { x: centreX, y: centreY, zoom: 1 };
        setVp(nextVp);
        return { ok: true, result: { fit: true, viewport: nextVp } };
      }
      const nextVp: Viewport = {
        x: cmd.x ?? vpRef.current.x,
        y: cmd.y ?? vpRef.current.y,
        zoom: cmd.zoom !== undefined ? clampZoom(cmd.zoom) : vpRef.current.zoom,
      };
      setVp(nextVp);
      return { ok: true, result: { viewport: nextVp } };
    }

    if (cmd.type === "open_inspector") {
      const liveState = readLiveDoc(doc);
      if (cmd.targetId) {
        const exists = liveState ? !!liveState.entity(cmd.targetId) : !!entityOf(cmd.targetId);
        if (!exists) return { ok: false, error: `Target node ${cmd.targetId} not found` };
        setSelected([cmd.targetId]);
        if (workingSel) workingSel.ids = [cmd.targetId];
      }
      setInspectorOpen(cmd.open);
      if (cmd.open && !narrow) {
        setInspectWins(true);
        setDockClose((n) => n + 1);
      }
      if (cmd.open && narrow) {
        const targetFrame = cmd.targetId ? (liveState ? liveState.frameFor([cmd.targetId]) : frameOf([cmd.targetId])) : activeFrame;
        if (targetFrame) fitFrame(targetFrame.id, true);
      }
      return { ok: true, result: { open: cmd.open, targetId: cmd.targetId ?? null } };
    }

    if (cmd.type === "activate_action") {
      return (async (): Promise<ClientCommandResponse> => {
        if (cmd.actionId === "chrome:refresh") {
          canvasChrome.refresh();
          return { ok: true, result: { actionId: cmd.actionId, kind: "chrome" } };
        }
        const tool = canvasChrome.tools.find(
          (t) => t.id === cmd.actionId || (t.action.kind === "builtin" && normalizeBuiltInRef(t.action.ref) === normalizeBuiltInRef(cmd.actionId)),
        );
        if (tool && tool.action.kind !== "builtin") {
          if (visited.has(tool.id)) {
            return { ok: true, result: { actionId: cmd.actionId, toolId: tool.id, kind: tool.action.kind, skipped: "cycle" } };
          }
          const ran = await runChromeTool(tool, visited, workingSel, cmd.payload);
          if (!ran) return { ok: false, error: `Action cycle or failure in tool: ${tool.id}` };
          return { ok: true, result: { actionId: cmd.actionId, toolId: tool.id, kind: tool.action.kind } };
        }
        const status = await runBuiltInAction(tool?.action.kind === "builtin" ? tool.action.ref : cmd.actionId, cmd.payload, visited, workingSel);
        if (status === "unknown") return { ok: false, error: `Unknown canvas action: ${cmd.actionId}` };
        if (status === "failed") return { ok: false, error: `Canvas action failed: ${cmd.actionId}` };
        return { ok: true, result: { actionId: cmd.actionId, kind: "builtin" } };
      })();
    }

    if (cmd.type === "interact_preview") {
      return interactWithPreview(hostRef.current, cmd, {
        selectedIds: activeSel,
        commandId,
        resizeNode: (id, width, height) => {
          const d = docRef.current;
          if (!d || d.isDestroyed) return false;
          const raw = (d.getMap("artboards").get(id) ?? d.getMap("sections").get(id)) as Y.Map<unknown> | undefined;
          const target = raw?.toJSON() as { locked?: boolean; width?: number; height?: number } | undefined;
          if (!target || target.locked || typeof target.width !== "number" || typeof target.height !== "number") return false;
          const nextW = width ?? target.width;
          const nextH = height ?? target.height;
          run("Resize", () => setBounds(d, id, { width: nextW, height: nextH }, LOCAL));
          return true;
        },
      });
    }

    return null;
  };

  const clientCmdRef = useRef(handleClientCommand);
  clientCmdRef.current = handleClientCommand;
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<ClientCommandEventDetail | undefined>).detail;
      if (!detail || !detail.command || typeof detail.respond !== "function") return;
      const type = detail.command.type;
      if (type !== "focus_nodes" && type !== "set_viewport" && type !== "open_inspector" && type !== "activate_action" && type !== "interact_preview") return;
      let settled = false;
      const reply = (res: ClientCommandResponse) => {
        if (settled) return;
        settled = true;
        detail.respond(res);
      };
      try {
        const out = clientCmdRef.current(detail.command, detail.commandId);
        if (!out) return;
        if (out instanceof Promise) {
          void out.then(reply, (err) => reply({ ok: false, error: errMsg(err) }));
        } else {
          reply(out);
        }
      } catch (err) {
        reply({ ok: false, error: errMsg(err) });
      }
    };
    window.addEventListener(CLIENT_COMMAND_EVENT, onCommand);
    return () => window.removeEventListener(CLIENT_COMMAND_EVENT, onCommand);
  }, []);

  const frameGuides = guides.filter((g) => g.from === undefined), moving = drag.current;
  const dragSources = moving?.kind === "move" ? moving.groups?.filter((g) => g.memberIds.some((id) => moving.ids.includes(id))) : null;
  const canExplode = !!one && one.part == null && CANVAS_SPEC[one.itemKind].explodable;
  const canDetach = !!one && one.part != null && !one.detachedFrom && CANVAS_SPEC[one.itemKind].detachable.includes(partBase(one.part));
  const zoomPct = Math.round(vp.zoom * 100);

  const renderBuiltInMoreItem = (ref: string, opts?: { narrowFitLabel?: boolean }): MoreItem | null => {
    switch (ref) {
      case "tray":
        return { name: "tray", label: sidebar.open && sidebar.tab === "assets" ? "Hide library" : "Show library", checked: sidebar.open && sidebar.tab === "assets", icon: <Library className="size-4" />, onClick: sidebar.library };
      case "zoom-out":
        return { name: "zoom-out", label: "Zoom out", icon: <Minus className="size-4" />, onClick: () => zoomBy(1 / 1.25) };
      case "zoom":
        return { name: "zoom", label: `Fit to content · ${zoomPct}%`, icon: <Maximize2 className="size-4" />, onClick: fit };
      case "zoom-in":
        return { name: "zoom-in", label: "Zoom in", icon: <Plus className="size-4" />, onClick: () => zoomBy(1.25) };
      case "fit":
        return { name: "fit", label: opts?.narrowFitLabel && (horizontal || sheetOpen) ? `Fit to content · ${zoomPct}%` : "Fit to content", icon: <Maximize2 className="size-4" />, onClick: fit };
      case "snap":
        return { name: "snap", label: snapLabel, text: "Snap", keys: KEYS.snap, checked: snapOn, icon: snapIcon, onClick: toggleSnap };
      case "new-frame":
        return { name: "new-frame", label: "New frame", disabled: !doc, icon: <Plus className="size-4" />, onClick: () => createFrame("board", "board-free") };
      case "recipe":
        return { name: "recipe", label: "Recipes", icon: <Sparkles className="size-4" />, onClick: () => openCanvasChat(canvasId, "") };
      case "delete":
        return { name: "delete", label: "Delete selection", disabled: !canDelete, icon: <Trash2 className="size-4" />, onClick: () => { if (!doc) return; deleteSelection(); hostRef.current?.focus(); } };
      case "display":
        return { name: "display", label: one?.locked ? "Display (locked: unlock it first)" : one?.display === "sheet" ? "Show as card" : "Open as sheet", checked: one?.display === "sheet", disabled: !one || one.locked, icon: <Layers className="size-4" />, onClick: () => one && doc && !refuseHeld("Display") && run("Display", () => ops.setDisplay(doc, one.id, one.display === "sheet" ? "card" : "sheet", LOCAL)) };
      case "explode":
        return { name: "explode", label: "Explode into parts", disabled: !canExplode, icon: <Scissors className="size-4" />, onClick: () => one && !refuseHeld("Explode") && void explodeNode(one.id) };
      case "detach":
        return { name: "detach", label: "Detach part", disabled: !canDetach, icon: <Unlink className="size-4" />, onClick: () => one && void detachPart(one) };
      case "motion":
        return { name: "motion", label: motionWhy ? `Make motion (${motionWhy})` : motionReading ? "Make motion (reading the item…)" : "Make motion", disabled: !!motionWhy || motionReading, icon: <Film className="size-4" />, onClick: () => void makeMotion() };
      case "lock":
        return { name: "lock", label: allLocked ? "Unlock (Cmd+Shift+L)" : "Lock in place (Cmd+Shift+L)", keys: KEYS.lock, checked: allLocked, disabled: !lockable.length, icon: allLocked ? <Lock className="size-4" /> : <LockOpen className="size-4" />, onClick: () => toggleLock() };
      case "front":
      case "forward":
      case "backward":
      case "back": {
        const entry = ARRANGE_TOOLS.find(([w]) => w === ref);
        if (!entry) return null;
        const [where, label, Icon] = entry;
        return { name: `arrange-${where}`, label, keys: KEYS[where], disabled: !arrangeable || arrangeable.locked, icon: <Icon className="size-4" />, onClick: () => arrange(where) };
      }
      default:
        return null;
    }
  };

  const moreItem = (ref: string): MoreItem | null => (!sel.length && NEEDS_SELECTION.has(ref) ? null : renderBuiltInMoreItem(ref, { narrowFitLabel: narrow }));

  const renderBuiltInRailTool = (ref: string, key: string, showSepAfter: boolean): ReactNode => {
    switch (ref) {
      case "zoom-out":
        return !narrow ? <Tool key={key} name="zoom-out" label="Zoom out" onClick={() => zoomBy(1 / 1.25)}><Minus className="size-4" aria-hidden /></Tool> : null;
      case "zoom":
        return !(narrow && (sheetOpen || horizontal)) ? (
          <ZoomScrubButton
            key={key}
            zoom={vp.zoom}
            zoomPct={zoomPct}
            horizontal={horizontal}
            onZoom={(next) => setVp((v) => zoomAt(v, clampZoom(next), { x: centreX, y: centreY }))}
            onFit={fit}
          />
        ) : null;
      case "zoom-in":
        return !narrow ? <Tool key={key} name="zoom-in" label="Zoom in" onClick={() => zoomBy(1.25)}><Plus className="size-4" aria-hidden /></Tool> : null;
      case "fit":
        return !narrow ? <Tool key={key} name="fit" label="Fit to content" onClick={fit}><Maximize2 className="size-4" aria-hidden /></Tool> : null;
      case "snap":
        return !narrow ? (
          <Fragment key={key}>
            <Tool name="snap" label={snapLabel} pressed={snapOn} onClick={toggleSnap}>{snapIcon}</Tool>
            {showSepAfter && <span aria-hidden className={horizontal ? "mx-1 h-5 w-px shrink-0 bg-gray-700" : "my-1 h-px w-5 shrink-0 bg-gray-700"} />}
          </Fragment>
        ) : null;
      case "new-frame":
        return (
          <NewFrameMenu key={key} onCreate={createFrame} side={railW} choices={[
            { name: "note", label: "Add note card", text: "Note", Icon: StickyNote, disabled: !doc, onClick: () => createCard("note") },
            { name: "checklist", label: "Add checklist card", text: "Checklist", Icon: ListChecks, disabled: !doc, onClick: () => createCard("checklist") },
            ...(activeFrame ? INSERTS : []).map(([name, label, Icon]) => ({ name, label: `Add ${label}`, text: label[0]!.toUpperCase() + label.slice(1), Icon, disabled: activeFrame?.locked ?? true, onClick: () => insert(name) })),
          ]} />
        );
      case "recipe":
        return <RecipeMenu key={key} canvasId={canvasId} doc={doc} selectedIds={sel} nodes={byId} narrow={narrow} side={railW} />;
      case "delete":
        return (
          <Tool key={key} name="delete" label="Delete selection" disabled={!canDelete} hidden={narrow && !canDelete} onClick={() => {
            if (!doc) return;
            deleteSelection();
            const a = document.activeElement;
            if (!a || !hostRef.current?.contains(a) || a.closest("[data-testid^=canvas-node-]")) hostRef.current?.focus();
          }}><Trash2 className="size-4" aria-hidden /></Tool>
        );
      default: {
        const item = renderBuiltInMoreItem(ref);
        if (!item) return null;
        return <Tool key={key} name={item.name} label={item.label} disabled={item.disabled} pressed={item.checked} onClick={item.onClick}>{item.icon}</Tool>;
      }
    }
  };

  const explicitMoreRefs = new Set(
    canvasChrome.moreTools
      .filter((t) => t.action.kind === "builtin")
      .map((t) => normalizeBuiltInRef(t.action.kind === "builtin" ? t.action.ref : t.id)),
  );
  const narrowPromotedItems: MoreItem[] = narrow
    ? canvasChrome.railTools.flatMap((t) => {
        if (t.action.kind !== "builtin") return [];
        const ref = normalizeBuiltInRef(t.action.ref);
        if (!NARROW_MOVED_REFS.has(ref) || explicitMoreRefs.has(ref)) return [];
        const item = renderBuiltInMoreItem(ref, { narrowFitLabel: true });
        return item ? [item] : [];
      })
    : [];
  const moreItems: MoreItem[] = [];
  let insertedNarrow = false;
  for (const tool of canvasChrome.moreTools) {
    if (tool.action.kind === "builtin") {
      const ref = normalizeBuiltInRef(tool.action.ref);
      const item = moreItem(ref);
      if (item) moreItems.push(item);
      if (ref === "tray" && narrowPromotedItems.length && !insertedNarrow) {
        moreItems.push(...narrowPromotedItems);
        insertedNarrow = true;
      }
    } else {
      moreItems.push({
        name: tool.id,
        testId: `custom-tool-${tool.id}`,
        label: tool.name,
        keys: tool.shortcut ? { show: tool.shortcut, aria: tool.shortcut } : undefined,
        icon: <ChromeToolIcon icon={tool.icon} />,
        onClick: () => void runChromeTool(tool),
      });
    }
  }
  if (narrowPromotedItems.length && !insertedNarrow) {
    moreItems.unshift(...narrowPromotedItems);
  }
  const extraSidebarTools = useMemo(
    () => [...canvasChrome.sidebarTools, ...canvasChrome.trayTools],
    [canvasChrome.sidebarTools, canvasChrome.trayTools],
  );
  for (const tool of extraSidebarTools) {
    if (tool.action.kind === "builtin") {
      const ref = normalizeBuiltInRef(tool.action.ref);
      const item = moreItem(ref);
      if (item) moreItems.push(item);
    } else {
      moreItems.push({
        name: tool.id,
        testId: sidebar.open ? `more-custom-tool-${tool.id}` : `custom-tool-${tool.id}`,
        label: tool.name,
        keys: tool.shortcut ? { show: tool.shortcut, aria: tool.shortcut } : undefined,
        icon: <ChromeToolIcon icon={tool.icon} />,
        onClick: () => void runChromeTool(tool),
      });
    }
  }

  return (
    <div
      ref={hostRef} data-testid="canvas-host" data-canvas-id={canvasId} data-status={status} role="application" aria-label={`Canvas ${canvasId}`} aria-roledescription="infinite canvas" tabIndex={-1}
      data-sheet-open={sheetOpen || sidebarSheet || undefined} style={{ "--canvas-rail-height": `${railH}px` } as React.CSSProperties} data-hand={panning ? "grabbing" : spaceDown ? "grab" : undefined}
      className="relative h-dvh w-full touch-none overflow-clip bg-page outline-none data-sheet-open:[&_[data-testid=agent-layer]]:invisible data-[hand=grab]:cursor-grab data-[hand=grab]:[&_[data-testid=canvas-world]_*]:cursor-grab data-[hand=grabbing]:cursor-grabbing data-[hand=grabbing]:[&_*]:cursor-grabbing"
      onPointerDownCapture={onPointerDownCapture} onPointerUpCapture={onTouchEndCapture} onPointerCancelCapture={onTouchEndCapture}
      onPointerDown={onBackgroundDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd} onLostPointerCapture={onPointerEnd}
      onKeyDown={onKeyDown} onKeyUp={(e) => { if (e.key.startsWith("Arrow")) endCapture(); }} onBlur={endCapture}
      onDragOver={(e) => { if (e.dataTransfer.types.includes(STASH_ITEM_MIME) || hasFiles(e.dataTransfer)) e.preventDefault(); }} onDrop={onDrop}
      onDoubleClick={(e) => {
        const t = e.target as Element;
        if (selecting || e.button !== 0 || t.closest("button, input, textarea, select, a, [contenteditable=true]")) return;
        const id = t === e.currentTarget ? pressedNode.current : t.closest<HTMLElement>("[data-lod]")?.dataset.testid?.slice("canvas-node-".length) ?? t.closest<HTMLElement>('[data-node-type="layer"]:not([inert])')?.dataset.testid?.slice("maker-node-".length);
        const node = id ? byId.get(id) ?? maker.byId.get(id) : undefined;
        if (node?.type === "item" || node?.type === "layer") openReference(id!);
        else if (node?.type === "text" && !node.locked) editFrameText(id!);
      }}
    >
      <CanvasDots viewport={vp} />
      <CanvasRail
        position={railPos} offset={railOffset} onMoveRail={(edge: RailEdge, off: number | null) => moveRail(edge, off)} rightOffset={pinColumn}
        model={sidebar} narrow={narrow} bottom={railBottom} horizontal={horizontal} collapsed={collapsed} columnWidth={sideFit.reserve} navLayout={navLayout}
        onToggleRail={() => moveRail(collapsed ? "left" : "collapsed")} room={narrow && !horizontal ? railRoom : Infinity}
        settings={<RailMoreMenu settings side={railW || railWidth(narrow)} items={[
          { name: "rail-left", label: "Left", icon: <PanelLeft />, radio: true, checked: railPos === "left", onClick: () => moveRail("left", null) },
          { name: "rail-right", label: "Right", icon: <PanelRight />, radio: true, checked: railPos === "right", onClick: () => moveRail("right", null) },
          { name: "rail-top", label: "Top", icon: <PanelTop />, radio: true, checked: railPos === "top", onClick: () => moveRail("top", null) },
          { name: "rail-bottom", label: "Bottom", icon: <PanelBottom />, radio: true, checked: railPos === "bottom", onClick: () => moveRail("bottom", null) },
          { name: "settings-snap", label: snapLabel, text: "Snap", keys: KEYS.snap, icon: snapIcon, checked: snapOn, onClick: toggleSnap },
          { name: "restore-toolbar", label: "Restore default toolbar", icon: <RotateCcw className="size-4" />, onClick: () => void canvasChrome.resetChrome().catch((err) => setError(`Restore toolbar: ${errMsg(err)}`)) },
        ]} />}
      >
        {canvasChrome.railTools.map((tool, idx) =>
          tool.action.kind === "builtin"
            ? renderBuiltInRailTool(normalizeBuiltInRef(tool.action.ref), tool.id, idx < canvasChrome.railTools.length - 1)
            : <CustomRailTool key={tool.id} tool={tool} onActivate={() => void runChromeTool(tool)} />,
        )}
        <RailMoreMenu side={railW} items={moreItems} />
      </CanvasRail>
      {sidebar.open && (
        <CanvasSidebar model={sidebar} narrow={sidebarSheet} fit={sideFit} left={sidebarSheet ? 0 : railW} canvasId={canvasId} doc={doc} maker={maker} items={nodes} canvasCards={cards} selected={sel} onPick={pickLayer} onHover={setHoveredLayers} edit={layerEdit} onOpenDock={() => narrow && setInspectorOpen(false)} onAdd={addTray} onAddSelection={addSelection} onDragStart={startTrayDrag} onSeen={onSeen} extraTools={extraSidebarTools} onActivateTool={(tool) => void runChromeTool(tool)} />
      )}

      <div
        data-testid="canvas-world" onDragStartCapture={(e) => e.preventDefault()}
        onFocusCapture={({ target }) => {
          if (!target.matches('[data-make-type][aria-roledescription="frame"]:focus-visible')) return;
          const frame = maker.byId.get(target.dataset.testid!.slice("maker-frame-".length));
          if (frame?.type !== "frame") return;
          const pad = insets(!!activeFrame && (!narrow || inspectorOpen)), r = target.getBoundingClientRect();
          if (r.left < pad.left || r.top < pad.top || r.right > size.width - pad.right || r.bottom > size.height - pad.bottom) setVp(fitViewport(nodeRect(frame), size, pad));
        }}
        className="absolute top-0 left-0 origin-top-left [&_[data-make-type]:focus-visible]:outline-solid [&_[data-make-type]:focus-visible]:outline-ring [&_[data-make-type]:focus-visible]:outline-offset-[var(--frame-gap)] [&_[data-make-type]:focus-visible]:outline-[length:var(--frame-ring)]"
        style={{ transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`, "--frame-gap": `${6 / vp.zoom}px`, "--frame-ring": `${2 / vp.zoom}px` } as React.CSSProperties}
      >
        {groups.map((g) => (
          <GroupOutline key={g.id} group={dragSources?.find((s) => s.id === g.id) ?? g} zoom={vp.zoom} target={groupTarget === g.id} editing={renaming === g.id && !g.locked}
            onTitleDown={onGroupTitleDown}
            edit={(id) => (id ? startTitle(g) : setRenaming(null))} rename={(name) => doc && !refuseHeld("Rename") && run("Rename", () => renameGroup(doc, g.id, name, LOCAL))}
            dissolve={() => doc && !refuseHeld("Ungroup") && run("Ungroup", () => { ungroup(doc, g.id, LOCAL); hostRef.current?.focus({ preventScroll: true }); })} />
        ))}
        {maker.frames.length > 0 && (
          <FrameLayer canvasId={canvasId} frames={maker.frames} childrenOf={maker.children} selected={selSet} zoom={vp.zoom} view={liveRect} editingId={editingId} dropTargetId={ghost?.frameId ?? moveTarget} draggedOut={dragOutSet} guides={frameGuides}
            handles={!group && !selecting} onNodeDown={onNodeDown} onResizeDown={onResizeDown} openReference={selecting ? undefined : openReference} onEditText={editFrameText} onCommitText={commitText} onCancelEdit={() => { setEditingId(null); hostRef.current?.focus(); }} />
        )}
        {point.target && <FramePoint key={point.target.id} frame={point.target} mark={point.control?.mark} viewport={vp} host={hostRef} generation={ownerGen} cancelDrag={point.cancelDrag} place={point.place} />}
        <CanvasAnnotationMarkers
          notes={annotations.control.notes}
          draft={annotations.popover?.mode === "new" ? annotations.popover.target : null}
          liveDrag={annotations.liveDrag}
          hoveredId={annotations.control.hoveredId}
          editingId={annotations.popover?.mode === "edit" ? annotations.popover.noteId : null}
          viewport={vp}
        />
        {dragOut.length > 0 && <DragOutPreview ids={dragOut} byId={maker.byId} />}
        {doc && maker.frames.length > 0 && MAKER_OVERLAYS.map(({ id, Overlay }) => Overlay ? <Overlay key={id} canvasId={canvasId} doc={doc} frames={maker.frames} childrenOf={maker.children} selected={selSet} zoom={vp.zoom} view={liveRect} select={setSelected} undo={undo} onNodeDown={onNodeDown} /> : null)}
        {visible.map((n) => (
          <CanvasNode key={n.id} node={n} zoom={vp.zoom} selected={sel.includes(n.id)} handles={!group && !selecting} knownSummary={known.current.get(n.itemId)} openReference={selecting ? undefined : openReference} onPointerDown={onNodeDown} onResizeDown={onResizeDown}
            onViewChange={(id, view) => {
              if (!doc || refuseHeld("View")) return false;
              if (Object.keys(view).some((k) => !RUN_VIEW_KEYS.has(k))) return run("View", () => ops.setView(doc, id, view, LOCAL));
              try { captured(`view:${id}`, () => ops.setView(doc, id, view, LOCAL)); setError(null); } catch (e) { setError(`View: ${errMsg(e)}`); return false; }
            }} />
        ))}
        {doc && visibleCards.map((c) => <CanvasCardNode key={c.id} doc={doc} card={c} zoom={vp.zoom} selected={selSet.has(c.id)} handles={!group && !selecting} edit={cardEdit} onPointerDown={onNodeDown} onResizeDown={onResizeDown} />)}
        {doc && (
          <ResultCardActionsContext.Provider value={panelCardActions}>
            {visiblePanels.map((p) => <LivePanelNode key={p.id} doc={doc} canvasId={canvasId} focusNodes={focusNodesStable} panel={p} frames={maker.byId} zoom={vp.zoom} selected={selSet.has(p.id)} handles={!group && !selecting} onPointerDown={onNodeDown} onResizeDown={onResizeDown} />)}
          </ResultCardActionsContext.Provider>
        )}
        {guides.map((g, i) => g.from === undefined || g.to === undefined ? null : (
          <div key={i} data-testid="canvas-guide" data-axis={g.axis} data-at={g.at} aria-hidden className="pointer-events-none absolute z-20 bg-like"
            style={g.axis === "x" ? { left: g.at - 0.5 / vp.zoom, top: g.from, width: 1 / vp.zoom, height: g.to - g.from } : { top: g.at - 0.5 / vp.zoom, left: g.from, height: 1 / vp.zoom, width: g.to - g.from }} />
        ))}
        {group && !selecting && (
          <div data-testid="canvas-group-bounds" className="pointer-events-none absolute text-brand" style={{ left: group.bounds.x, top: group.bounds.y, width: group.bounds.w, height: group.bounds.h, boxShadow: `0 0 0 ${1 / vp.zoom}px currentColor` }}>
            <div className="pointer-events-auto">
              <Handles zoom={vp.zoom} label={`Resize ${group.members.length} selected`} testId={(h) => (h === "se" ? "canvas-group-resize" : `canvas-group-resize-${h}`)} onDown={onGroupResizeDown} />
            </div>
          </div>
        )}
        {(hoveredLayers.length ? hoveredLayers : highlighted).map((id) => {
          const n = entityOf(id);
          if (!n) return null;
          const b = boxOf(n), o = 6 / vp.zoom;
          return (
            <motion.div key={id} data-testid={`canvas-highlight-${id}`} aria-hidden className="pointer-events-none absolute z-10 text-white" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={reduceMotion ? REDUCED : { duration: 0.12, ease: EO }}
              style={{ left: b.x - o, top: b.y - o, width: b.w + 2 * o, height: b.h + 2 * o, borderRadius: 6 / vp.zoom, boxShadow: `0 0 0 ${2 / vp.zoom}px currentColor` }} />
          );
        })}
      </div>

      {marquee && <div data-testid="canvas-marquee" aria-hidden className="pointer-events-none absolute z-20 border border-brand bg-brand/10" style={{ left: marquee.left, top: marquee.top, width: marquee.right - marquee.left, height: marquee.bottom - marquee.top }} />}
      <CanvasAnnotationOverlay
        armed={annotations.control.armed}
        spaceDown={spaceDown}
        notes={annotations.control.notes}
        hoveredId={annotations.control.hoveredId}
        popover={annotations.popover}
        limitNotice={annotations.limitNotice}
        viewport={vp}
        size={size}
        host={hostRef}
        onLiveDrag={annotations.setLiveDrag}
        onCommitArea={annotations.openDraftAt}
        onChangeText={annotations.setPopoverText}
        onSave={annotations.savePopover}
        onClosePopover={annotations.closePopover}
        onEditNote={annotations.control.edit}
        onHoverNote={annotations.control.setHovered}
        onDeleteNote={annotations.control.remove}
        onSubmitAll={annotations.control.requestSubmit}
        onDone={annotations.control.disarm}
      />
      {fonts.css && <style data-testid="maker-font-faces">{fonts.css}</style>}

      {doc && !sidebarSheet && !sheetOpen && !renaming && !editor && !marquee && (selecting || reference || sel.length > 1) && (
        <SelectionTools left={leftW} right={rightReserve} count={sel.length} selecting={selecting} toggle={() => setSelecting(!selecting)}
          group={!selecting && selectedMaker?.type === "layer" ? undefined : () => makeGroup()} note={reference && !selecting ? () => openReference(reference.id) : undefined}
          replace={one && !selecting && !replaceItemProblem(doc, one.id) ? () => openReference(one.id, true) : undefined} attachedPart={attachedPart}
          remove={groupedSelection && !setGroupProblem(doc, sel, null) ? () => !refuseHeld("Remove") && run("Remove", () => setGroup(doc, sel, null, LOCAL)) : undefined} />
      )}
      {doc && editor && editingNode && (
        <ReferenceEditor key={editingNode.id} node={editingNode} vp={vp} size={size} readOnly={!!referenceTargetProblem(doc, editingNode.id)} replacing={editor.replacing} close={closeReference}
          save={(patch) => !refuseHeld("Reference") && run("Reference", () => { setReference(doc, editingNode.id, patch, LOCAL); closeReference(); })}
          replace={async (itemId, signal) => {
            const item = await fetchItem(itemId, signal);
            if (!live() || signal.aborted) return;
            if (!item) throw new Error("This item is no longer in the library.");
            if (artboards(doc).get(editingNode.id)?.get("itemId") !== editingNode.itemId) throw new Error("This card changed. Reopen it to replace it.");
            if (dropBlocked()) throw new Error("Finish the current action first.");
            withUndo(() => { replaceItemNode(doc, editingNode.id, { itemId, itemKind: item.kind, cache: cacheFromItem(item) }, LOCAL); closeReference(); });
          }} />
      )}
      {doc && canvasEmpty(nodes.length, maker.frames.length, floats.length + groups.length) && (
        <div data-testid="canvas-empty" className="pointer-events-none absolute inset-0 grid place-items-center px-4" style={{ left: sidebarSheet ? railW : leftW, right: narrow ? 0 : chatW, bottom: railH }}>
          <EmptyState action={!sidebar.open && <Button size="sm" variant="secondary" className="pointer-events-auto" onPointerDown={(e) => e.stopPropagation()} onClick={() => sidebar.show("assets")}>Open library</Button>}>
            <p className="text-balance">Drag references here, or start with a frame.</p>
          </EmptyState>
        </div>
      )}

      <CanvasAgentLayer point={point.control} annotations={annotations.control} canvasId={canvasId} doc={doc} selectedNodeIds={sel} nodes={nodes} viewport={vp} focusNodes={focusNodes} highlightNodeIds={highlightNodeIds} onPinnedChange={onDockPinned} onOpenChange={onDockOpen} closeRequest={dockClose} trayWidth={sidebarSheet ? size.width : leftW} dockLeft={narrow || sidebarSheet ? 0 : leftW} railHeight={railH} phoneLeft={phoneLeft} />
      {review.dialog}
      {doc && panelFrame && (
        <Inspector review={review.controls} doc={doc} frame={panelFrame} kids={panelKids} node={oneMaker && oneMaker.type !== "frame" ? oneMaker : null} selectedIds={panelSel} fonts={fonts} narrow={narrow} phoneLeft={size.width - DOCK_GAP - INSPECT_CHIP_WIDTH} railHeight={railH}
          insertions={activeFrame && !activeFrame.locked && activeFrame.id === panelFrame.id ? (
            <div role="group" aria-label="Add to frame" className="flex flex-wrap items-center justify-between border-b border-border px-3 py-1">
              {INSERTS.map(([kind, label, Icon]) => (
                <IconButton key={kind} size="md" label={`Add ${label}`} icon={Icon} onClick={() => insert(kind)} />
              ))}
            </div>
          ) : null}
          open={inspectorOpen} yielded={inspectorYielded} dock={inspectorDock}
          onOpenChange={(o) => { setInspectorOpen(o); if (o && narrow) fitFrame(panelFrame.id, true); if (o && !narrow) { setInspectWins(true); setDockClose((n) => n + 1); } }}
          act={run} guarded={step} onSelect={setSelected} onArrange={(w) => arrange(w)} onLock={() => toggleLock()} />
      )}
      {doc && <MakerPanelHost canvasId={canvasId} doc={doc} selectedNodeIds={panelSel} focusNodes={focusNodesStable} />}
      {ghost && (
        <div data-testid="canvas-drag-ghost" aria-hidden className="pointer-events-none fixed z-50 w-32 -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-grid opacity-80 shadow-2xl" style={{ left: ghost.x, top: ghost.y }}>
          {(() => { const Card = KIND_RENDERERS[ghost.s.kind].Card; return <Card summary={ghost.s} size="small" inView={false} />; })()}
        </div>
      )}

      <motion.div className={`pointer-events-none absolute ${stackStatus ? "top-16" : "top-3"} flex flex-col items-end gap-2 ${sidebarSheet && sidebar.open ? "z-[46]" : "z-30"}`} initial={false} animate={{ right: statusRight }} transition={slide} style={{ right: statusRight }}>
        <Tooltip label={syncLabel}>
          <span data-testid="canvas-status" role="status" aria-label={`Sync ${status}`} onPointerDown={(e) => e.stopPropagation()} style={{ maxWidth: statusWidth }}
            className={cn(FLOAT, "rounded-control text-xs text-muted-foreground", status === "synced" ? "pointer-events-auto grid size-10 place-items-center max-sm:size-12 pointer-coarse:size-12" : "truncate px-4 py-2.5 max-sm:py-3.5 pointer-coarse:py-3.5", sidebarSheet && sidebar.open && "hidden")}>
            {status === "synced" ? <><Check aria-hidden className="size-4" /><span className="sr-only">{syncLabel}</span></> : syncLabel}
          </span>
        </Tooltip>
        {refusal?.stopped && <span data-testid="canvas-sync-stopped" role="alert" className={ALERT_CLS}>{REFUSED_STOPPED_MESSAGE}</span>}
        {uploading.length > 0 && (
          <span data-testid="canvas-file-uploading" role="status" className={cn(FLOAT, "rounded-control px-4 py-2 text-xs text-muted-foreground")}>
            {([[false, "Uploading"], [true, "Waiting to place"]] as const).map(([w, lbl]) => [lbl, uploading.filter((u) => u.waiting === w).reduce((n, u) => n + u.files, 0)] as const).filter(([, n]) => n > 0).map(([lbl, n]) => `${lbl} ${n} file(s)…`).join(" ")}
          </span>
        )}
        {error && <span data-testid="canvas-error" role="alert" className={ALERT_CLS}>{error}</span>}
        {offlineSaveFailed && <span data-testid="canvas-offline-warning" role="alert" className={ALERT_CLS}>{OFFLINE_SAVE_FAILED_MESSAGE}</span>}
      </motion.div>
    </div>
  );
}

const Tool = ({ name, label, onClick, disabled, pressed, hidden, children }: { name: string; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; hidden?: boolean; children: ReactNode }) =>
  hidden ? null : <RailButton data-testid={`canvas-tool-${name}`} label={label} pressed={pressed} disabled={disabled} onClick={onClick}>{children}</RailButton>;

const INSERTS: [InsertKind, string, typeof Type][] = [["text", "text", Type], ["rect", "rectangle", Square], ["ellipse", "ellipse", Circle], ["line", "line", Slash], ["swatch", "swatch", Pipette]];
const ARRANGE_TOOLS: [ArrangeWhere, string, typeof Type][] = [["front", "Bring to front (Cmd+])", ArrowUpToLine], ["forward", "Bring forward (])", ArrowUp], ["backward", "Send backward ([)", ArrowDown], ["back", "Send to back (Cmd+[)", ArrowDownToLine]];
const NEEDS_SELECTION = new Set(["display", "explode", "detach", "motion", "lock", "front", "forward", "backward", "back"]);
const KEYS = {
  snap: { show: "S", aria: "S" }, lock: { show: "⇧⌘L", aria: "Meta+Shift+L Control+Shift+L" },
  front: { show: "⌘]", aria: "Meta+BracketRight Control+BracketRight" }, forward: { show: "]", aria: "BracketRight" },
  backward: { show: "[", aria: "BracketLeft" }, back: { show: "⌘[", aria: "Meta+BracketLeft Control+BracketLeft" },
} as const;
