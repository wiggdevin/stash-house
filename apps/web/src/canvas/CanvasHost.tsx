"use client";
/**
 * The canvas at /canvas/[canvasId] (owner: C). A React rewrite of Morphic's Svelte canvas: one Y.Doc per canvas,
 * synced through @hocuspocus/provider; pan and zoom; only nodes in view are mounted (cull.ts); every write goes
 * through @stash/doc ops with origin `local-user` (UI) or `agent:window` (window.stash.canvas).
 */
import {
  addCard,
  CARD_SIZE,
  createUndoManager,
  DETACH_META,
  duplicate,
  findFreeCentre,
  getFrame,
  setText,
  toWorld,
  LOCAL,
  agentOrigin,
  ops,
  partBase,
  placedSize,
  reorder,
  reorderInFrame,
  setBounds,
  groupMemberIds,
  setLocked,
  lockedPartOf,
  get as getEntity,
  setItemParts,
  markMembershipStep,
  membershipUndoProblem,
  undoStepItemIds,
  trackMembership,
  setReference,
  listGroups,
  deletedGroup,
  liveGroupOf,
  referenceTargetProblem,
  replaceItemProblem,
  setGroupProblem,
  type GroupInfo,
  groupNodes,
  renameGroup,
  setGroup,
  replaceItemNode,
  ungroup,
  type ItemNode,
  type OpOrigin,
  type ReferencePatch,
} from "@stash/doc";
import { appPath, CANVAS_CARD_NODE_TYPE, CANVAS_SPEC, cardLabel, type CardKind, FRAME_EDGE_MAX, ItemSummarySchema, PartSnapshotSchema, TRAY_WIDTH, WORLD_LIMIT, type CanvasItemNode, type ItemSummary, type LayerNode, type StashItem } from "@stash/schema";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { motion, useReducedMotion } from "motion/react";
import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Circle, Film, Layers, Library, Lock, LockOpen, Magnet, Maximize2, Minus, PanelBottom, PanelLeft, Pipette, Plus, Scissors, Slash, Square, StickyNote, ListChecks, Trash2, Type, Unlink } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type * as Y from "yjs";
import { FramePoint, useFramePoint } from "./FramePoint";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { RecipeMenu } from "@/agent-ui/RecipeMenu";
import { useFrameReview } from "@/agent-ui/review/FrameReview";
import { visibleBand } from "@/agent-ui/dock/visibleBand";
import { PIN_WIDTH } from "@/agent-ui/dock/DockShell";
import { ResultCardActionsContext, type ResultCardActions } from "@/agent-ui/thread/actions";
import { EO, REDUCED } from "@/agent-ui/dock/motion";
import { AGENT_DOCK_KEY, openAgentDock } from "@/library/hotkeys";
import { showToast } from "@/library/Toast";
import { installStashApi } from "@/contracts";
import { itemDragOver } from "@/maker-canvas/ItemDrop";
import { MakerPanelHost } from "@/maker/MakerPanelHost";
import { MAKER_OVERLAYS, MAKER_PANELS } from "@/maker/registry";
import { isInteracting } from "@/maker/site/interact";
import { frameLocalBox } from "@/maker/node-css";
import { cardToMotion, motionBlock } from "@/maker-canvas/card-to-motion";
import { dropIntoFrame } from "@/maker-canvas/drop";
import { layersOutside, membershipItemIds, membershipNodes, moveTargetFor, settleFrameMove } from "@/maker-canvas/frame-move";
import { DragOutPreview, FrameLayer } from "@/maker-canvas/FrameLayer";
import { insertIntoFrame, newFrame, type InsertKind } from "@/maker-canvas/insert";
import { Inspector, NARROW_PX } from "@/maker-canvas/Inspector";
import { layerLabel } from "@/maker-canvas/layer-label";
import { NewFrameMenu } from "@/maker-canvas/NewFrameMenu";
import { nearTargets, sameGuides, snapActive, snapBox, snapMove, snapResize, snapThreshold, unionBox, worldBox, type Guide, type SnapBox } from "@/maker-canvas/snap";
import { useLibraryFonts } from "@/maker-canvas/useLibraryFonts";
import { openCanvasChat } from "@/agent-ui/dock/canvas-draft";
import { scriptApi } from "./script-api";
import { readMakerNodes, useMakerNodes } from "@/maker-canvas/useMakerNodes";
import { KIND_RENDERERS } from "@/kinds/registry";
import { LivePanelNode } from "@/genui/canvas/LivePanelNode";
import { useLivePanels } from "@/genui/canvas/useLivePanels";
import { CanvasCardNode } from "./cards/CanvasCardNode";
import { useCanvasCards } from "./cards/useCanvasCards";
import { pinFrameFor, registerPinHost } from "@/genui/canvas/pin";
import { installLivePanelQa } from "@/genui/canvas/qa";
import { clearFileIn, fileIn, onScreen } from "@/agent-ui/dock/fileIn";
import { CanvasNode, fetchItem, itemQueryKey } from "./CanvasNode";
import { STASH_ITEM_MIME } from "./CanvasTray";
import { TRAY_DRAG_MAX } from "@/tray/selection";
import { placeInGroups, resolveGroup, type AddSelection, type GroupResult } from "@/tray/placement";
import { ReferenceEditor } from "./ReferenceEditor";
import { GroupOutline, SelectionTools, dropOnGroup, groupAt, titleInView } from "./ReferenceGroups";
import { CanvasDots } from "./CanvasDots";
import { CanvasSidebar } from "./sidebar/CanvasSidebar";
import { readRailPosition, writeRailPosition, type RailPosition } from "./sidebar/state";
import { CanvasRail, RAIL_BUTTON } from "./sidebar/CanvasRail";
import { RailMoreMenu } from "./sidebar/RailMoreMenu";
import { useCanvasSidebar } from "./sidebar/useCanvasSidebar";
import {
  currentRequestScope,
  droppedFiles,
  dropNotice,
  hasFiles,
  ingestFiles,
  installFileDropGuard,
  placeDropped,
  recheckCreated,
  splitDroppedFiles,
  type CreatedBatch,
  type DropFailure,
  type DropTarget,
} from "./file-drop";
import type { RequestScope } from "@/app/(library)/(browse)/new/_lib/client";
import { rememberCanvas } from "./recent";
import { contentRect, cullNodes, nodeRect, revealViewport } from "./cull";
import type { CanvasHostProps } from "./index";
import { cacheFromSummary, summaryFromItem } from "./summary";
import { beginItemDrop, dropOnTarget, ITEM_DROP_ATTR } from "@/maker/site/item-drop";
import { frameDropTarget } from "@/maker/site/page-view";
import { OFFLINE_SAVE_FAILED_MESSAGE, REFUSED_MESSAGE, REFUSED_PENDING_MESSAGE, REFUSED_STOPPED_MESSAGE, useCanvasDoc, useItemNodes } from "./useCanvasDoc";
import { BOTTOM_RAIL_HEIGHT, DOCK_GAP, dockInsets, INSPECT_CHIP_WIDTH, dockLayout, inspectorYields, railWidth, sidebarFit, toolbarCentre } from "./layout";
import { useChrome } from "./useChrome";
import { beginGesture, beginMoveGesture, marqueeHits, pinchViewport, rectFrom, unionIds } from "./gesture";
import { Handles } from "./Handles";
import { canvasEmpty, statusLabel } from "./status-label";
import { useLiveCanvas } from "./useLiveCanvas";
import { partCaption, partCaptionText, partRatios, partSnapshot } from "./part";
import { boundsFromBox, boundsOf, boxOf, groupLocksRatio, isMediaNode, resizeBox, resizeGroup, type Box, type Handle } from "./resize";
import { centredViewport, clampZoom, fitInsets, fitViewport, screenToWorld, visibleWorldRect, zoomAt, type Rect, type Size, type Viewport } from "./viewport";

const AGENT = agentOrigin("window");
/** Tray v2 multi-drag (contract "Tray v2"): at most this many items per drag, placed this far apart. */
/** True when a node (artboard or section) is locked. */
function isLockedNode(doc: Y.Doc, id: string): boolean {
  const n = (doc.getMap("artboards").get(id) ?? doc.getMap("sections").get(id)) as { get?: (k: string) => unknown } | undefined;
  return n?.get?.("locked") === true;
}

export { TRAY_DRAG_MAX };
/** Snapping on or off, per browser (N5): not in the shared doc. Alt held inverts it for one drag. */
export const SNAP_STORAGE_KEY = "stash:canvas-snap";
/** The snapping toggle key: free on the canvas (A opens the dock), never while typing in a field. */
export const SNAP_KEY = "s";
/** Stack order and lock keys (N2a): `]` / `[` with Cmd or Ctrl for front / back; L with Cmd or Ctrl and Shift. */
export const ARRANGE_KEYS = { forward: "]", backward: "[", lock: "l" } as const;
type ArrangeWhere = "front" | "back" | "forward" | "backward";
const TRAY_DROP_STEP = 440;
/** A live panel's resize handles overhang its box by 9px. */
const PIN_HANDLE = 9;
/** Clear the resting chat (16px offset + 52px capsule + 8px). Keep room for the chevron,
 * sidebar toggle and one scrolling tool when a draft grows. */
const PHONE_RAIL_BOTTOM = 76;
const PHONE_RAIL_MIN = 3 * 44 + 4;

export interface CanvasHostTestProps {
  /** Use this doc and do not connect to the sync server (tests, storybook-style previews). */
  doc?: Y.Doc;
  /** Initial viewport; default centres world (0,0). */
  initialViewport?: Viewport;
  /** Fixed screen size; default measures the host. */
  viewportSize?: Size;
  /** Open the library tray on mount. */
  trayOpen?: boolean;
}

const FALLBACK_SIZE = { width: 1280, height: 800 };

function useHostSize(ref: React.RefObject<HTMLElement | null>, fixed?: Size): Size {
  const [size, setSize] = useState<Size>(fixed ?? FALLBACK_SIZE);
  useLayoutEffect(() => {
    if (fixed) return setSize(fixed);
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setSize({ width: r.width, height: r.height });
      else if (typeof window !== "undefined") setSize({ width: window.innerWidth, height: window.innerHeight });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, fixed?.width, fixed?.height]); // eslint-disable-line react-hooks/exhaustive-deps
  return size;
}

/**
 * Every drag that writes ends its undo step with `end` (one gesture, one undo; audit #10). Each drag belongs to the
 * pointer that started it (`pointerId`; a pinch to its two fingers): other pointers neither steer nor end it (review 1z W13).
 */
type Drag =
  | { kind: "pan"; pointerId: number; x: number; y: number; vp: Viewport }
  | { kind: "marquee"; pointerId: number; x: number; y: number; base: string[] }
  // `takeBack` puts a refused or cancelled move back whole and leaves no step (beginMoveGesture). `frames`: whether
  // the move may change frame membership at all (no frame, panel or empty move; review W5), decided once at the press.
  // `settling`: released, waiting for its library items before it changes frame membership (review BLOCK 3).
  // `raw0` + (pointer - `x0`, `y0`) / `z0`: the pointer's world offset from the press, rebased when the zoom changes
  // (review BLOCK 2). `applied`: the offset written so far, so each move writes only the difference to its snapped
  // place and a peer's move meanwhile still adds (N5). `alt`, `on`: the last Alt state and whether that move snapped.
  // `peer`: a peer edited the canvas during this gesture; it snaps no more (verify BLOCK 1; watchPeers).
  | { kind: "move"; pointerId: number; x: number; y: number; ids: string[]; clicked: string | null; moved: boolean; end: () => void; takeBack: () => void; snap?: { id: string; start: SnapBox }; frames: boolean; groups?: GroupInfo[]; settling?: boolean; x0: number; y0: number; z0: number; raw0: Pt; alt: boolean; on: boolean; applied: Pt; peer?: boolean; hold?: string[]; noDrop?: boolean }
  // A press on a locked node: it selects, and the drag moves nothing; the first move says why (review B5). A plain
  // click on it inside a multi-selection still narrows the selection to it (`clicked`, as for a move; WARN 1).
  | { kind: "locked"; pointerId: number; x: number; y: number; name: string; told: boolean; clicked: string | null; moved: boolean }
  // `takeBack` (resize and group): Escape puts the start values back (N5).
  // `last`: the last pointer move, so a snap change with the pointer still re-snaps the resize (review BLOCK 5).
  | { kind: "resize"; pointerId: number; x: number; y: number; id: string; handle: Handle; box: Box; end: () => void; takeBack: () => void; last?: { x: number; y: number; shift: boolean; alt: boolean; on: boolean }; peer?: boolean; stale?: boolean }
  | { kind: "group"; pointerId: number; x: number; y: number; handle: Handle; bounds: Box; boxes: { id: string; box: Box }[]; allMedia: boolean; end: () => void; takeBack: () => void; peer?: boolean; stale?: boolean }
  | { kind: "pinch"; a: number; b: number; a0: Pt; b0: Pt; vp: Viewport };
type Pt = { x: number; y: number };
/** What a call on a canvas whose doc went (a refusal reloaded it, or another canvas opened) reports. */
const STALE_CANVAS = "this canvas was reloaded; the change was not made (read window.stash.canvas again)";
const owns = (d: Drag, pointerId: number) => (d.kind === "pinch" ? d.a === pointerId || d.b === pointerId : d.pointerId === pointerId);

/**
 * A card field or a frame text editor in this host saves its draft now, before a press starts a move, resize or pinch:
 * while that gesture runs, `step` drops writes, and the browser's own blur comes after the press (review WARN 3). A
 * text commit inside the gesture would join its undo step, and Escape would take the text back with it.
 */
function saveCardField(host: HTMLElement | null): void {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || !host?.contains(el)) return;
  if ((el.matches("input, textarea") && el.closest("[data-card-id], [data-group-title]")) || el.matches('[data-testid^="maker-text-editor-"]')) el.blur();
}

/** The path prefix this page's media URLs carry (a Google-mode workspace), as the sync server checks card covers. */
const MEDIA_PREFIX = () => appPath("/media/x").slice(0, -"/media/x".length);
/** Elements a Space or middle-button pan starts over: the empty canvas and the nodes on it, not the chrome. */
const PANNABLE = '[data-testid="canvas-world"]';

/** Whether a pinned panel's scroll body can still move by `dy` (down when > 0). */
/** Fields with their own text undo: Cmd+Z there edits the text, not the canvas. */
const TEXT_ENTRY =
  "textarea, [contenteditable]:not([contenteditable=false]), input:not([type]), input[type=text], input[type=search], input[type=email], input[type=url], input[type=tel], input[type=password], input[type=number]";

export function panelCanScroll(el: HTMLElement | null, dy: number): boolean {
  if (!el || el.scrollHeight <= el.clientHeight) return false;
  return dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0;
}

export function CanvasHost({ canvasId, authority, doc: injected, initialViewport, viewportSize, trayOpen = false }: CanvasHostProps & CanvasHostTestProps) {
  const { doc, status, refusal, offlineSaveFailed } = useCanvasDoc(canvasId, injected, authority);
  const nodes = useItemNodes(doc);
  // useItemNodes publishes a fresh snapshot on every doc update, including section-only renames.
  const groups = useMemo(() => doc && doc.getMap("sections").size ? listGroups(doc) : [], [doc, nodes]);
  const [selecting, setSelecting] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ id: string; replacing: boolean } | null>(null);
  const [groupTarget, setGroupTarget] = useState<string | null>(null);
  const pressedNode = useRef<string | null>(null);
  /** Frames and their layers (Maker-A). Kept apart from `nodes`: the agent layer and the items chip count items only. */
  const maker = useMakerNodes(doc);
  /** Generated panels pinned from the chat (slice 2A): they select, move and resize like nodes, and are not maker nodes. */
  const panels = useLivePanels(doc);
  /** Note and checklist cards (W3 cards slice 1): they select, move, resize, lock and stack like pinned panels. */
  const cards = useCanvasCards(doc);
  const cardById = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  /** Pinned panels and note or checklist cards: top-level nodes that are neither items nor maker nodes. */
  const floats = useMemo(() => [...cards, ...panels], [cards, panels]);
  const floatById = useMemo(() => new Map<string, (typeof floats)[number]>(floats.map((p) => [p.id, p])), [floats]);
  const hostRef = useRef<HTMLDivElement>(null);
  const size = useHostSize(hostRef, viewportSize);
  const [vp, setVp] = useState<Viewport>(() => initialViewport ?? centredViewport(viewportSize ?? FALLBACK_SIZE));
  const vpRef = useRef(vp);
  vpRef.current = vp;
  /** The doc this host shows now; async work checks it after an await (the canvas can change meanwhile). */
  const docRef = useRef(doc);
  docRef.current = doc;
  /** Ends a tray drag in progress; called on unmount so window listeners do not outlive the host. */
  const trayStop = useRef<(() => void) | null>(null);
  useEffect(() => () => trayStop.current?.(), []);
  const [selected, setSelected] = useState<string[]>([]);
  /**
   * N11: while a card is dragged from a selected site frame, the Inspector and the make panel keep showing that frame
   * (its plan stays open for a release over a section row). Only those two read it; every key and tool uses `sel`.
   */
  const [hold, setHold] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The server refused this tab's changes: say so in the error line, first while the canvas reloads, then once the
  // saved version shows. A stopped tab shows its own persistent notice instead (below), which a press does not clear.
  useEffect(() => {
    if (refusal) setError(refusal.stopped ? null : refusal.message ?? (refusal.recovered ? REFUSED_MESSAGE : REFUSED_PENDING_MESSAGE));
  }, [refusal]);
  /** A tray tile being dragged: drawn under the pointer until it is dropped. */
  const [ghost, setGhost] = useState<{ s: ItemSummary; x: number; y: number; frameId: string | null } | null>(null);
  /** The text layer being edited in place, and the snapping guides of the layer being dragged. */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [guides, setGuides] = useState<Guide[]>([]);
  /** New guides only when they draw other lines: a held snap does not re-render the host (review WARN 1). */
  const showGuides = useCallback((next: Guide[]) => setGuides((g) => (sameGuides(g, next) ? g : next)), []);
  /** Snapping on (N5): remembered per browser; read after mount (the page is server-rendered). */
  const [snapOn, setSnapOn] = useState(true);
  useEffect(() => {
    try {
      if (window.localStorage.getItem(SNAP_STORAGE_KEY) === "off") setSnapOn(false);
    } catch {
      // Storage blocked: snapping stays on for this page.
    }
  }, []);
  const toggleSnap = useCallback(() => {
    setSnapOn((on) => {
      try {
        window.localStorage.setItem(SNAP_STORAGE_KEY, on ? "off" : "on");
      } catch {
        // Storage blocked: the toggle holds for this page only.
      }
      return !on;
    });
  }, []);
  const snapLabel = snapOn ? "Snapping on (S; hold Alt to drag without)" : "Snapping off (S; hold Alt to snap)";
  // Off: the magnet is struck through, so the state shows without the pressed fill (review NIT 1).
  const snapIcon = (
    <span className="relative grid place-items-center" aria-hidden>
      <Magnet className="size-4" />
      {!snapOn && <Slash data-testid="canvas-snap-off-mark" className="absolute size-4" />}
    </span>
  );
  /** The frame a card or layer being moved would join on release (N4): marked like a tray drop target. */
  const [moveTarget, setMoveTarget] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const known = useRef(new Map<string, ItemSummary>());
  const drag = useRef<Drag | null>(null);
  /** True while a held gesture owns the open undo step (set each render below; canvas audit B01). */
  const heldRef = useRef<() => boolean>(() => false);
  /** Calls off the held move's hand-over to a site plan section (set each render below). */
  const noDropRef = useRef<() => void>(() => {});
  /** Fingers down on the canvas, in host coordinates: two make a pinch (audit #5). */
  const touches = useRef(new Map<number, Pt>());
  /** Space held (hand tool), a pan in progress, and the marquee in screen coordinates (audit #2). */
  const [spaceDown, setSpaceDown] = useState(false);
  const spaceRef = useRef(false);
  const [panning, setPanning] = useState(false);
  const [marquee, setMarquee] = useState<Rect | null>(null);
  const [hoveredLayers, setHoveredLayers] = useState<string[]>([]);
  /** Node ids the agent asked to highlight; cleared by the next press anywhere in the host (canvas, toolbar, tray). */
  const [highlighted, setHighlighted] = useState<string[]>([]);
  const queryClient = useQueryClient();
  /** Files dropped from the desktop not yet placed, per drop: uploading, or created and waiting to place (N1a). Local state only. */
  const [uploading, setUploading] = useState<{ id: number; files: number; waiting: boolean }[]>([]);
  const dropSeq = useRef(0);
  /** File drops whose items are created and read back, waiting to be placed (held while a gesture or an undo runs; N1a). */
  const held = useRef<FileDropJob[]>([]);
  /** The read-backs in flight: stopped when the doc goes. */
  const dropReads = useRef(new Set<AbortController>());
  /** Counts each start and end of a move, resize, group resize, pinch or membership undo/redo: a drop read before a change is read again. */
  const ownerGen = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const off = installFileDropGuard(window);
    return () => {
      mounted.current = false;
      off();
    };
  }, []);
  const undo = useMemo(() => (doc ? createUndoManager(doc, LOCAL) : null), [doc]);
  useEffect(() => () => undo?.destroy(), [undo]);
  useEffect(() => (undo ? trackMembership(undo) : undefined), [undo]);
  /**
   * Each item read from the server, not the cache (a cached item may be gone since); null when it is gone. Its own GET,
   * started now: the shared item query would join a GET that started before a delete (canvas audit B02 review). The
   * answer then refreshes the cache.
   */
  const fetchItems = useCallback(
    async (ids: readonly string[]) => {
      const got = await Promise.all(ids.map((id) => fetchItem(id)));
      ids.forEach((id, i) => queryClient.setQueryData(itemQueryKey(id), got[i] ?? null));
      return new Map(ids.map((id, i) => [id, got[i] ?? null]));
    },
    [queryClient],
  );
  /** An undo or redo of a frame membership step waiting for its library items: further presses wait for it. */
  const undoBusy = useRef(false);
  /**
   * Undo or redo, unless the step Yjs would take leaves an invalid document (a layer back into a frame a peer deleted
   * since, a key a peer wrote at the same time, a library item that is gone): then the doc stays as it was and the
   * reason shows (review B2; BLOCK 2). A frame membership step first reads its items from the server.
   */
  const stepUndo = useCallback(
    (dir: "undo" | "redo") => {
      // A held move, resize or pinch owns the open undo step: undo waits until it ends, and says so (canvas audit B01).
      if (!undo || !doc || undoBusy.current) return;
      if (heldRef.current()) return setError(`${dir === "undo" ? "Undo" : "Redo"} ${HELD_NOTICE}`);
      const take = (opts: Parameters<typeof membershipUndoProblem>[3]) => {
        if (docRef.current !== doc) return;
        if (heldRef.current()) return setError(`${dir === "undo" ? "Undo" : "Redo"} ${HELD_NOTICE}`);
        const problem = membershipUndoProblem(doc, undo, dir, opts);
        if (problem) {
          // A peer won the detached copy. Skip this impossible undo (and any no-ops Yjs
          // skipped above it) without writing the doc or putting the detach on redo.
          if (dir === "undo" && problem.startsWith("someone else detached this part")) {
            const index = undo.undoStack.findLastIndex((item) => item.meta.has(DETACH_META));
            if (index >= 0) undo.undoStack.splice(index);
          }
          return setError(`${dir === "undo" ? "Undo" : "Redo"}: ${problem}`);
        }
        if (dir === "undo") undo.undo();
        else undo.redo();
      };
      const ids = undoStepItemIds(doc, undo, dir);
      if (!ids.length) return take({});
      // The step whose items are read. A write during the read pushes a newer step (and clears redo): the undo then
      // takes nothing, rather than the newer step (audit 2026-12-15).
      const stack = () => (dir === "undo" ? undo.undoStack : undo.redoStack);
      const target = stack().at(-1);
      undoBusy.current = true;
      ownerGen.current++;
      fetchItems(ids)
        .then(
          (items) => {
            if (stack().at(-1) !== target) {
              if (docRef.current === doc) setError(`${dir === "undo" ? "Undo" : "Redo"}: the canvas changed while the library was read; nothing was ${dir === "undo" ? "undone" : "redone"}`);
              return;
            }
            take({
              resolveItem: (id) => (items.has(id) ? items.get(id)! : (queryClient.getQueryData<StashItem | null>(itemQueryKey(id)) ?? null)),
              mediaPathPrefix: MEDIA_PREFIX(),
            });
          },
          // After a doc swap the message line is the new doc's (a refusal notice): say nothing.
          (err: unknown) => {
            if (docRef.current === doc) setError(`${dir === "undo" ? "Undo" : "Redo"}: the library could not be read (${err instanceof Error ? err.message : String(err)})`);
          },
        )
        .finally(() => {
          undoBusy.current = false;
          ownerGen.current++;
          // File drops that came while this undo read its items are placed now (N1a fix B3).
          drainDropsRef.current();
        });
    },
    [doc, undo, fetchItems, queryClient],
  );
  /** Layers dragged outside their own frame: drawn unclipped over the canvas until release (review W6). */
  const [dragOut, setDragOut] = useState<string[]>([]);
  const dragOutSet = useMemo(() => new Set(dragOut), [dragOut]);
  /**
   * The doc changed (a refusal reloads it, or another canvas opens): a gesture, settle or tray drag begun on the old doc
   * ends here and writes nothing (no take-back: the old doc is destroyed). Its pointer is released, so the rest of that
   * press reaches no doc; a new press starts again. Layout cleanup: before any event can see the new doc.
   */
  useLayoutEffect(
    () => () => {
      const d = drag.current;
      drag.current = null;
      if (d && "end" in d) d.end();
      setHold(null);
      const host = hostRef.current;
      for (const id of d ? (d.kind === "pinch" ? [d.a, d.b] : [d.pointerId]) : [])
        if (host?.hasPointerCapture?.(id)) host.releasePointerCapture(id);
      touches.current.clear();
      trayStop.current?.();
      // File drops begun on the old doc are dropped; their items stay in the library (N1a). Their reads stop now.
      for (const ctl of dropReads.current) ctl.abort();
      dropReads.current.clear();
      held.current = [];
      setUploading([]);
      setSelecting(false);
      setRenaming(null);
      setEditor(null);
      setGroupTarget(null);
      setDragOut([]);
      setPanning(false);
      setMarquee(null);
      setGuides([]);
      setMoveTarget(null);
      setEditingId(null);
    },
    [doc],
  );
  useEffect(() => { if (authority) rememberCanvas(canvasId,authority.workspaceId,authority.mode); }, [canvasId, authority]);

  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n as ItemNode])), [nodes]);
  const visible = useMemo(() => cullNodes(nodes, vp, size), [nodes, vp, size]);
  const visiblePanels = useMemo(() => cullNodes(panels, vp, size), [panels, vp, size]);
  const visibleCards = useMemo(() => cullNodes(cards, vp, size), [cards, vp, size]);
  const sel = useMemo(() => selected.filter((id) => byId.has(id) || maker.byId.has(id) || floatById.has(id)), [selected, byId, maker, floatById]);
  // Read-only: the owner's enabled live canvas pairing sees this selection; it grants no edit right.
  // The live read gets the visible world rectangle and zoom only; the hook rounds it and settles pans before sending.
  const liveRect = visibleWorldRect(vp, size);
  useLiveCanvas(canvasId, doc, status, sel,
    { x: liveRect.left, y: liveRect.top, width: liveRect.right - liveRect.left, height: liveRect.bottom - liveRect.top, zoom: vp.zoom });
  const panelSel = useMemo(() => (hold ? hold.filter((id) => maker.byId.has(id)) : sel), [hold, sel, maker]);
  const selSet = useMemo(() => new Set(sel), [sel]);
  const one = sel.length === 1 ? byId.get(sel[0]!) : undefined;
  const selectedMaker = sel.length === 1 ? maker.byId.get(sel[0]!) : undefined;
  const point = useFramePoint(canvasId, doc, selectedMaker?.type === "frame" ? selectedMaker : undefined, liveRect);
  const reference = one ?? (selectedMaker?.type === "layer" ? selectedMaker : undefined);
  const groupedSelection = groups.some((g) => g.memberIds.some((id) => selSet.has(id)));
  const attachedPart = groupedSelection && sel.some((id) => byId.has(byId.get(id)?.parentId ?? ""));
  /** Unlocked ids to move; a layer whose frame also moves is left out (the frame carries it). */
  const movableOf = useCallback(
    (ids: string[]) =>
      ids.filter((id) => {
        if (byId.get(id)?.locked ?? maker.byId.get(id)?.locked ?? floatById.get(id)?.locked) return false;
        const m = maker.byId.get(id);
        return !(m && m.type !== "frame" && ids.includes(m.parentId));
      }),
    [byId, maker, floatById],
  );
  /** The frame the selection is in (a selected frame, or the parent of selected frame layers): inserts go here. */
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
  /** The frame the Inspector shows: the active one, or the held one during an N11 card drag. */
  const panelFrame = useMemo(() => (hold ? frameOf(panelSel) : activeFrame), [hold, frameOf, panelSel, activeFrame]);
  const panelKids = panelFrame ? (maker.children.get(panelFrame.id) ?? []) : [];
  const review = useFrameReview(canvasId, maker, hold || authority?.mode === "google" ? [] : sel);
  const oneMaker = panelSel.length === 1 ? maker.byId.get(panelSel[0]!) : undefined;
  /** Two or more unlocked items and frames selected: one group box with its own handles (audit #4). */
  const resizeMembers = useMemo(
    () => sel
      .map((id) => byId.get(id) ?? floatById.get(id) ?? (maker.byId.get(id)?.type === "frame" ? maker.byId.get(id) : undefined))
      .filter((n): n is NonNullable<typeof n> => !!n && !n.locked)
      .map((n) => ({ id: n.id, box: boxOf(n), media: isMediaNode(n) })),
    [sel, byId, maker, floatById],
  );
  const group = useMemo(() => {
    const members = resizeMembers;
    const bounds = members.length >= 2 ? boundsOf(members.map((m) => m.box)) : null;
    return bounds ? { members, bounds, allMedia: members.every((m) => m.media) } : null;
  }, [resizeMembers]);
  const narrow = size.width < NARROW_PX;
  /** W2-4a: the left sidebar (Layers, Chats, Assets) in the tray's slot; `leftW` (below) is what it takes from the canvas. */
  const sidebar = useCanvasSidebar({ initialAssets: trayOpen, narrow });
  const [position, setPosition] = useState<RailPosition | null>(null);
  useLayoutEffect(() => setPosition(readRailPosition()), []);
  const horizontal = position === "bottom";
  const collapsed = position === "collapsed";
  const railW = horizontal || collapsed ? 0 : railWidth(narrow);
  const phoneLeft = (collapsed ? 44 : railW) + 8;
  const railH = horizontal ? BOTTOM_RAIL_HEIGHT : 0;
  const moveRail = (next: RailPosition) => {
    writeRailPosition(next);
    setPosition(next);
  };
  const fonts = useLibraryFonts(maker.frames.length > 0);
  /** One right-hand dock (audit #1): the inspector, holding the make panel, yields to the chat and the bottom chrome. */
  const chromeM = useChrome(hostRef);
  // The pinned agent dock and the Inspector share one right slot; the Inspector also yields when it would be squashed.
  const [dockPinned, setDockPinned] = useState(false);
  const [inspectWins, setInspectWins] = useState(false);
  // The pinned dock column covers the right edge of the canvas: pins centre and reveal in the part left of it.
  const pinColumn = dockPinned && !narrow ? PIN_WIDTH : 0;
  /** The chat width the layout keeps clear: the measure, but never less than the pinned column (a sheet hides the dock). */
  const chatW = narrow ? 0 : Math.max(chromeM.chatWidth, pinColumn);
  const layoutFor = (makeType: string | null, docked: boolean, leftWidth: number, chatWidth = chatW) =>
    dockLayout(size, {
      docked,
      panel: !!makeType && makeType !== "board" && !!MAKER_PANELS[makeType as keyof typeof MAKER_PANELS],
      chatWidth,
      chrome: chromeM.chrome,
      railHeight: railH,
      leftWidth,
    });
  /**
   * The right column the sidebar's mode is chosen beside (W2-4a fix 2, R2): logical state only, the pinned dock and an
   * Inspector docked for the selection (`makeType` set), never a measure of chrome the sidebar's own sheet hides.
   */
  const sidebarRight = (makeType: string | null, inspector: boolean) =>
    narrow ? 0 : pinColumn + (inspector && !(dockPinned && !inspectWins) ? layoutFor(makeType, true, 0, 0).fitRight : 0);
  /** One width budget (W2-4a fix 1, B2; fix 2, R2): a column beside the right column, else a sheet. */
  const fitSidebar = (right: number) => sidebarFit({ viewport: size.width - railW, right, width: sidebar.width, open: sidebar.open, narrow, min: TRAY_WIDTH.min });
  const [dockClose, setDockClose] = useState(0);
  const onDockPinned = useCallback((p: boolean) => {
    setDockPinned(p);
    if (p) setInspectWins(false);
  }, []);
  const hideSidebar = sidebar.hide;
  // Stable (narrow read through its ref): the dock reports its open state again whenever this callback changes.
  const onDockOpen = useCallback(
    (o: boolean) => {
      if (o) setInspectWins(false);
      // On a phone the sheets never stack (W2-4a fix 1, W2): the dock opened last shows.
      if (o && narrowRef.current) {
        hideSidebar(false);
        setInspectorOpen(false);
      }
    },
    [hideSidebar],
  );
  const dockedLayout = layoutFor(panelFrame?.makeType ?? null, !!panelFrame && !narrow, 0);
  const inspectorYielded = !!panelFrame && inspectorYields(size, dockedLayout, { narrow, pinned: dockPinned, inspectWins });
  const rightLayout = inspectorYielded ? layoutFor(panelFrame?.makeType ?? null, false, 0) : dockedLayout;
  const sideFit = fitSidebar(sidebarRight(panelFrame?.makeType ?? null, !!panelFrame));
  /** What the rail and the open sidebar take from the canvas on the left (a sheet or a closed panel adds nothing). */
  const leftW = railW + sideFit.reserve;
  /** The sidebar covers the screen (a phone, or no room beside the right column): it acts as the phone sheet. */
  const sidebarSheet = sideFit.mode === "sheet";
  const sheetNow = useRef(sidebarSheet);
  sheetNow.current = sidebarSheet;
  const layout = { ...rightLayout, fitLeft: leftW };
  // The Inspect chip sits left of the pinned column from the first frame (the measured chat width arrives a frame later).
  const inspectorDock = inspectorYielded && dockPinned ? { ...layout, right: Math.max(layout.right, DOCK_GAP + PIN_WIDTH) } : layout;
  // The status pill moves left of the Inspect chip while the chip shows (they share the top-right corner).
  const statusRight = inspectorYielded ? inspectorDock.right + INSPECT_CHIP_WIDTH + DOCK_GAP : layout.statusRight;
  const reduceMotion = useReducedMotion();
  /** Chrome slides with the chat dock: duration-slide, ease-out-expo (DESIGN.md); instant under reduced motion. */
  const slide = { duration: reduceMotion ? 0 : 0.35, ease: [0.16, 1, 0.3, 1] as const };
  /** Under 640px the open inspector is the one bottom sheet: the prompt bar steps aside; the rail ends above it. */
  const sheetOpen = narrow && !!panelFrame && inspectorOpen;
  // The navigation and sync pills share the band between the open columns. Keep Inspect
  // at the right on phones and drop sync below it when all three cannot fit in a row.
  const phoneInspect = narrow && !!panelFrame && !inspectorOpen;
  const topRoom = size.width - leftW - statusRight - DOCK_GAP;
  // Budget for three coarse targets (including the Back label), plus the gap before sync.
  // A pinned chat and a yielded Inspector can leave less than even the compact group.
  const navLayout = topRoom < 168 ? "below" : topRoom < 460 ? "compact" : "full";
  const stackStatus = phoneInspect || (navLayout === "compact" && topRoom < 272);
  const statusWidth = stackStatus || navLayout === "below" ? Math.max(0, topRoom) : topRoom - (navLayout === "compact" ? 168 : 220);
  const syncLabel = statusLabel(status, nodes.length + cards.length, maker.frames.length);
  // Phones: the rail ends 8px above the chat box (16px offset + 52px capsule at rest) and follows it as a draft grows;
  // above the Inspector sheet (8px off the bottom, at most 46dvh) while that shows. It keeps room for its switches.
  const railBottom = sheetOpen
    ? "calc(46dvh + 16px)"
    : Math.min(Math.max(PHONE_RAIL_BOTTOM, chromeM.chrome ? Math.round(size.height - chromeM.chrome.top + 8) : 0), size.height - PHONE_RAIL_MIN);
  const railRoom = size.height - (typeof railBottom === "number" ? railBottom : Math.ceil(size.height * 0.46) + 16);
  // On a phone the sidebar and Inspector sheets never stack (W2-4a fix 1, W2): the one opened last shows. A resize
  // to a phone with both open keeps the sidebar.
  useEffect(() => {
    if (narrow && sidebar.open) setInspectorOpen(false);
  }, [narrow, sidebar.open]);
  useEffect(() => {
    if (narrow && inspectorOpen) hideSidebar(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the Inspector opens
  }, [inspectorOpen]);
  // A board selected on the canvas never turns the open sidebar column into a sheet over that board: the sidebar
  // closes (W2-4a lead fix). Opening the sidebar while a board is selected still gives the sheet the person asked for.
  const panelFrameId = panelFrame?.id ?? null;
  useEffect(() => {
    if (panelFrameId && !narrow && sidebar.open && sheetNow.current && fitSidebar(sidebarRight(null, false)).mode === "column") hideSidebar(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the selected board changes
  }, [panelFrameId]);
  /** N11: the Inspector is open and shows a drop row (a collapsed or yielded one keeps its rows mounted but hidden). */
  const dropRowsShown = useCallback(() => {
    if (narrow ? !inspectorOpen : inspectorYielded) return false;
    return [...(hostRef.current?.querySelectorAll(`[${ITEM_DROP_ATTR}]`) ?? [])].some((el) => !el.closest("[hidden]"));
  }, [narrow, inspectorOpen, inspectorYielded]);

  /**
   * One discrete action, one undo step (canvas audit W05): the undo manager would merge two actions less than 500 ms
   * apart (two quick Deletes undid as one). Inside an open step (a held gesture, `step`) it joins that step.
   */
  const run = useCallback(
    (what: string, fn: () => void) => {
      const end = beginGesture(undo);
      try {
        fn();
        setError(null);
      } catch (e) {
        setError(`${what}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        end();
      }
    },
    [undo],
  );
  /**
   * A run of writes that is one undo step however slow it is (C2 review WARN 7): one arrow press and its repeats, or
   * typing, sliding or scrolling in one sheet control. A write joins the run while the run's step is still the newest
   * undo step and the tag and focused element are the same; any other write starts a new step. keyup and focus loss
   * end the run.
   */
  const capture = useRef<{ tag: string; el: Element | null; item: unknown } | null>(null);
  const captured = (tag: string, fn: () => void) => {
    if (!undo) return fn();
    const s = capture.current;
    const top = undo.undoStack.at(-1);
    const el = typeof document === "undefined" ? null : document.activeElement;
    const join = !!top && !!s && s.tag === tag && s.el === el && s.item === top;
    if (join) undo.lastChange = Date.now();
    else undo.stopCapturing();
    try {
      fn();
    } finally {
      const after = undo.undoStack.at(-1);
      capture.current = after && (join || after !== top) ? { tag, el, item: after } : null;
    }
  };
  const endCapture = () => {
    if (!capture.current) return;
    capture.current = null;
    undo?.stopCapturing();
  };
  /**
   * A write that is part of a held gesture (each step of a move or resize): as run(), but the gesture's own notices (an
   * action refused while it is held, a resize gone stale) stay on screen while it goes on (canvas audit B01, B03 review).
   */
  const runHeld = (what: string, fn: () => void) => {
    try {
      fn();
      setError((cur) => (cur && (cur.endsWith(HELD_NOTICE) || cur === STALE_NOTICE) ? cur : null));
    } catch (e) {
      setError(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  /**
   * A toolbar, menu or key action while a held move, resize or pinch owns the open undo step: it writes nothing and
   * says why (canvas audit B01). True when refused.
   */
  const refuseHeld = (what: string) => {
    if (!heldRef.current()) return false;
    setError(`${what} ${HELD_NOTICE}`);
    if (what === "Delete") noDropRef.current();
    return true;
  };

  // ---------- arrange and lock (N2a): one path for the toolbar, the frame and layer inspector and the keys ----------
  /**
   * One undo step per action: the undo manager would merge two actions less than 500 ms apart. Not while a move,
   * resize, group resize or pinch runs (a released move included, while its frame membership settles): that gesture
   * owns the undo capture, and its Escape or take-back would undo this action with it (N2a review B2). Ignored, no write.
   */
  const step = (what: string, fn: () => void) => {
    const d = drag.current;
    // It says why, as the other actions refused during a held drag do (canvas audit B01 review).
    if (d && (d.kind === "move" || d.kind === "resize" || d.kind === "group" || d.kind === "pinch")) return void setError(`${what} ${HELD_NOTICE}`);
    const end = beginGesture(undo);
    run(what, fn);
    end();
  };
  /** The one selected card, frame or frame layer that can change its stack place (pinned panels are left out). */
  const arrangeable = sel.length === 1 ? (byId.get(sel[0]!) ?? maker.byId.get(sel[0]!) ?? cardById.get(sel[0]!) ?? null) : null;
  /** Cards, frames, frame layers and note or checklist cards in the selection: what Lock acts on. */
  const lockable = sel.flatMap((id) => byId.get(id) ?? maker.byId.get(id) ?? cardById.get(id) ?? []);
  const allLocked = lockable.length > 0 && lockable.every((n) => n.locked);
  const arrange = (where: ArrangeWhere) => {
    const n = arrangeable;
    if (!doc || !n) return;
    if (n.locked) {
      const name = n.type === "item" ? n.cache.title : n.type === "frame" ? n.name : n.type === CANVAS_CARD_NODE_TYPE ? cardLabel(n) : layerLabel(n.name);
      return setError(`Arrange: ${name || "this node"} is locked; unlock it first`);
    }
    step("Arrange", () => (n.type === "item" || n.type === "frame" || n.type === CANVAS_CARD_NODE_TYPE ? reorder(doc, n.id, where, LOCAL) : reorderInFrame(doc, n.id, where, LOCAL)));
  };
  /**
   * Delete and Backspace and the toolbar Delete: locked nodes stay, and stay selected (audit 2026-12-09; N2a review W4).
   * So does a card with a locked attached part (it would take the part with it), with a notice naming it (review B4).
   */
  const canDelete = !!doc && sel.some((id) => !isLockedNode(doc, id));
  const deleteSelection = () => {
    if (!doc || refuseHeld("Delete")) return;
    const blockedBy = sel.find((id) => !isLockedNode(doc, id) && lockedPartOf(doc, id));
    const open = sel.filter((id) => !isLockedNode(doc, id) && !lockedPartOf(doc, id));
    if (open.length) run("Delete", () => ops.deleteNodes(doc, open, LOCAL));
    if (blockedBy) {
      const part = partCaptionText(partCaption(null, lockedPartOf(doc, blockedBy)!.part ?? ""));
      setError(`Delete: the ${part} part of ${byId.get(blockedBy)?.cache.title || "this card"} is locked; unlock it first`);
    }
    setSelected(sel.filter((id) => !open.includes(id)));
  };
  const toggleLock = () => {
    if (!doc || !lockable.length) return;
    // A lock removes the node's resize handles: focus on one would fall to body and the unlock key would be lost.
    if (document.activeElement?.closest("[data-testid^=canvas-node-resize-]")) hostRef.current?.focus();
    step(allLocked ? "Unlock" : "Lock", () => setLocked(doc, lockable.map((n) => n.id), !allLocked, LOCAL));
  };
  /** Make motion (N3): exactly one image or video card, unlocked and not a generation placeholder. */
  const motionWhy = sel.length === 1 ? motionBlock(one) : "select one image or video card";
  /** One Make motion at a time per host: true while its item read runs (the button shows it is busy). */
  const motionBusy = useRef(false);
  const [motionReading, setMotionReading] = useState(false);
  /**
   * The card's item is read fresh from the server first (the layer binds to it; a cached item may be gone since), then
   * frame and layer are written as one guarded step. Nothing happens while a move, resize or pinch is held or an undo
   * reads its items (N1a gate), before or after the read. After the read the action is authorised again against the
   * current state: still exactly that card selected, still a canvas item, still allowed; otherwise nothing is written
   * and the selection is left alone. The new layer is selected, not the frame: the motion presets skip a layer that
   * covers its frame unless that layer is selected. On a narrow screen the inspector sheet opens on it.
   */
  const makeMotion = async () => {
    const n = one;
    if (!doc || !n || motionWhy || motionBusy.current || undoBusy.current) return;
    // Said, as the other actions refused during a held drag are (canvas audit B01 review).
    if (ownsCapture(drag.current)) return setError(`Make motion ${HELD_NOTICE}`);
    motionBusy.current = true;
    setMotionReading(true);
    try {
      // Its own read, never the shared item query: that could join a GET started before the click, or cache a refused reply.
      const item = await fetchItem(n.itemId);
      if (docRef.current !== doc || doc.isDestroyed || undoBusy.current || ownsCapture(drag.current)) return;
      const cur = selRef.current;
      const now = doc.getMap<Y.Map<unknown>>("artboards").get(n.id)?.toJSON() as ItemNode | undefined;
      const attached = now?.parentId != null && !liveGroupOf(doc, now.parentId) && !deletedGroup(doc, now.parentId);
      if (cur.length !== 1 || cur[0] !== n.id || now?.type !== "item" || attached || motionBlock(now)) return;
      if (!item) return setError("Make motion: the item is no longer in the library");
      step("Make motion", () => {
        const { frameId, layerId } = cardToMotion(doc, now, item);
        setSelected([layerId]);
        if (narrowRef.current) setInspectorOpen(true);
        fitFrame(frameId, true);
      });
    } catch (e) {
      if (docRef.current === doc) setError(`Make motion: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      motionBusy.current = false;
      if (mounted.current) setMotionReading(false);
    }
  };
  /**
   * `]` forward, `[` backward, Cmd/Ctrl+`]` to front, Cmd/Ctrl+`[` to back, Cmd/Ctrl+Shift+L lock or unlock. True (and
   * the default prevented) only when the selection is one the action applies to; otherwise the browser keeps the key
   * (Cmd+[ / Cmd+] stay Back / Forward; N2a review B3). The caller decides focus, by the Delete and nudge keys' rule.
   */
  const arrangeKey = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "repeat" | "isComposing" | "keyCode" | "preventDefault">) => {
    if (e.altKey || e.isComposing || e.keyCode === 229) return false;
    const mod = e.metaKey || e.ctrlKey;
    if ((e.key === "]" || e.key === "[") && !e.shiftKey && arrangeable) {
      e.preventDefault();
      arrange(e.key === "]" ? (mod ? "front" : "forward") : mod ? "back" : "backward");
      return true;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === ARRANGE_KEYS.lock && lockable.length) {
      e.preventDefault();
      if (!e.repeat) toggleLock();
      return true;
    }
    return false;
  };

  const onSeen = useCallback((items: ItemSummary[]) => {
    for (const s of items) known.current.set(s.id, s);
  }, []);

  // ---------- placing ----------
  const place = useCallback(
    (s: ItemSummary, at: { x: number; y: number }, origin: OpOrigin = LOCAL, opts?: { part?: string | null; display?: "card" | "sheet" }) => {
      if (!doc) throw new Error("the canvas is not loaded yet");
      if (doc.isDestroyed) throw new Error(STALE_CANVAS);
      known.current.set(s.id, s);
      return ops.placeItem(
        doc,
        { itemId: s.id, itemKind: s.kind, x: at.x, y: at.y, cache: cacheFromSummary(s), part: opts?.part ?? null, display: opts?.display },
        origin,
      );
    },
    [doc],
  );
  const centreX = toolbarCentre(size.width, leftW, pinColumn);
  const centreY = (size.height - railH - (narrow ? PHONE_RAIL_BOTTOM : 0)) / 2;
  // Match empty Fit after the host and rail are measured. Subsequent layout changes keep the user's view.
  const started = useRef(!!initialViewport);
  useLayoutEffect(() => {
    if (started.current || !position || size === FALLBACK_SIZE) return;
    started.current = true;
    setVp({ x: centreX, y: centreY, zoom: 1 });
  }, [position, size, centreX, centreY]);
  const viewCentre = useCallback(() => screenToWorld(vpRef.current, { x: centreX, y: centreY }), [centreX, centreY]);
  /** Tray "Add" and agent places without a point: the free spot nearest the view centre (full bounds, no overlap). */
  const placeFree = useCallback(
    (s: ItemSummary, origin: OpOrigin = LOCAL, opts?: { part?: string | null; display?: "card" | "sheet" }) => {
      if (!doc) throw new Error("the canvas is not loaded yet");
      if (doc.isDestroyed) throw new Error(STALE_CANVAS);
      const at = findFreeCentre(doc, { near: viewCentre(), ...placedSize({ cache: cacheFromSummary(s), display: opts?.display }) });
      return place(s, at, origin, opts);
    },
    [doc, place, viewCentre],
  );
  /** Check each reference at the time of the gesture (B02). A missing or unreadable item
   * must not take its neighbours with it. Record each successful write even if a later one fails. */
  const placeFresh = useCallback(
    async (list: readonly ItemSummary[], write: (s: ItemSummary, index: number) => string, signal?: AbortSignal): Promise<GroupResult> => {
      const stopped = { added: [], stopped: true };
      const scope = currentRequestScope();
      const current = () => doc && docRef.current === doc && !doc.isDestroyed && mounted.current && !signal?.aborted &&
        currentRequestScope().workspaceId === scope.workspaceId;
      if (!current() || !list.length) return stopped;
      const refuse = (message: string) => {
        setError(message);
        return stopped;
      };
      if (!onlineManager.isOnline()) return refuse(`Place: ${OFFLINE_NOTICE}`);
      const reads = await Promise.allSettled(list.map((s) => fetchItem(s.id, signal, scope)));
      if (!current()) return stopped;
      if (!onlineManager.isOnline()) return refuse(`Place: ${OFFLINE_NOTICE}`);
      if (heldRef.current()) return refuse(`Place ${HELD_NOTICE}`);
      if (undoBusy.current) return refuse("Place: wait for undo or redo to finish.");
      const { fresh, notice } = resolveGroup(list, reads, (id, item) => queryClient.setQueryData(itemQueryKey(id), item));
      const added: string[] = [], nodes: string[] = [];
      if (fresh.length) run("Place", () => {
        try {
          for (const s of fresh) {
            nodes.push(write(s, nodes.length));
            added.push(s.id);
          }
        } finally {
          if (nodes.length) setSelected(nodes);
        }
      });
      if (notice && added.length === fresh.length) setError(`Place: ${notice}`);
      return { added, stopped: added.length < fresh.length };
    },
    [doc, queryClient, run],
  );
  const pendingAdds = useRef(new Set<string>());
  const addTray = async (s: ItemSummary) => {
    if (pendingAdds.current.has(s.id)) return;
    pendingAdds.current.add(s.id);
    try {
      const { added } = await placeFresh([s], (item) => placeFree(item));
      if (added.length && sheetNow.current) hideSidebar(false);
    } finally {
      pendingAdds.current.delete(s.id);
    }
  };
  const addSelection: AddSelection = async (list, job, progress) => {
    const workspace = currentRequestScope().workspaceId;
    const stop = () => job.abort("undo");
    undo?.on("stack-item-popped", stop);
    try {
      const remaining = await placeInGroups(list, job.signal, progress, (group) => {
        if (currentRequestScope().workspaceId !== workspace) job.abort("workspace");
        return placeFresh(group, (item) => placeFree(item), job.signal);
      });
      // Closing Assets removes the progress bar. Keep the result visible on the same canvas.
      if (job.signal.reason === "tray-closed" && remaining.length && mounted.current && docRef.current === doc &&
          currentRequestScope().workspaceId === workspace) {
        showToast({ message: `Add stopped. ${list.length - remaining.length} added, ${remaining.length} left.` });
      }
      if (!remaining.length && !job.signal.aborted && sheetNow.current) hideSidebar(false);
      return remaining;
    } finally {
      undo?.off("stack-item-popped", stop);
    }
  };

  /** Place on a pinned panel's result cards (an ItemGrid): the free spot nearest the view centre, then select it. */
  const panelCardActions = useMemo(
    (): ResultCardActions => ({
      async place(card) {
        const item = await fetchItem(card.itemId);
        if (!item) throw new Error("the item no longer exists");
        // A drag held meanwhile owns the undo step; the card would join it (canvas audit B01).
        if (heldRef.current()) throw new Error("a drag was held. Try again");
        const end = beginGesture(undo);
        try {
          setSelected([placeFree(summaryFromItem(item))]);
        } finally {
          end();
        }
      },
    }),
    [placeFree, undo],
  );

  // ---------- explode needs the item's part names ----------
  const ensureParts = useCallback(
    (n: ItemNode, item: StashItem | null | undefined, origin: OpOrigin) => {
      if (!doc || n.parts?.length) return;
      if (!item) throw new Error(`item ${n.itemId} is not loaded`);
      setItemParts(doc, n.id, item.canvas.parts, origin);
    },
    [doc],
  );
  const explodeNode = useCallback(
    async (id: string) => {
      const n = byId.get(id);
      if (!doc || !n) return;
      try {
        const item = await queryClient.fetchQuery({ queryKey: itemQueryKey(n.itemId), queryFn: () => fetchItem(n.itemId) });
        // The host may show another canvas now, or the node may be gone: then there is nothing to explode.
        if (docRef.current !== doc || !doc.getMap("artboards").has(id)) return;
        // A peer may have replaced the node's item during the read: its parts would show the old item (audit 2026-12-15).
        if ((doc.getMap("artboards").get(id) as Y.Map<unknown>).get("itemId") !== n.itemId) return setError("Explode: The item changed while loading. Try again.");
        // A drag held meanwhile owns the undo step; the parts would join it (canvas audit B01).
        if (heldRef.current()) return setError(`Explode ${HELD_NOTICE}`);
        run("Explode", () => {
          ensureParts(n, item, LOCAL);
          setSelected(ops.explode(doc, id, LOCAL, partRatios(item)));
        });
      } catch (e) {
        if (docRef.current === doc) setError(`Explode: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [byId, doc, ensureParts, queryClient, run],
  );

  /**
   * Detach keeps a canvas-owned copy of the palette or prompt (canvas audit W07): the item is read fresh from the server,
   * its part is snapshotted into `embedded`, and the copy draws that from then on. Rechecked after the read: same doc,
   * the part still attached, no drag held. A gone item writes nothing.
   */
  const detachPart = async (n: ItemNode) => {
    if (!doc || refuseHeld("Detach")) return;
    // The attachment itself, not its id: a peer may detach it and explode the card again during the read, and the
    // new attachment reuses the id (C2 review WARN 4).
    const was = doc.getMap<Y.Map<unknown>>("artboards").get(n.id);
    try {
      const item = (await fetchItems([n.itemId])).get(n.itemId) ?? null;
      if (docRef.current !== doc || doc.isDestroyed) return;
      const cur = doc.getMap<Y.Map<unknown>>("artboards").get(n.id);
      const now = cur?.toJSON() as ItemNode | undefined;
      if (!cur || cur !== was || now?.type !== "item" || now.part == null || now.detachedFrom || now.parentId == null) {
        return setError("Detach: someone else changed this part meanwhile; nothing was detached");
      }
      if (heldRef.current()) return setError(`Detach ${HELD_NOTICE}`);
      if (!item) return setError(`Detach: ${n.cache.title || "this item"} is no longer in the library`);
      // A palette or prompt detaches only with its own copy: one the library item no longer has, or one too large to
      // keep, writes nothing rather than an empty card.
      const copy = partSnapshot(item, now.part);
      if (SNAPSHOT_PARTS.has(partBase(now.part)) && !PartSnapshotSchema.safeParse(copy).success) {
        return setError(`Detach: its ${partCaptionText(partCaption(null, now.part)).toLowerCase()} is no longer in ${n.cache.title || "this item"}, or is too large to keep; nothing was detached`);
      }
      run("Detach", () => setSelected([ops.detach(doc, n.id, LOCAL, copy)]));
    } catch (e) {
      if (docRef.current === doc) setError(`Detach: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Free placement follows the latest layout without expiring the document handle.
  const freeRef = useRef(placeFree);
  useLayoutEffect(() => { freeRef.current = placeFree; }, [placeFree]);

  // ---------- agent API ----------
  useEffect(() => {
    if (!doc) return;
    // A handle kept after this doc went (refusal, another canvas) reports so and changes nothing (BLOCK 2).
    let live = true;
    const fresh = <A extends unknown[], R>(fn: (...a: A) => R) => (...a: A): R => {
      if (!live || doc.isDestroyed) throw new Error(STALE_CANVAS);
      return fn(...a);
    };
    const need = (id: string) => {
      const n = doc.getMap<Y.Map<unknown>>("artboards").get(id);
      if (!n || n.get("type") !== "item") throw new Error(`node ${id} not found`);
      return n.toJSON() as ItemNode;
    };
    // Compare requested targets around the synchronous op. Locks, clamping and unchanged
    // values can all turn an existing target into a no-op.
    const write = (ids: string[], apply: () => void, group = false) => {
      const snapshot = (id: string) => {
        const row = doc.getMap<Y.Map<unknown>>(group ? "sections" : "artboards").get(id)
          ?? (group ? undefined : doc.getMap<Y.Map<unknown>>("sections").get(id));
        return row && JSON.stringify(row.toJSON());
      };
      const before = new Map(ids.map(id => [id, snapshot(id)]));
      const changed: string[] = [], missing: string[] = [], unchanged: string[] = [];
      for (const [id, value] of before) if (value === undefined) missing.push(id);
      if (missing.length < before.size) {
        apply();
        for (const [id, value] of before) {
          if (value !== undefined) (value === snapshot(id) ? unchanged : changed).push(id);
        }
      }
      return { changed, missing, unchanged };
    };
    const surface = scriptApi({
      openChat: fresh((text: string) => openCanvasChat(canvasId, text)),
      canvasId: fresh(() => canvasId),
      // Always read from the server, as replaceMember does: a cached item deleted since would be refused at sync, and
      // that refusal clears this tab's unacked edits (audit 2026-12-15).
      place: fresh(async (itemId: string, at?: { x: number; y: number }, opts?: { part?: string | null; display?: "card" | "sheet" }) => {
        const item = (await fetchItems([itemId])).get(itemId);
        if (!live || doc.isDestroyed) throw new Error(STALE_CANVAS);
        if (!item) throw new Error(`item ${itemId} is not in the library`);
        const s = summaryFromItem(item);
        return at ? place(s, at, AGENT, opts) : freeRef.current(s, AGENT, opts);
      }),
      move: fresh((ids: string[], dx: number, dy: number) => write(ids, () => ops.moveNodes(doc, ids, dx, dy, AGENT))),
      setView: fresh((id: string, view: Parameters<typeof ops.setView>[2]) => write([id], () => ops.setView(doc, id, view, AGENT))),
      explode: fresh(async (id: string) => {
        const { itemId } = need(id);
        const item = queryClient.getQueryData<StashItem | null>(itemQueryKey(itemId))
          ?? await queryClient.fetchQuery({ queryKey: itemQueryKey(itemId), queryFn: () => fetchItem(itemId) });
        if (!live || doc.isDestroyed) throw new Error(STALE_CANVAS);
        const n = need(id);
        if (n.itemId !== itemId) throw new Error("The item changed while loading. Try again.");
        if (!item) throw new Error(`item ${itemId} is not in the library`);
        ensureParts(n, item, AGENT);
        return ops.explode(doc, id, AGENT, partRatios(item));
      }),
      remove: fresh((ids: string[]) => write(ids, () => ops.deleteNodes(doc, ids, AGENT))),
      nodes: fresh((options?: { frames?: boolean }) => {
        const items = ops.listItemNodes(doc).map((n) => ({
          id: n.id,
          itemId: n.itemId,
          itemKind: n.itemKind,
          part: n.part ?? null,
          view: structuredClone(Object.fromEntries(Object.entries(n).filter(([key]) => CANVAS_SPEC[n.itemKind].viewKeys.includes(key)))),
          x: n.left,
          y: n.top,
          width: n.width * (n.scaleX || 1),
          height: n.height * (n.scaleY || 1),
          parentId: n.parentId ?? null,
          ...(n.referenceNote !== undefined ? { referenceNote: n.referenceNote } : {}),
          ...(n.referenceRole !== undefined ? { referenceRole: n.referenceRole } : {}),
        }));
        if (!options?.frames) return items;
        const native = Array.from(readMakerNodes(doc).byId.values(), n => ({
          kind: n.type, id: n.id, name: n.name, parentId: n.parentId ?? null,
          x: n.left, y: n.top, width: n.width * (n.scaleX || 1), height: n.height * (n.scaleY || 1),
          ...(n.type === "layer" ? { itemId: n.itemId, mediaKind: n.mediaKind, fit: n.fit } : {}),
        }));
        return [...items.map(n => ({ ...n, kind: "item" })), ...native];
      }),
      viewport: fresh(() => ({ ...vpRef.current })),
      // Reference notes and groups (2026-12-12): the @stash/doc ops, origin agent:window.
      setReference: fresh((id: string, patch: ReferencePatch) => write([id], () => setReference(doc, id, patch, AGENT))),
      groups: fresh(() => listGroups(doc)),
      group: fresh((ids: string[], name?: string) => groupNodes(doc, ids, name, AGENT)),
      renameGroup: fresh((id: string, name: string) => write([id], () => renameGroup(doc, id, name, AGENT), true)),
      setGroup: fresh((ids: string[], groupId: string | null) => setGroup(doc, ids, groupId, AGENT)),
      // The item is read from the server first, so a deleted item is refused here, not at sync (review W5).
      replaceMember: fresh(async (id: string, itemId: string) => {
        const item = (await fetchItems([itemId])).get(itemId) ?? null;
        if (!live || doc.isDestroyed) throw new Error(STALE_CANVAS);
        if (!item) throw new Error(`replaceMember: item ${itemId} is not in the library`);
        const s = summaryFromItem(item);
        return replaceItemNode(doc, id, { itemId: s.id, itemKind: s.kind, cache: cacheFromSummary(s) }, AGENT);
      }),
      ungroup: fresh((id: string) => ungroup(doc, id, AGENT)),
    }, canvasId);
    installStashApi(surface);
    return () => {
      live = false;
      if (typeof window !== "undefined" && window.stash?.canvas === surface.canvas) {
        installStashApi({ canvas: undefined, help: undefined, report: undefined });
      }
    };
  }, [canvasId, doc, ensureParts, fetchItems, place, queryClient]);

  // ---------- pinned panels: "Pin to canvas" targets this canvas while it is open (slice 2A) ----------
  const activeFrameId = useRef<string | null>(null);
  activeFrameId.current = activeFrame?.id ?? null;
  const selRef = useRef(sel);
  selRef.current = sel;
  const revealRef = useRef<(r: Rect) => void>(() => {});
  // On a phone a pin opens at 100% (slice 2x request 10 d): below it a panel's 44px targets shrink on screen. Instant, no tween.
  // It is centred in the band right of the 52px rail (a new pin is made narrow enough: phonePinWidth), so its 9px
  // resize handles stay on screen on both sides (review rail WARN 5).
  revealRef.current = (r) =>
    setVp((v) => {
      const at = narrow && v.zoom < 1 ? { ...v, zoom: 1 } : v;
      const base = insets(false, null, null);
      const w = (r.right - r.left) * at.zoom;
      const left = narrow ? Math.max(railW + PIN_HANDLE, railW + Math.floor((size.width - railW - w) / 2)) : 0;
      const band = narrow ? { ...base, left, right: Math.max(0, size.width - left - w) } : base;
      // 3z WARN 7: an open (unpinned) chat panel covers the foot of the screen: frame the panel above it.
      const dock = document.querySelector<HTMLElement>("[data-testid=agent-dock]:not([data-pinned]) [data-testid=agent-panel]")?.getBoundingClientRect();
      const hostTop = hostRef.current?.getBoundingClientRect().top ?? 0;
      const bottom = dock && dock.height > 0 ? Math.max(band.bottom, size.height - (dock.top - hostTop) + DOCK_GAP) : band.bottom;
      return revealViewport(at, size, r, { ...band, bottom, left: narrow ? band.left : Math.max(band.left, leftW + DOCK_GAP), right: Math.max(band.right, pinColumn + DOCK_GAP) });
    });
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  /** Phones: a new pin's widest box with its 9px handles and 4px air on each side, right of the rail (312 at 390). */
  const phonePinWidthRef = useRef(0);
  phonePinWidthRef.current = size.width - railW - 2 * (PIN_HANDLE + 4);
  const pinCentreRef = useRef(viewCentre);
  // Pins centre in the canvas right of the rail (and the open column on wide screens).
  pinCentreRef.current = viewCentre;
  useEffect(() => {
    if (!doc) return;
    const host = hostRef.current;
    const off = registerPinHost({
      doc,
      frameId: () => pinFrameFor(doc, activeFrameId.current, selRef.current),
      viewCentre: () => pinCentreRef.current(),
      select: setSelected,
      nodeEl: (id) => host?.querySelector<HTMLElement>(`[data-live-panel-id="${CSS.escape(id)}"]`) ?? null,
      reveal: (r) => revealRef.current(r),
      narrow: () => narrowRef.current,
      phoneWidth: () => phonePinWidthRef.current,
    });
    const offQa = installLivePanelQa(doc);
    return () => {
      off();
      offQa();
    };
  }, [doc]);

  // ---------- file-in: an item placed from a result card that is on screen flies in from it (dock.md) ----------
  /** Item node ids this host has already shown; only the first appearance of an id flies (not undo, not hydrate). */
  const shown = useRef<{ doc: Y.Doc | null; ids: Set<string> }>({ doc: null, ids: new Set() });
  const ready = status === "synced" || status === "syncing" || status === "local";
  useLayoutEffect(() => {
    const s = shown.current;
    if (s.doc !== doc) shown.current = { doc, ids: new Set(nodes.map((n) => n.id)) };
    const seen = shown.current.ids;
    for (const n of nodes) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      if (!ready) continue;
      const card = document.querySelector<HTMLElement>(`[data-testid="agent-result-card"][data-item-id="${CSS.escape(n.itemId)}"]`);
      const img = card?.querySelector("img");
      const from = (img ?? card)?.getBoundingClientRect() ?? null;
      const el = hostRef.current?.querySelector<HTMLElement>(`[data-testid="canvas-node-${CSS.escape(n.id)}"]`) ?? null;
      if (!card || !el || !onScreen(from)) continue;
      void fileIn({ from, node: el, thumb: img?.currentSrc || img?.src || null, label: n.cache.title });
    }
  }, [doc, nodes, ready]);
  useEffect(() => () => clearFileIn(), []);

  // ---------- wheel: ctrl/meta zooms at the pointer, otherwise pans ----------
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    // Capture before panels stop propagation. The dock is portalled under body.
    const sideways = (e: WheelEvent) => Math.abs(e.deltaX) > Math.abs(e.deltaY);
    const onSideways = (e: WheelEvent) => {
      const t = e.target;
      if (!sideways(e) || !(t instanceof Element) || (!el.contains(t) && !t.closest("[data-agent-dock-root]"))) return;
      const panel = t.closest('[data-hotkey-boundary], [data-testid="canvas-rail"], [data-testid="canvas-tray"], [data-panel-scroll], [data-agent-dock-root]');
      // A sheet's horizontal strip (page thumbs) scrolls too; at its edge, or with none, the sheet pans the canvas.
      const strips = panel ?? t.closest('[data-lod="sheet"]');
      if (strips) {
        // Let horizontal strips scroll natively until they reach the edge in this direction.
        for (let n: Element | null = t; n && n !== strips.parentElement; n = n.parentElement) {
          const max = n.scrollWidth - n.clientWidth;
          if (max > 0 && (e.deltaX > 0 ? n.scrollLeft < max - 0.5 : n.scrollLeft > 0) &&
            ["auto", "scroll"].includes(getComputedStyle(n).overflowX)) return;
        }
      }
      e.preventDefault();
      // Scrollable cards and pinned panels move with the world once their strip runs out.
      if (!panel || (panel.hasAttribute("data-panel-scroll") && panel.closest(PANNABLE))) {
        setVp((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (sideways(e)) return;
      // Let the tray, toolbar, open sheets and agent overlays (dock, cost confirm) scroll natively; ctrl/meta still zooms on the canvas.
      const t = e.target as Element | null;
      if (t?.closest?.("[data-hotkey-boundary]")) return;
      if (!e.ctrlKey && !e.metaKey && t?.closest?.('[data-testid="canvas-tray"], [data-testid="canvas-rail"], [data-lod="sheet"]')) return;
      // A pinned panel's body scrolls under the wheel while it can move that way (slice 2x request 10 d); at its end the canvas pans.
      if (!e.ctrlKey && !e.metaKey && e.deltaY) {
        const panel = t?.closest?.<HTMLElement>("[data-panel-scroll]") ?? null;
        // A note's text scrolls inside its field, even when the surrounding body fits.
        if (panelCanScroll(panel, e.deltaY) || (panel && t instanceof HTMLTextAreaElement && panelCanScroll(t, e.deltaY))) return;
      }
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const at = { x: e.clientX - r.left, y: e.clientY - r.top };
      setVp((v) =>
        e.ctrlKey || e.metaKey ? zoomAt(v, v.zoom * Math.exp(-e.deltaY * 0.01), at) : { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY },
      );
    };
    document.addEventListener("wheel", onSideways, { capture: true, passive: false });
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      document.removeEventListener("wheel", onSideways, true);
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  // ---------- Space held: the hand tool (audit #2) ----------
  useEffect(() => {
    const set = (v: boolean) => {
      spaceRef.current = v;
      setSpaceDown(v);
    };
    const onDown = (e: KeyboardEvent) => {
      if (e.key !== " " || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as Element | null;
      // Typing, controls and panels that own their keys keep Space.
      if (t?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable=false]), button, a[href], [role=button], [role=menuitem], [role=option], [role=radio], [role=tab], [data-hotkey-boundary]")) return;
      // Only when the canvas has focus or nothing does: never steal Space from the rest of the page.
      const host = hostRef.current;
      if (!host || !(t === document.body || host.contains(t))) return;
      e.preventDefault();
      if (!spaceRef.current) set(true);
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === " " && spaceRef.current) set(false);
    };
    const onBlur = () => spaceRef.current && set(false);
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // ---------- `A` with nothing focused (first load): open the agent dock ----------
  // The host's own onKeyDown takes `A` while the canvas has focus; this takes it while focus is on <body>.
  // Not while a phone sheet is open: the dock is hidden under it.
  useEffect(() => {
    if (sheetOpen) return;
    const onDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== AGENT_DOCK_KEY || e.target !== document.body) return;
      if (openAgentDock()) e.preventDefault();
    };
    window.addEventListener("keydown", onDown);
    return () => window.removeEventListener("keydown", onDown);
  }, [sheetOpen]);

  // ---------- `S` with nothing focused: snapping on or off (N5); the host's onKeyDown takes it while the canvas has focus ----------
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      // Not while an IME composes (review BLOCK 7).
      if (e.defaultPrevented || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing || e.keyCode === 229) return;
      if (e.key.toLowerCase() !== SNAP_KEY || e.target !== document.body) return;
      e.preventDefault();
      toggleSnap();
    };
    window.addEventListener("keydown", onDown);
    return () => window.removeEventListener("keydown", onDown);
  }, [toggleSnap]);

  // ---------- Escape during a move or resize: put it back (N5) ----------
  // Caught before the host's own Escape (which clears the selection): it only cancels the gesture.
  const cancelRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (trayStop.current) trayStop.current();
      else if (!cancelRef.current()) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onDown, true);
    return () => window.removeEventListener("keydown", onDown, true);
  }, []);

  // ---------- snapping turned on or off while a drag is held: the toggle, S, or Alt with the pointer still (N5) ----------
  // The drag re-snaps where it is; losing window focus drops the guides (the next move shows them again; review BLOCK 5).
  const resnapRef = useRef<(alt?: boolean) => void>(() => {});
  useEffect(() => resnapRef.current(), [snapOn]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Alt" && !e.repeat) resnapRef.current(e.type === "keydown");
    };
    const onBlur = () => showGuides([]);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("blur", onBlur);
    };
  }, [showGuides]);

  // Select the same editable units as the marquee. A frame carries its layers.
  useEffect(() => {
    const selectAll = (e: KeyboardEvent) => {
      if (!doc || sidebarSheet || e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey ||
          !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "a" || isInteracting() || heldRef.current()) return;
      const target = e.target;
      if (!(target instanceof HTMLElement) || (target !== document.body && !hostRef.current?.contains(target)) ||
          target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), [data-hotkey-boundary]")) return;
      e.preventDefault();
      setSelected([...nodes, ...maker.frames, ...floats].filter(n => n.visible !== false && !n.locked).map(n => n.id));
    };
    window.addEventListener("keydown", selectAll);
    return () => window.removeEventListener("keydown", selectAll);
  }, [doc, sidebarSheet, nodes, maker.frames, floats]);

  // ---------- Cmd+Z with nothing focused: undo the canvas ----------
  // A panel control that disables itself on click (an app state button) drops focus to <body>, where the host's
  // onKeyDown never fires (integrator 3x, request e).
  useEffect(() => {
    if (!undo) return;
    const onDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "z" || e.target !== document.body || isInteracting()) return;
      e.preventDefault();
      stepUndo(e.shiftKey ? "redo" : "undo");
    };
    window.addEventListener("keydown", onDown);
    return () => window.removeEventListener("keydown", onDown);
  }, [undo, stepUndo]);

  // ---------- pointer: empty canvas marquees (a finger pans), Space or the middle button pans, nodes move, handles resize ----------
  const startPan = (e: ReactPointerEvent) => {
    drag.current = { kind: "pan", pointerId: e.pointerId, x: e.clientX, y: e.clientY, vp: vpRef.current };
    setPanning(true);
    hostRef.current?.setPointerCapture?.(e.pointerId);
  };
  /** Space+drag and the middle button pan from anywhere on the canvas, over nodes too: caught before nodes see it. */
  const hostPoint = (e: ReactPointerEvent): Pt => {
    const r = hostRef.current?.getBoundingClientRect();
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
  };
  const onPointerDownCapture = (e: ReactPointerEvent) => {
    // A press starts something new: a typing, slider or key run ends, so two preset clicks are two steps (C2 WARN 7).
    endCapture();
    if (highlighted.length) setHighlighted([]);
    const t = e.target as Element;
    pressedNode.current = null;
    const onCanvas = t === e.currentTarget || !!t.closest?.(PANNABLE);
    // A press on the canvas starts something new: the last refusal's message goes (review WARN 6).
    if (onCanvas) setError(null);
    if (e.pointerType === "touch" && onCanvas) {
      touches.current.set(e.pointerId, hostPoint(e));
      if (touches.current.size === 2) {
        // A second finger turns whatever the first one started into a pinch: zoom about the fingers, and pan with them.
        saveCardField(hostRef.current);
        endGesture();
        const [[a, a0], [b, b0]] = [...touches.current] as [[number, Pt], [number, Pt]];
        drag.current = { kind: "pinch", a, b, a0, b0, vp: vpRef.current };
        ownerGen.current++;
        setPanning(false);
        setMarquee(null);
        hostRef.current?.setPointerCapture?.(e.pointerId);
        e.stopPropagation();
        e.preventDefault();
        return;
      }
    }
    // While a gesture runs, another pointer on the canvas starts nothing (review 1z W13). The same pointer pressing
    // again means its release was lost: close that gesture first.
    const live = drag.current;
    if (live && onCanvas) {
      if (!owns(live, e.pointerId)) {
        e.stopPropagation();
        e.preventDefault();
        return;
      }
      endGesture();
    }
    if (!(e.button === 1 || (e.button === 0 && spaceRef.current))) return;
    if (!onCanvas) return;
    e.stopPropagation();
    e.preventDefault();
    startPan(e);
  };
  /** Empty canvas: a mouse or pen drag draws a marquee (Shift adds to the selection); a finger pans. */
  const onBackgroundDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (e.button === 0 && e.pointerType !== "touch") {
      // No native text selection while the marquee is drawn; the canvas still takes focus for its keys.
      e.preventDefault();
      hostRef.current?.focus({ preventScroll: true });
      const base = e.shiftKey || selecting ? sel : [];
      setSelected(base);
      drag.current = { kind: "marquee", pointerId: e.pointerId, x: e.clientX, y: e.clientY, base };
      hostRef.current?.setPointerCapture?.(e.pointerId);
      return;
    }
    if (!selecting) setSelected([]);
    startPan(e);
  };
  const onNodeDown = useCallback(
    (e: ReactPointerEvent, id: string) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      e.stopPropagation();
      // Controls inside a sheet keep their own pointer handling (no select, no drag, no background pan).
      if (target.closest("button, input, textarea, select, a, [contenteditable=true]") && target !== e.currentTarget) return;
      saveCardField(hostRef.current);
      // The save was refused because a peer locked the text being edited: the editor keeps its draft and the focus,
      // and this press starts nothing (Astra review 2026-12-15, BLOCK 1). With nothing typed the edit just closes.
      const edited = editingId && editingId !== id ? maker.byId.get(editingId) : undefined;
      const editor = edited ? hostRef.current?.querySelector<HTMLTextAreaElement>(`[data-testid="maker-text-editor-${editingId}"]`) : null;
      if (edited?.type === "text" && edited.locked && editor && editor.value !== edited.text) {
        editor.focus();
        return;
      }
      if (selecting) {
        setSelected(sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id]);
        return;
      }
      // N11: a plain press on an unselected card while one frame shows its drop rows (the site plan) holds that frame
      // in the Inspector until the gesture ends, so a release can land on a section. The selection itself moves as ever.
      const source = byId.get(id) ?? maker.byId.get(id);
      const card = source?.type === "item" || source?.type === "layer" ? source : null;
      pressedNode.current = source?.id ?? null;
      const plain = !e.shiftKey && !e.metaKey && !e.ctrlKey;
      // A full-bleed layer can cover the whole frame. Keep its selected frame for a drag,
      // but let a click pick the pressed layer on release, as for members of a multi-selection.
      const dragFrame = plain && selectedMaker?.type === "frame" && !selectedMaker.locked &&
        (selectedMaker.makeType === "motion" || selectedMaker.makeType === "ad") &&
        source?.parentId === selectedMaker.id && !source.locked;
      const next = e.shiftKey ? (sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id]) : dragFrame || sel.includes(id) ? sel : [id];
      const keep = plain && !sel.includes(id) && !!card && !card.locked && sel.length === 1 && maker.byId.get(sel[0]!)?.type === "frame" && dropRowsShown() ? sel : undefined;
      setSelected(next);
      // A finger on a pinned panel body that scrolls scrolls it (touch-pan-y); it selects the panel but does not drag it.
      const scroller = e.pointerType === "touch" ? target.closest<HTMLElement>("[data-panel-scroll]") : null;
      if (scroller && scroller.scrollHeight > scroller.clientHeight) return;
      // A press that starts on a locked node moves nothing, whatever else is selected (review B5).
      const pressed = byId.get(id) ?? maker.byId.get(id) ?? floatById.get(id);
      const clicked = dragFrame || (!e.shiftKey && sel.includes(id) && sel.length > 1) ? id : null;
      if (pressed?.locked) {
        const name = ("name" in pressed && pressed.name) || "This node";
        drag.current = { kind: "locked", pointerId: e.pointerId, x: e.clientX, y: e.clientY, name, told: false, clicked, moved: false };
        hostRef.current?.setPointerCapture?.(e.pointerId);
        return;
      }
      const movable = movableOf(next);
      // One frame layer moving alone snaps to its frame and siblings (Alt turns snapping off).
      const lone = movable.length === 1 ? maker.byId.get(movable[0]!) : undefined;
      const loneFrame = lone && lone.type !== "frame" ? maker.byId.get(lone.parentId) : undefined;
      const snap = lone && loneFrame?.type === "frame" ? { id: lone.id, start: frameLocalBox(loneFrame, lone) } : undefined;
      if (editingId && editingId !== id) setEditingId(null);
      const frames = !!doc && !!membershipNodes(doc, movable);
      const g = doc ? beginMoveGesture(doc, undo, LOCAL, [doc.getMap("artboards"), doc.getMap("sections")]) : { end: beginGesture(undo), takeBack: () => {} };
      ownerGen.current++;
      drag.current = { kind: "move", pointerId: e.pointerId, x: e.clientX, y: e.clientY, ids: movable, clicked, moved: false, snap, frames, end: g.end, takeBack: g.takeBack, x0: e.clientX, y0: e.clientY, z0: vpRef.current.zoom, raw0: { x: 0, y: 0 }, alt: e.altKey, on: false, applied: { x: 0, y: 0 }, hold: keep };
      // Freeze the outlines before auto-fit follows the drag. Native children use frame membership.
      if (groups.length && movable.some((id) => !maker.byId.has(id) || maker.byId.get(id)?.type === "frame")) drag.current.groups = groups;
      if (keep) setHold(keep);
      watchPeers(drag.current);
      hostRef.current?.setPointerCapture?.(e.pointerId);
    },
    [byId, doc, dropRowsShown, editingId, maker, movableOf, floatById, sel, selectedMaker, undo, groups, selecting],
  );
  /**
   * A peer's edit to the canvas while a move or resize is held (verify BLOCK 1): the guides may no longer touch what
   * moved, or what it snapped to, so they go at once and the rest of the gesture runs raw (no snap, no guide). Writes
   * nothing. This tab's own writes (the gesture, undo) are local transactions and do not count. The watch ends with
   * the gesture: `end` runs at every gesture end and at the doc swap.
   */
  function watchPeers(d: Extract<Drag, { kind: "move" | "resize" | "group" }>) {
    if (!doc) return;
    const maps = [doc.getMap("artboards"), doc.getMap("sections")];
    // A resize writes whole boxes from the press: when a peer moves, resizes or removes what it resizes (or a layer's
    // frame), it is stale and writes nothing more until a fresh press (canvas audit B03). A move writes offsets.
    const mine = new Set(d.kind === "resize" ? [d.id] : d.kind === "group" ? d.boxes.map((m) => m.id) : []);
    for (const id of [...mine]) {
      const m = maker.byId.get(id);
      if (m && m.type !== "frame") mine.add(m.parentId);
    }
    const onChange = (events: Y.YEvent<Y.AbstractType<unknown>>[], tr: Y.Transaction) => {
      if (tr.local) return;
      if (!d.peer) {
        d.peer = true;
        showGuides([]);
      }
      if (d.kind !== "move" && !d.stale && events.some((e) => changesBox(e, mine))) {
        d.stale = true;
        // Once per gesture: the handles stop following the pointer, and the user is told why (canvas audit B03 review).
        setError(STALE_NOTICE);
      }
    };
    maps.forEach((m) => m.observeDeep(onChange));
    const end = d.end;
    d.end = () => {
      maps.forEach((m) => m.unobserveDeep(onChange));
      end();
    };
  }
  /** One undo step for a resize; its take-back is for Escape only (a lost pointer keeps the resize, as before). */
  function resizeGesture() {
    return doc ? beginMoveGesture(doc, undo, LOCAL, [doc.getMap("artboards"), doc.getMap("sections")]) : { end: beginGesture(undo), takeBack: () => {} };
  }
  /** Snapping for this drag: the toggle, inverted while Alt is held (N5). */
  const snapping = (altKey: boolean) => snapActive(snapOn, altKey);
  /**
   * What a box moving or resizing snaps to (N5): inside `frameId` the frame and its visible layers; on the open canvas
   * the visible top-level cards, frames and pinned panels that reach into the view (nearTargets bounds the search).
   * Never the moving nodes or anything they carry.
   */
  const snapTargets = (moving: readonly string[], frameId: string | null): SnapBox[] => {
    const skip = new Set(moving);
    const shown = (n: { visible?: boolean }) => n.visible !== false;
    if (frameId) {
      const f = maker.byId.get(frameId);
      if (f?.type !== "frame") return [];
      return [worldBox(f), ...(maker.children.get(frameId) ?? []).filter((k) => !skip.has(k.id) && shown(k)).map(worldBox)];
    }
    // Exploded parts move with their card (moveBy carries children).
    for (let grew = true; grew; ) {
      grew = false;
      for (const n of nodes)
        if (n.parentId && skip.has(n.parentId) && !skip.has(n.id)) {
          skip.add(n.id);
          grew = true;
        }
    }
    const all = [...nodes, ...maker.frames, ...floats].filter((n) => !skip.has(n.id) && shown(n as { visible?: boolean })).map(worldBox);
    return nearTargets(all, visibleWorldRect(vpRef.current, size), snapThreshold(vpRef.current.zoom));
  };
  /** Frame-layer handles (FrameLayer) pass no handle: they are south-east corners. */
  const onResizeDown = useCallback(
    (e: ReactPointerEvent, id: string, handle: Handle = "se") => {
      e.stopPropagation();
      const n = byId.get(id) ?? maker.byId.get(id) ?? floatById.get(id);
      if (!n || n.locked) return;
      saveCardField(hostRef.current);
      const g = resizeGesture();
      ownerGen.current++;
      drag.current = { kind: "resize", pointerId: e.pointerId, x: e.clientX, y: e.clientY, id, handle, box: boxOf(n), end: g.end, takeBack: g.takeBack };
      watchPeers(drag.current);
      hostRef.current?.setPointerCapture?.(e.pointerId);
    },
    [byId, doc, maker, floatById, undo], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const onGroupResizeDown = (e: ReactPointerEvent, handle: Handle) => {
    e.stopPropagation();
    if (!group) return;
    saveCardField(hostRef.current);
    const g = resizeGesture();
    ownerGen.current++;
    drag.current = { kind: "group", pointerId: e.pointerId, x: e.clientX, y: e.clientY, handle, bounds: group.bounds, boxes: group.members, allMedia: group.allMedia, end: g.end, takeBack: g.takeBack };
    watchPeers(drag.current);
    hostRef.current?.setPointerCapture?.(e.pointerId);
  };
  const resizeMembersBy = (members: { id: string; box: Box }[], handle: Handle, dx: number, dy: number, lock: boolean) => {
    if (!doc) return;
    const boxes = members.length === 1
      ? [resizeBox(members[0]!.box, handle, dx, dy, { lock })]
      : resizeGroup(members.map((m) => m.box), handle, dx, dy, { lock });
    doc.transact(() => {
      members.forEach((m, i) => setBounds(doc, m.id, boundsFromBox(boxes[i]!), LOCAL));
    }, LOCAL);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    if (touches.current.has(e.pointerId)) touches.current.set(e.pointerId, hostPoint(e));
    const d = drag.current;
    if (d && !owns(d, e.pointerId)) return;
    if (d?.kind === "pinch") {
      const a1 = touches.current.get(d.a);
      const b1 = touches.current.get(d.b);
      if (a1 && b1) setVp(pinchViewport(d.vp, d.a0, d.b0, a1, b1));
      return;
    }
    if (!d || !doc || doc.isDestroyed) return;
    const z = vpRef.current.zoom;
    if (d.kind === "pan") {
      setVp({ ...d.vp, x: d.vp.x + e.clientX - d.x, y: d.vp.y + e.clientY - d.y });
    } else if (d.kind === "marquee") {
      const r = hostRef.current?.getBoundingClientRect();
      const ox = r?.left ?? 0;
      const oy = r?.top ?? 0;
      const box = rectFrom({ x: d.x - ox, y: d.y - oy }, { x: e.clientX - ox, y: e.clientY - oy });
      setMarquee(box);
      const v = vpRef.current;
      const a = screenToWorld(v, { x: box.left, y: box.top });
      const b = screenToWorld(v, { x: box.right, y: box.bottom });
      // Top-level things only: items, frames and pinned panels (a frame's layers are picked inside it).
      const hits = marqueeHits({ left: a.x, top: a.y, right: b.x, bottom: b.y }, [...nodes, ...maker.frames, ...floats]);
      setSelected(unionIds(d.base, hits));
    } else if (d.kind === "move") {
      if (!d.settling) {
        moveTo(d, e.clientX, e.clientY, e.altKey);
        if (panelFrame && d.moved && !d.noDrop && d.ids.some((id) => {
          const n = byId.get(id) ?? maker.byId.get(id);
          return n && !n.locked && (n.type === "layer" || (n.type === "item" && !n.genJobId));
        })) itemDragOver(hostRef.current, e.nativeEvent);
      }
    } else if (d.kind === "locked") {
      if (e.clientX === d.x && e.clientY === d.y) return;
      d.moved = true;
      if (!d.told) setError(`Move: ${d.name} is locked; unlock it to move it`);
      d.told = true;
    } else if (d.kind === "resize") {
      resizeTo(d, e.clientX, e.clientY, e.shiftKey, e.altKey);
    } else if (!d.stale) {
      // The group's bounds resize like one box; every member scales inside them by the same factors, stopping where
      // the smallest member reaches the smallest edge (review 1z W11), all in one transaction. A corner drag on media
      // only keeps the ratio unless Shift is held (design/1d WARN 12).
      const lock = groupLocksRatio(d.handle, d.allMedia, e.shiftKey);
      runHeld("Resize", () => resizeMembersBy(d.boxes, d.handle, (e.clientX - d.x) / z, (e.clientY - d.y) / z, lock));
    }
  };
  /** Carry a resize to the client point: from the drag-start box, in one transaction; setBounds moves only this node. */
  function resizeTo(d: Extract<Drag, { kind: "resize" }>, clientX: number, clientY: number, shiftKey: boolean, altKey: boolean) {
    if (!doc || doc.isDestroyed || d.stale) return;
    const on = !d.peer && snapping(altKey);
    const l = d.last;
    if (l && l.x === clientX && l.y === clientY && l.shift === shiftKey && l.on === on) return;
    d.last = { x: clientX, y: clientY, shift: shiftKey, alt: altKey, on };
    const z = vpRef.current.zoom;
    const dx = (clientX - d.x) / z;
    const dy = (clientY - d.y) / z;
    let b = resizeBox(d.box, d.handle, dx, dy, { lock: shiftKey });
    if (on) {
      // A layer snaps inside its frame; a card, frame or panel to its open-canvas neighbours (N5), never past the
      // largest edge the node may have (review BLOCK 4).
      const m = maker.byId.get(d.id);
      const max = m?.type === "frame" ? FRAME_EDGE_MAX : WORLD_LIMIT;
      const s = snapResize({ left: d.box.x, top: d.box.y, width: d.box.w, height: d.box.h }, d.handle, dx, dy, snapTargets([d.id], m && m.type !== "frame" ? m.parentId : null), z, shiftKey, max);
      b = { x: s.box.left, y: s.box.top, w: s.box.width, h: s.box.height };
      showGuides(s.guides);
    } else showGuides([]);
    runHeld("Resize", () => setBounds(doc, d.id, boundsFromBox(b), LOCAL));
  }
  /** The moving nodes' bounds as the document has them now: a peer may have moved, resized, deleted or locked one (review BLOCK 1). */
  const currentBox = (ids: readonly string[]): SnapBox | null => {
    if (!doc) return null;
    const boxes: SnapBox[] = [];
    for (const id of ids) {
      const n = (doc.getMap("artboards").get(id) ?? doc.getMap("sections").get(id)) as Y.Map<unknown> | undefined;
      if (n && !n.get("locked")) boxes.push(worldBox(n.toJSON() as { left: number; top: number; width: number; height: number }));
    }
    return unionBox(boxes);
  };
  /** Carry a move to the client point (pointermove, and pointerup with its own final delta; review W1). */
  function moveTo(d: Extract<Drag, { kind: "move" }>, clientX: number, clientY: number, altKey: boolean) {
    if (!doc || doc.isDestroyed) return;
    // Capture keeps delivering points outside the window. Keep d.x/y at the last point on the canvas.
    const bounds = hostBoundsAt(clientX, clientY);
    if (!bounds) return;
    const on = !d.peer && snapping(altKey);
    d.alt = altKey;
    // No motion: nothing, unless snapping turned on or off during a drag (a click stays a click; review BLOCK 5).
    if (clientX === d.x && clientY === d.y && (!d.moved || on === d.on)) return;
    d.on = on;
    // A zoom since the last move: the offset so far is kept and the rest runs at the new zoom (review BLOCK 2).
    const z = vpRef.current.zoom;
    if (z !== d.z0) {
      d.raw0 = { x: d.raw0.x + (d.x - d.x0) / d.z0, y: d.raw0.y + (d.y - d.y0) / d.z0 };
      d.x0 = d.x;
      d.y0 = d.y;
      d.z0 = z;
    }
    const total = { x: d.raw0.x + (clientX - d.x0) / z, y: d.raw0.y + (clientY - d.y0) / z };
    const t = d.frames || d.groups ? releaseTarget(clientX, clientY, bounds) : null;
    if (d.groups) setGroupTarget(t && !t.frameId ? groupAt(d.groups, t.at) : null);
    // The frame this move would join on release (N4); planned from the pointer, not from where the nodes are.
    const next = d.frames && t ? moveTargetFor(doc, d.ids, t.at, t.frameId, (id) => queryClient.getQueryData<StashItem | null>(itemQueryKey(id))) : null;
    const lone = d.snap ? maker.byId.get(d.snap.id) : undefined;
    const frame = lone && lone.type !== "frame" ? maker.byId.get(lone.parentId) : undefined;
    const inFrame = (f: { left: number; top: number; width: number; height: number }) => !t || (Math.abs(t.at.x - f.left) <= f.width / 2 && Math.abs(t.at.y - f.top) <= f.height / 2);
    // After a peer's edit the lone layer takes the offset path: its whole box from the press would undo the peer's
    // move (canvas audit B03).
    if (d.snap && !d.peer && lone && frame?.type === "frame" && inFrame(frame)) {
      // From the drag-start box, so snapping never drifts; the guides show what it snapped to.
      const s = d.snap;
      const raw = { ...s.start, left: s.start.left + total.x, top: s.start.top + total.y };
      const others = (maker.children.get(frame.id) ?? []).filter((k) => k.id !== lone.id && k.visible !== false).map((k) => frameLocalBox(frame, k));
      const snapped = !on ? { box: raw, guides: [] } : snapBox(raw, { left: 0, top: 0, width: frame.width, height: frame.height }, others, z);
      const b = snapped.box;
      runHeld("Move", () => setBounds(doc, lone.id, toWorld(frame, b.left, b.top, b.width, b.height), LOCAL));
      d.applied = { x: b.left - s.start.left, y: b.top - s.start.top };
      const fx = frame.left - frame.width / 2;
      const fy = frame.top - frame.height / 2;
      showGuides(snapped.guides.map((g) => ({ axis: g.axis, at: g.at + (g.axis === "x" ? fx : fy) })));
    } else {
      // Snapped as one box (N5): into the frame it would join, inside the frame its layers stay in, or to the open
      // canvas. A layer leaving its frame snaps to where it is going. The box is where the nodes are now, moved by the
      // pointer's offset not yet written, so the guides touch the real geometry after a peer's edit (review BLOCK 1).
      let mx = total.x - d.applied.x;
      let my = total.y - d.applied.y;
      let lines: Guide[] = [];
      const cur = on ? currentBox(d.ids) : null;
      if (cur) {
        const parents = new Set(d.ids.map((id) => maker.byId.get(id)).map((m) => (m && m.type !== "frame" ? m.parentId : null)));
        const own = parents.size === 1 ? maker.byId.get([...parents][0] ?? "") : undefined;
        const ctx = next ?? (own?.type === "frame" && t && inFrame(own) ? own.id : null);
        const r = snapMove({ ...cur, left: cur.left + mx, top: cur.top + my }, snapTargets(d.ids, ctx), z);
        mx = r.box.left - cur.left;
        my = r.box.top - cur.top;
        lines = r.guides;
      }
      if (mx || my) runHeld("Move", () => ops.moveNodes(doc, d.ids, mx, my, LOCAL));
      d.applied = { x: d.applied.x + mx, y: d.applied.y + my };
      showGuides(lines);
    }
    d.moved = true;
    d.x = clientX;
    d.y = clientY;
    if (!d.frames) return;
    setMoveTarget((cur) => (cur === next ? cur : next));
    const out = t ? layersOutside(doc, d.ids, t.at) : [];
    setDragOut((cur) => (cur.join() === out.join() ? cur : out));
  }
  /** Caught before anything inside can stop it, so a lifted finger never lingers as half of a pinch. */
  const onTouchEndCapture = (e: ReactPointerEvent) => {
    touches.current.delete(e.pointerId);
  };
  /**
   * The one place a gesture ends (up, cancel, lost capture, a pinch taking over): the undo step always closes. A move
   * that does not end in a settled release (`keep`) is taken back whole: the keys it wrote get their start values
   * back, so nothing moved and no step is left (review W2; no undo on the live document, BLOCK 4).
   */
  function endGesture(keep = false) {
    const d = drag.current;
    drag.current = null;
    // A gesture on a doc that went (destroyed, or swapped out before this render caught up) writes nothing (BLOCK 6).
    if (d?.kind === "move" && !keep && live()) {
      // Not run(): that clears the message, and a refused move must keep its reason on screen.
      try {
        d.takeBack();
      } catch (err) {
        setError(`Move: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (d && "end" in d) d.end();
    if (d?.kind === "move" && d.hold) setHold(null);
    if (ownsCapture(d)) ownerGen.current++;
    // File drops held for this gesture: after it, and after a pinch that takes over in the same event.
    if (held.current.length) queueMicrotask(() => drainDropsRef.current());
    setDragOut((cur) => (cur.length ? [] : cur));
    setPanning(false);
    setMarquee(null);
    setGroupTarget(null);
    showGuides([]);
    setMoveTarget(null);
  }
  const live = () => !!doc && !doc.isDestroyed && docRef.current === doc;
  /** Escape: a move, resize or group resize goes back to its start values and leaves no step (N5); false when none runs. */
  cancelRef.current = () => {
    const d = drag.current;
    if (!d || !(d.kind === "move" || d.kind === "resize" || d.kind === "group")) return false;
    if (d.kind !== "move" && live()) {
      try {
        d.takeBack();
      } catch (err) {
        setError(`Resize: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    endGesture(false);
    if (hostRef.current?.hasPointerCapture?.(d.pointerId)) hostRef.current.releasePointerCapture(d.pointerId);
    return true;
  };
  /**
   * A held move, resize, group resize or pinch owns the open undo step: a discrete write now would join it, and its
   * Escape would leave that write with no undo step (canvas audit B01). A move press that has not moved yet has written
   * nothing: it ends here, so the write gets its own step.
   */
  /**
   * A Delete refused during a held move also calls off its hand-over to a site plan section (N11a decision; canvas
   * audit B01 review): that write is outside canvas Undo, and Delete during the hold has always kept it from happening.
   * The release over a section then puts the cards back, as Escape does.
   */
  noDropRef.current = () => {
    if (drag.current?.kind === "move") drag.current.noDrop = true;
  };
  heldRef.current = () => {
    const d = drag.current;
    if (d?.kind === "move" && !d.moved && !d.settling) {
      endGesture(true);
      if (hostRef.current?.hasPointerCapture?.(d.pointerId)) hostRef.current.releasePointerCapture(d.pointerId);
      return false;
    }
    return ownsCapture(d);
  };
  resnapRef.current = (alt) => {
    const d = drag.current;
    if (d?.kind === "move" && d.moved && !d.settling) moveTo(d, d.x, d.y, alt ?? d.alt);
    else if (d?.kind === "resize" && d.last) resizeTo(d, d.last.x, d.last.y, d.last.shift, alt ?? d.last.alt);
  };
  /** pointerup, pointercancel and lostpointercapture: only the pointer that owns the gesture ends it. */
  const onPointerEnd = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || !owns(d, e.pointerId)) return;
    // The doc went before this render caught up: the doc-change cleanup above ends the gesture, writing nothing.
    if (doc?.isDestroyed) return;
    // Captures are set on the host; a lostpointercapture bubbling up from a node is that node's implicit (touch)
    // capture moving to the host, not the end of the gesture.
    if (e.type === "lostpointercapture" && e.target !== e.currentTarget) return;
    // A released move waiting for its items ends when they come (or the next press takes it back).
    if (d.kind === "move" && d.settling) return;
    if (e.type === "pointerup" && (d.kind === "move" || d.kind === "locked") && d.clicked && !d.moved) setSelected([d.clicked]);
    // A move that ends on release takes the release point's own delta, then settles frame membership at that point
    // inside the same gesture, so it is one undo step (N4; review W1). A refused drop still goes back whole.
    if (e.type === "pointerup" && d.kind === "move" && d.moved && doc) {
      moveTo(d, e.clientX, e.clientY, e.altKey);
      // The guides go at release, not when the frame membership settles (review BLOCK 5).
      showGuides([]);
      return releaseMove(d, e.clientX, e.clientY);
    }
    // The release may carry the final delta. A click without a move still writes nothing.
    if (e.type === "pointerup" && d.kind === "resize" && d.last &&
      (e.clientX !== d.last.x || e.clientY !== d.last.y || (!d.peer && snapping(e.altKey) !== d.last.on))) {
      resizeTo(d, e.clientX, e.clientY, e.shiftKey, e.altKey);
    }
    endGesture(e.type === "pointerup");
  };

  const editingLayer = editor && maker.byId.get(editor.id);
  const editingNode = editor && (byId.get(editor.id) ?? (editingLayer?.type === "layer" ? editingLayer : undefined));
  useEffect(() => {
    if (editor && !editingNode) setEditor(null);
    if (renaming && !groups.some((g) => g.id === renaming && !g.locked)) setRenaming(null);
  }, [editor, editingNode, renaming, groups]);
  const editFrameText = (id: string) => {
    if (refuseHeld("Text")) return;
    setSelected([id]);
    setEditingId(id);
  };
  const openReference = (id: string, replacing = false) => {
    if (refuseHeld("Reference")) return;
    setSelecting(false);
    setSelected([id]);
    setEditor({ id, replacing });
  };
  const closeReference = () => {
    setEditor(null);
    hostRef.current?.focus({ preventScroll: true });
  };
  const startTitle = (g: GroupInfo) => {
    setRenaming(g.id);
    setVp((v) => titleInView(v, size, g, leftW));
  };
  const makeGroup = () => {
    if (!doc || !sel.length || refuseHeld("Group")) return;
    run("Group", () => {
      // An exploded item takes its attached parts with it. They cannot become direct members.
      const members = sel.filter((id) => !selSet.has(byId.get(id)?.parentId ?? ""));
      const id = groupNodes(doc, members, undefined, LOCAL);
      setSelecting(false);
      setSelected([]);
      startTitle(listGroups(doc).find((g) => g.id === id)!);
    });
  };
  // ---------- keys ----------
  const onKeyDown = (e: React.KeyboardEvent) => {
    // The sidebar sheet covers the canvas: host keys (Delete, arrows, Escape) do not reach what it hides (fix 2, R5).
    if (!doc || sidebarSheet) return;
    const t = e.target as HTMLElement;
    const mod = e.metaKey || e.ctrlKey;
    // Cmd+Z inside the inspector and its maker panels undoes the canvas (integrator 3x, request e), except in a text
    // field, which keeps its own undo. A slider, select or button has no undo of its own, so the canvas takes it.
    const canvasUndo = mod && e.key.toLowerCase() === "z" && !!t.closest("[data-canvas-undo]") && !t.closest(TEXT_ENTRY);
    // Text fields and other controls keep their own keys.
    if (!canvasUndo && t.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return;
    // Panels marked as a hotkey boundary own their keys, as they own the wheel (audit 2026-12-09).
    if (!canvasUndo && t !== e.currentTarget && t.closest("[data-hotkey-boundary]")) return;
    const onControl = !!t.closest("button, a[href], [role=button], [role=menuitem], [role=option], [role=radio], [role=tab]");
    const navKey = e.key === "Delete" || e.key === "Backspace" || e.key === "Enter" || e.key === " " || e.key.startsWith("Arrow");
    const resizeKey = e.key.startsWith("Arrow") && !!t.closest('button[data-handle="se"]');
    if (onControl && navKey && !resizeKey) return;
    // The arrange and lock keys act in the canvas, not in a field or a hotkey boundary panel (N2a review B3). Unlike
    // Delete and the nudge keys they also act with focus on a canvas control (a resize handle after a resize, a toolbar
    // button after a click): a button has no use for them, and Cmd+[ must not reach the browser as Back.
    if (arrangeKey(e.nativeEvent)) return;
    // A held move, resize or pinch owns the open undo step: Delete, Duplicate and the nudge keys (and Undo, in stepUndo)
    // write nothing until it ends, or its Escape would leave their writes with no undo step (canvas audit B01). Each
    // says so once: a held key's repeats add nothing.
    const held = (what: string) => {
      if (!heldRef.current()) return false;
      if (!e.repeat) setError(`${what} ${HELD_NOTICE}`);
      if (what === "Delete") noDropRef.current();
      return true;
    };
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "g" && sel.length) {
      e.preventDefault();
      if (!e.repeat) makeGroup();
    } else if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      // A site preview taking input (S2b Interact) owns undo; the canvas does not undo under it.
      if (isInteracting()) return;
      if (held(e.shiftKey ? "Redo" : "Undo")) return;
      stepUndo(e.shiftKey ? "redo" : "undo");
      // Undo can remove the panel that had focus; keep focus in the host so the next Cmd+Shift+Z still lands here.
      if (canvasUndo) requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) hostRef.current?.focus();
      });
    } else if ((e.key === "Delete" || e.key === "Backspace") && sel.length) {
      e.preventDefault();
      if (held("Delete")) return;
      deleteSelection();
      // The focused node is gone: keep focus on the host so Cmd+Z still reaches this handler (audit QA 2026-12-08).
      hostRef.current?.focus();
    } else if (mod && e.key.toLowerCase() === "d" && sel.length) {
      e.preventDefault();
      if (held("Duplicate")) return;
      run("Duplicate", () => setSelected(duplicate(doc, sel, LOCAL)));
    } else if (e.key === "Escape") {
      setSelecting(false);
      setSelected([]);
    } else if (sel.length && e.key.startsWith("Arrow")) {
      e.preventDefault();
      // Not while a locked node is pressed: that press moves nothing, by pointer or by key (review WARN 1).
      if (drag.current?.kind === "locked" || held(resizeKey ? "Resize" : "Move")) return;
      const step = (e.shiftKey ? 50 : 10) / vp.zoom;
      const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
      const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
      // Each press starts its own step; a held key's repeats join it however late the first repeat comes, until keyup
      // or focus loss (one nudge run, one undo; W05, C2 review WARN 7). Every other action starts a new step.
      if (!e.repeat) capture.current = null;
      try {
        if (resizeKey) captured("resize", () => resizeMembersBy(resizeMembers, "se", dx, dy, !!group?.allMedia));
        else captured("arrow", () => ops.moveNodes(doc, movableOf(sel), dx, dy, LOCAL));
        setError(null);
      } catch (err) {
        setError(`${resizeKey ? "Resize" : "Move"}: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (!mod && !e.shiftKey && !e.altKey && !e.repeat && !e.nativeEvent.isComposing && e.keyCode !== 229 && e.key.toLowerCase() === SNAP_KEY) {
      e.preventDefault();
      toggleSnap();
    } else if (!mod && !e.shiftKey && !e.altKey && !e.repeat && !sheetOpen && e.key.toLowerCase() === AGENT_DOCK_KEY) {
      // Agent dock seam (wave 0): does nothing until the dock subscribes (library/hotkeys.ts onOpenAgentDock).
      if (openAgentDock()) e.preventDefault();
    } else if (e.key === "Enter" && t.dataset.testid?.startsWith("canvas-node-")) {
      const id = t.dataset.testid.slice("canvas-node-".length);
      if (e.shiftKey || selecting) setSelected(selSet.has(id) ? sel.filter((s) => s !== id) : [...sel, id]);
      else if (one?.id === id) openReference(id);
      else setSelected([id]);
    } else if (e.key === "Enter" && /^maker-(node|frame)-[^-]/.test(t.dataset.testid ?? "") && t.getAttribute("role") === "group") {
      // Enter selects a focused frame or layer; on a selected text layer it starts editing.
      e.preventDefault();
      const id = t.dataset.testid!.replace(/^maker-(node|frame)-/, "");
      const m = maker.byId.get(id);
      if (m?.type === "layer" && reference?.id === id) openReference(id);
      else if (m?.type === "text" && sel.length === 1 && sel[0] === id && !m.locked) {
        // Not while a held gesture owns the undo step: its draft could not be saved (C2 review BLOCK 2).
        if (!refuseHeld("Text")) setEditingId(id);
      } else setSelected([id]);
    }
  };

  // ---------- drop into a frame (layer drop mode): fetch the full items, then one transaction of layers ----------
  const dropInFrame = useCallback(
    async (list: readonly ItemSummary[], frameId: string, at: { x: number; y: number }) => {
      const d = docRef.current;
      if (!d) return;
      if (!onlineManager.isOnline()) return setError(`Drop into frame: ${OFFLINE_NOTICE}`);
      try {
        // Read fresh, not from the cache: a cached item may be gone since (canvas audit B02).
        const read = await fetchItems(list.map((s) => s.id));
        const items = list.map((s) => read.get(s.id) ?? null);
        // The host may show another canvas now (then nothing is said: the message line is that canvas's), or the
        // frame may be gone or locked meanwhile.
        if (docRef.current !== d || d.isDestroyed) return;
        // A drag held meanwhile owns the undo step; the layers would join it (canvas audit B01).
        if (heldRef.current()) return setError(`Drop into frame ${HELD_NOTICE}`);
        const frame = getFrame(d, frameId);
        if (frame?.locked) return setError("Drop into frame: the frame is locked");
        const found = items.filter((i): i is StashItem => !!i);
        // A frame deleted since the drop (by a peer, during the read): the items land loose at the drop point, as a
        // desktop file drop's do, and the notice says so (canvas audit W06). Before, the drop vanished with no word.
        const end = beginGesture(undo);
        let r: { ids: string[]; skipped: string[] };
        try {
          if (frame) {
            const into = dropIntoFrame(d, frameId, found, at);
            r = { ids: into.ids, skipped: into.skipped.map((x) => `${x.title}: ${x.reason}`) };
          } else r = placeDropped(d, found, { at, frameId: null });
        } finally {
          end();
        }
        if (r.ids.length) setSelected(r.ids);
        const problems = [...(!frame && found.length ? ["the frame was deleted, so the items were placed on the canvas"] : []), ...r.skipped];
        const gone = list.filter((s, i) => !items[i]);
        if (gone.length) problems.push(`${gone.map((s) => s.title || "Untitled").join(", ")} ${gone.length === 1 ? "is" : "are"} no longer in the library`);
        setError(problems.length ? `Drop into frame: ${problems.join("; ")}` : null);
      } catch (e) {
        if (docRef.current === d) setError(`Drop into frame: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [fetchItems, undo],
  );
  /** The unlocked frame under a client point with the world point, a spot beside a page view under it, or null. */
  const frameUnder = useCallback((clientX: number, clientY: number) => {
    const host = hostRef.current;
    const d = docRef.current;
    if (!host || !d) return null;
    const r = host.getBoundingClientRect();
    const at = screenToWorld(vpRef.current, { x: clientX - r.left, y: clientY - r.top });
    return frameDropTarget(d, at);
  }, []);

  const hostBoundsAt = (x: number, y: number) => {
    const r = hostRef.current?.getBoundingClientRect();
    return r && x >= r.left && x < r.right && y >= r.top && y < r.bottom ? r : null;
  };
  /**
   * Where a move released at a client point lands (N4): the world point, and the frame under it that takes layers
   * (the tray drop rule: frameAt, so locked and hidden frames and page views take nothing). Over the tray, toolbar or
   * a panel nothing is under it; null off the canvas.
   */
  const releaseTarget = (clientX: number, clientY: number, r = hostBoundsAt(clientX, clientY)) => {
    if (!r) return null;
    const at = screenToWorld(vpRef.current, { x: clientX - r.left, y: clientY - r.top });
    const under = typeof document.elementFromPoint === "function" ? document.elementFromPoint(clientX, clientY) : null;
    if (under?.closest('[data-testid="canvas-tray"], [data-testid="canvas-rail"], [data-hotkey-boundary]')) return { at, frameId: null };
    const hit = frameUnder(clientX, clientY);
    return { at, frameId: hit && "frame" in hit ? hit.frame.id : null };
  };
  /**
   * Settle at the last in-host point. Only the actual release can hand items to a maker control. A move that turns a card into a layer or a
   * layer into a card first reads its library items from the server (review BLOCK 3: a cached item may be gone, and a
   * layer whose item never loaded can still leave on the first try); the gesture stays open meanwhile, and a press
   * before they come takes the move back.
   */
  const releaseMove = (d: Extract<Drag, { kind: "move" }>, clientX: number, clientY: number) => {
    const t = releaseTarget(d.x, d.y);
    if (!doc || !t) return endGesture(false);
    if (handOver(d, clientX, clientY)) return;
    if (!d.frames) return endGesture(settleMove(d, t, () => undefined));
    const need = membershipItemIds(doc, d.ids, t.at, t.frameId);
    // Nothing to read: a move that keeps every node's kind, or one refused whatever its items say.
    if (!need.length) return endGesture(settleMove(d, t, (id) => queryClient.getQueryData<StashItem | null>(itemQueryKey(id))));
    d.settling = true;
    fetchItems(need).then(
      (items) => {
        if (drag.current === d && docRef.current === doc && !doc.isDestroyed) endGesture(settleMove(d, t, (id) => items.get(id)));
      },
      (err: unknown) => {
        if (drag.current !== d || docRef.current !== doc || doc.isDestroyed) return;
        setError(`Move: the library could not be read (${err instanceof Error ? err.message : String(err)})`);
        endGesture(false);
      },
    );
  };
  /**
   * N11: a move released over a maker drop target (a site plan section row) gives its cards' library items to it as a
   * tray drop does (dropOnTarget, same event and limit), and the nodes go back whole: no move, no undo step, no frame
   * membership change. Frames, non-media layers, panels and generation placeholders are not given; with no card it is a move.
   * Items not in the query cache are read first; when one is gone nothing is given and the reason shows.
   */
  const handOver = (d: Extract<Drag, { kind: "move" }>, clientX: number, clientY: number): boolean => {
    const under = typeof document.elementFromPoint === "function" ? document.elementFromPoint(clientX, clientY) : null;
    const target = under?.closest(`[${ITEM_DROP_ATTR}]`);
    if (!target || !doc) return false;
    // A Delete refused during the hold calls the hand-over off: the cards go back, as with Escape.
    if (d.noDrop) {
      endGesture(false);
      return true;
    }
    // Read now, not at the press: a peer may have locked or removed a card meanwhile (it is then left out).
    const ids = [...new Set(d.ids.flatMap((id) => {
      const n = getEntity<ItemNode | LayerNode>(doc, "artboards", id);
      return n && !n.locked && (n.type === "layer" || (n.type === "item" && !n.genJobId)) ? [n.itemId] : [];
    }))].slice(0, TRAY_DRAG_MAX);
    if (!ids.length) return false;
    endGesture(false);
    // The held frame is selected again (when it is still there), so its plan stays open for the next card.
    const back = d.hold?.filter((id) => getEntity(doc, "artboards", id));
    if (back?.length) setSelected(back);
    const known = new Map(ids.map((id) => [id, cachedSummary(queryClient, id)]));
    const give = (list: ItemSummary[]) => void dropOnTarget(target, list);
    const need = ids.filter((id) => !known.get(id));
    if (!need.length) {
      give(ids.map((id) => known.get(id)!));
      return true;
    }
    const latest = beginItemDrop(target);
    const current = () => latest() && docRef.current === doc && !doc.isDestroyed && target.isConnected;
    fetchItems(need).then(
      (items) => {
        if (!current()) return;
        const gone = need.filter((id) => !items.get(id));
        if (gone.length) return setError(`Add to section: ${gone.length} item(s) are no longer in the library`);
        give(ids.map((id) => known.get(id) ?? summaryFromItem(items.get(id)!)));
      },
      (err: unknown) => {
        if (current()) setError(`Add to section: the library could not be read (${err instanceof Error ? err.message : String(err)})`);
      },
    );
    return true;
  };
  /** Settle a released move's frame membership; false when it must go back whole (refused). */
  const settleMove = (d: Extract<Drag, { kind: "move" }>, t: { at: Pt; frameId: string | null }, itemOf: (itemId: string) => StashItem | null | undefined): boolean => {
    if (!doc) return false;
    try {
      if (d.frames) {
        const r = settleFrameMove(doc, d.ids, t.at, t.frameId, itemOf, (item) => cacheFromSummary(summaryFromItem(item)));
        setError(r.problem);
        if (r.refused) return false;
        if (undo && r.steps.length) markMembershipStep(undo, r.steps);
        // A group whose last member became a layer goes back to where the gesture began, as dropOnGroup does.
        if (d.groups && t.frameId) {
          doc.transact(() => {
            for (const g of d.groups!) {
              if (!g.autoFitEnabled || !g.memberIds.some((m) => d.ids.includes(m))) continue;
              if (doc.getMap("sections").has(g.id) && !groupMemberIds(doc, g.id).length) setBounds(doc, g.id, g.bounds, LOCAL);
            }
          }, LOCAL);
        }
      }
      if (d.groups && (!d.frames || !t.frameId)) setError(dropOnGroup(doc, d.groups, d.ids, t.at));
      return true;
    } catch (err) {
      setError(`Move: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  };

  // ---------- drag from the tray (pointer events; works with mouse, pen and sideways touch drags) ----------
  /** Drop a summary with its centre at a client point, unless the point is off the canvas or over the tray/toolbar. */
  const dropAt = useCallback(
    (list: readonly ItemSummary[], clientX: number, clientY: number) => {
      const host = hostRef.current;
      if (!host) return;
      const r = host.getBoundingClientRect();
      if (clientX < r.left || clientX >= r.right || clientY < r.top || clientY >= r.bottom) return;
      const under = typeof document.elementFromPoint === "function" ? document.elementFromPoint(clientX, clientY) : null;
      // A maker panel drop target (the site plan's sections) takes the items instead of the canvas.
      if (dropOnTarget(under, list)) return;
      if (under?.closest('[data-testid="canvas-tray"], [data-testid="canvas-rail"], [data-hotkey-boundary]')) return;
      // Over a frame the items become layers in it (layer drop mode).
      const hit = frameUnder(clientX, clientY);
      if (hit && "frame" in hit) return void dropInFrame(list, hit.frame.id, hit.at);
      // Multi-drag (tray v2): items land in a row from the drop point, TRAY_DROP_STEP world px apart. Over a page view
      // the row starts beside it (S3a-2a decision 8).
      const at = hit && "beside" in hit ? hit.beside : screenToWorld(vpRef.current, { x: clientX - r.left, y: clientY - r.top });
      void placeFresh(list, (s, i) => place(s, { x: at.x + i * TRAY_DROP_STEP, y: at.y }));
    },
    [dropInFrame, frameUnder, place, placeFresh],
  );
  const startTrayDrag = useCallback(
    (input: ItemSummary | readonly ItemSummary[], e: ReactPointerEvent) => {
      if (e.button !== 0) return;
      const list = Array.isArray(input) ? input : [input];
      if (list.length > TRAY_DRAG_MAX) return setError(`Drag up to ${TRAY_DRAG_MAX} items or use Add all in Assets.`);
      const s = list[0];
      if (!s) return;
      if (e.pointerType === "mouse") e.preventDefault(); // no text selection while dragging
      const pointerId = e.pointerId;
      const start = { x: e.clientX, y: e.clientY };
      let active = false;
      trayStop.current?.();
      const stop = () => {
        if (trayStop.current === stop) trayStop.current = null;
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("blur", stop);
        setGhost(null);
      };
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        if (!active && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 5) return;
        // A drag out of the sidebar sheet closes it as it starts, so the drop lands on the canvas (fix 2, R2).
        if (!active && sheetNow.current) hideSidebar(false);
        active = true;
        itemDragOver(hostRef.current, ev);
        const hit = frameUnder(ev.clientX, ev.clientY);
        setGhost({ s, x: ev.clientX, y: ev.clientY, frameId: hit && "frame" in hit ? hit.frame.id : null });
      };
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        stop();
        if (active) dropAt(list, ev.clientX, ev.clientY);
      };
      const onCancel = (ev: PointerEvent) => ev.pointerId === pointerId && stop();
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("blur", stop);
      trayStop.current = stop;
    },
    [dropAt, frameUnder, hideSidebar],
  );

  // ---------- files dropped from the desktop (N1a) ----------
  /** A drop's placement is held while a move, resize, group resize or pinch owns the undo capture, or an undo reads its items. */
  const dropBlocked = () => undoBusy.current || ownsCapture(drag.current);
  /** Still the canvas, doc and workspace the drop was made on: otherwise nothing is placed (the items stay in the library). */
  const dropAlive = (job: FileDropJob) => mounted.current && docRef.current === job.doc && !job.doc.isDestroyed && currentRequestScope().workspaceId === job.scope.workspaceId;
  const dropDone = (id: number) => setUploading((u) => u.filter((x) => x.id !== id));
  /**
   * Read one drop's items again (one deleted since its create is named, not placed; B1), outside the write drain so a
   * slow read holds back only its own drop. Then it waits in the drain for its write.
   */
  const readDrop = async (job: FileDropJob) => {
    if (!dropAlive(job)) return dropDone(job.id);
    const ctl = new AbortController();
    dropReads.current.add(ctl);
    const gen = ownerGen.current;
    const fresh = await recheckCreated(job.batch, (id, signal) => fetchItem(id, signal, job.scope), { signal: ctl.signal });
    dropReads.current.delete(ctl);
    if (ctl.signal.aborted || !dropAlive(job)) return dropDone(job.id);
    held.current.push({ ...job, batch: fresh, failed: [...job.failed, ...fresh.failed], readGen: gen });
    held.current.sort((a, b) => a.id - b.id);
    drainDropsRef.current();
  };
  /** Write one read drop in one undo step. */
  const writeDrop = (job: FileDropJob) => {
    dropDone(job.id);
    if (!job.batch.created.length) return setError(dropNotice(job.refused, job.failed));
    const end = beginGesture(undo);
    try {
      const r = placeDropped(job.doc, job.batch.created, job.target);
      if (r.ids.length) setSelected(r.ids);
      setError(dropNotice(job.refused, job.failed, r.skipped));
    } catch (err) {
      setError(`Drop: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      end();
    }
  };
  /**
   * The one drain for every hold (gesture, undo): each read drop is written once, unless a gesture or an undo began or
   * ended since its read started; then it is read again first (at most three times, then written with the last read:
   * the refusal recovery is the backstop).
   */
  const drainDropsRef = useRef(() => {});
  drainDropsRef.current = () => {
    while (held.current.length && !dropBlocked()) {
      const job = held.current.shift()!;
      if (!dropAlive(job)) dropDone(job.id);
      else if (job.readGen !== ownerGen.current && job.rereads < 3) void readDrop({ ...job, rereads: job.rereads + 1 });
      else writeDrop(job);
    }
  };
  const onFileDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const d = docRef.current;
    const host = hostRef.current;
    if (!d || d.isDestroyed || !host) return;
    // Read everything now: the DataTransfer is empty after this event, and the view may move before the uploads end.
    const files = droppedFiles(e.dataTransfer);
    if (!files.length) return;
    if ((e.target as Element | null)?.closest?.('[data-testid="canvas-tray"], [data-testid="canvas-rail"], [data-hotkey-boundary]')) {
      return setError("Drop: drop files on the canvas, not on a panel");
    }
    const r = host.getBoundingClientRect();
    const hit = frameUnder(e.clientX, e.clientY);
    const target: DropTarget = {
      at: hit && "frame" in hit ? hit.at : hit && "beside" in hit ? hit.beside : screenToWorld(vpRef.current, { x: e.clientX - r.left, y: e.clientY - r.top }),
      frameId: hit && "frame" in hit ? hit.frame.id : null,
    };
    const { ok, refused } = splitDroppedFiles(files);
    if (!ok.length) return setError(dropNotice(refused, []));
    const id = ++dropSeq.current;
    // Every request of this drop goes to the workspace it was dropped in (B2).
    const scope = currentRequestScope();
    setUploading((u) => [...u, { id, files: ok.length, waiting: false }]);
    void ingestFiles(ok, undefined, scope).then(({ created, names, failed }) => {
      // Another address by now: nothing more, not even a refresh (it would read the new address; B2).
      if (!mounted.current || currentRequestScope().workspaceId !== scope.workspaceId) return dropDone(id);
      // The open tray and the library lists show the new items (W1): once per drop.
      if (created.length) for (const queryKey of [["canvas-tray"], ["items"], ["facets"]]) void queryClient.invalidateQueries({ queryKey });
      if (docRef.current !== d || d.isDestroyed) return dropDone(id);
      setUploading((u) => u.map((x) => (x.id === id ? { ...x, waiting: true } : x)));
      void readDrop({ id, doc: d, batch: { created, names }, failed, refused, target, scope, readGen: ownerGen.current, rereads: 0 });
    });
  };

  // ---------- native drop (items dragged in from outside the canvas) ----------
  const onDrop = (e: React.DragEvent) => {
    const raw = e.dataTransfer.getData(STASH_ITEM_MIME);
    if (!raw) return hasFiles(e.dataTransfer) ? onFileDrop(e) : undefined;
    e.preventDefault();
    const r = hostRef.current!.getBoundingClientRect();
    run("Place", () => {
      const parsed = ItemSummarySchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw new Error("the dropped data is not a library item");
      const s = parsed.data;
      const hit = frameUnder(e.clientX, e.clientY);
      if (hit && "frame" in hit) return void dropInFrame([s], hit.frame.id, hit.at);
      const at = hit && "beside" in hit ? hit.beside : screenToWorld(vpRef.current, { x: e.clientX - r.left, y: e.clientY - r.top });
      void placeFresh([s], (f) => place(f, at));
    });
  };

  const zoomBy = (f: number) => setVp((v) => zoomAt(v, clampZoom(v.zoom * f), { x: centreX, y: centreY }));
  /** The open floating thread in canvas-host coordinates. */
  const floatingThread = () => {
    if (narrow || dockPinned || sidebarSheet) return null;
    const dock = document.querySelector<HTMLElement>('[data-testid="agent-dock"][data-dock-view="thread"]:not([data-pinned])');
    const panel = dock?.querySelector('[data-testid="agent-panel"]')?.getBoundingClientRect();
    const host = hostRef.current?.getBoundingClientRect();
    if (!host || !dock || !panel?.width || !panel.height || dock.style.visibility === "hidden") return null;
    return { dock, left: panel.left - host.left, right: panel.right - host.left, top: panel.top - host.top, bottom: panel.bottom - host.top };
  };
  /** Fit and focus clear the floating thread as well as the docked chrome. Pins have their own reveal above chat. */
  const insets = (withInspector: boolean, makeType: string | null = activeFrame?.makeType ?? null, panel = floatingThread()) => {
    const margins = fitInsets(size);
    const bottom = Math.max(150 + railH, narrow && chromeM.chrome && !sheetOpen ? size.height - chromeM.chrome.top + DOCK_GAP : 0);
    const base = { ...margins, bottom, left: margins.left + railW };
    // Whether the target frame's Inspector docks, read for that frame now: the render's inspectorYielded still describes
    // the previous selection, and reserving a yielded Inspector beside a pinned dock and sidebar squeezed the fit (W2-4a).
    const docked = withInspector && !narrow && !inspectorYields(size, layoutFor(makeType, true, 0), { narrow, pinned: dockPinned, inspectWins });
    const right = layoutFor(makeType, docked, 0);
    const padding = dockInsets(base, size, { ...right, fitLeft: fitSidebar(sidebarRight(makeType, withInspector)).reserve }, narrow, withInspector && (narrow || docked), railH);
    if (!panel) return padding;
    // Use the same unobscured rectangle as agent placement, in screen coordinates.
    const band = visibleBand({ x: 0, y: 0, zoom: 1 }, size.width - padding.right, size.height, panel, padding.bottom, padding.left);
    if (!band) return padding;
    return { left: band.x, top: Math.max(padding.top, band.y), right: size.width - band.x - band.width, bottom: size.height - band.y - band.height };
  };
  // A thread may still be growing on the first measure. Allow one reveal through
  // the dock's settle ping, unless the user has already moved the viewport.
  const openingView = useRef<Viewport | null>(null);
  const revealedThread = useRef(false);
  useEffect(() => {
    const panel = floatingThread();
    if (!panel) {
      openingView.current = null;
      revealedThread.current = false;
      return;
    }
    if (revealedThread.current) return;
    openingView.current ??= vpRef.current;
    const v = openingView.current;
    const reveal = (rect: typeof panel) => {
      if (vpRef.current !== v || drag.current || trayStop.current) return;
      const covered = [...nodes, ...maker.frames, ...floats].filter((n) => {
        if (n.visible === false) return false;
        const r = nodeRect(n);
        return r.left * v.zoom + v.x >= rect.left && r.right * v.zoom + v.x <= rect.right &&
          r.top * v.zoom + v.y >= rect.top && r.bottom * v.zoom + v.y <= rect.bottom;
      });
      const bounds = contentRect(covered);
      if (!bounds) return;
      revealedThread.current = true;
      setVp(revealViewport(v, size, bounds, insets(!!activeFrame, activeFrame?.makeType, rect)));
    };
    reveal(panel);
    if (revealedThread.current) return;
    // The settled rect can be identical to the first one, so useChrome may skip a render.
    const settle = (event: Event) => {
      if (event.target !== panel.dock) return;
      panel.dock.removeEventListener("transitionend", settle);
      const final = floatingThread();
      if (!final) return;
      reveal(final);
      revealedThread.current = true;
    };
    panel.dock.addEventListener("transitionend", settle);
    return () => panel.dock.removeEventListener("transitionend", settle);
    // Only a change to the measured dock can trigger the reveal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chromeM.chrome]);
  const allRect = (): Rect | null => {
    // Items, frames and note/checklist cards (W3 cards slice 1: a canvas of only cards fits too).
    // Pinned live panels too (audit 2026-12-15): a canvas of only panels fits.
    const rects = [contentRect(nodes), contentRect(maker.frames as unknown as CanvasItemNode[]), contentRect(cards as unknown as CanvasItemNode[]), contentRect(panels as unknown as CanvasItemNode[])].filter((r): r is Rect => !!r);
    for (const g of groups) rects.push(nodeRect(g.bounds));
    if (!rects.length) return null;
    return rects.reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) }));
  };
  const fit = () => {
    const rect = allRect();
    const pad = insets(!!activeFrame && (!narrow || inspectorOpen));
    if (groups.length) pad.top = Math.max(pad.top, 100);
    setVp(rect ? fitViewport(rect, size, pad) : { x: centreX, y: centreY, zoom: 1 });
  };
  // Agent seams (roadmap 2026-12-08 wave 0) for the dock and generated panels. focusNodes selects the live ids among
  // `ids` and fits the view to them; highlightNodeIds outlines items and frames until the next press anywhere in the host.
  const focusNodes = (ids: readonly string[]) => {
    const want = new Set(ids);
    const found = [...nodes.filter((n) => want.has(n.id)), ...ids.flatMap((id) => maker.byId.get(id) ?? floatById.get(id) ?? [])] as unknown as CanvasItemNode[];
    if (!found.length) return;
    setSelected(found.map((n) => n.id));
    // One frame or one frame layer selected opens that frame's inspector (a flow-map tile, a shot chip, a Layers row):
    // fit it clear of the inspector (W2-4a fix 1, W1: a native child uses its parent frame's inset).
    const frame = found.length === 1 ? frameOf([found[0]!.id]) : null;
    setVp(fitViewport(contentRect(found), size, frame ? insets(!narrow || inspectorOpen, frame.makeType) : insets(false)));
  };
  // Pinned panels are memoised: hand them one stable function that calls the latest focusNodes.
  const focusRef = useRef(focusNodes);
  focusRef.current = focusNodes;
  const focusNodesStable = useCallback((ids: readonly string[]) => focusRef.current(ids), []);
  /**
   * A sidebar layer row: select and frame that node (stable, so the memoised rows do not redraw). When the Inspector the
   * pick opens leaves no room for the column, the sidebar closes first and the fit uses the whole canvas (fix 2, R2).
   */
  const pickNow = useRef((id: string) => void id);
  pickNow.current = (id) => {
    const f = frameOf([id]);
    if (fitSidebar(sidebarRight(f?.makeType ?? null, !!f)).mode === "sheet") hideSidebar(false);
    focusNodes([id]);
  };
  const pickLayer = useCallback((id: string) => pickNow.current(id), []);
  /** Layers rename and reorder (W2-4b): the same step() (one undo step, its refusal notice) and the canvas undo. */
  const stepNow = useRef(step);
  stepNow.current = step;
  const undoNow = useRef(stepUndo);
  undoNow.current = stepUndo;
  const layerEdit = useMemo(
    () => (doc ? { doc, run: (what: string, fn: () => void) => stepNow.current(what, fn), undo: (dir: "undo" | "redo") => undoNow.current(dir) } : null),
    [doc],
  );
  /** Agent highlight (dock.md §8): a calm off-white outline on these items and frames; [] clears it. */
  const highlightNodeIds = useCallback((ids: readonly string[]) => setHighlighted(ids.length ? [...new Set(ids)] : []), []);
  const fitFrame = (id: string, withInspector: boolean) => {
    const f = doc ? getFrame(doc, id) : null;
    if (f) setVp(fitViewport({ left: f.left - f.width / 2, top: f.top - f.height / 2, right: f.left + f.width / 2, bottom: f.top + f.height / 2 }, size, insets(withInspector, f.makeType)));
  };
  const createFrame = (makeType: Parameters<typeof newFrame>[1], presetId: string) => {
    if (!doc || refuseHeld("New frame")) return;
    run("New frame", () => {
      const id = newFrame(doc, makeType, presetId, viewCentre(), LOCAL);
      setSelected([id]);
      fitFrame(id, !narrow || inspectorOpen);
    });
  };
  /** A note or checklist card at a free spot near the view centre (W3 cards slice 1); its title takes focus. */
  const createCard = (cardKind: CardKind) => {
    if (!doc || refuseHeld(cardKind === "note" ? "New note" : "New checklist")) return;
    run(cardKind === "note" ? "New note" : "New checklist", () => {
      const at = findFreeCentre(doc, { near: viewCentre(), ...CARD_SIZE[cardKind] });
      const id = addCard(doc, { cardKind, x: at.x, y: at.y }, LOCAL);
      setSelected([id]);
      requestAnimationFrame(() => hostRef.current?.querySelector<HTMLInputElement>(`[data-card-id="${CSS.escape(id)}"] [data-testid=canvas-card-title]`)?.focus());
    });
  };
  /** Card edits as one host step each; stable, so the memoised card nodes do not re-render for it. */
  const cardEdit = useCallback((what: string, fn: () => void) => stepNow.current(what, fn), []);
  const insert = (kind: InsertKind) => {
    if (!doc || !activeFrame || refuseHeld("Add")) return;
    run("Add", () => {
      const id = insertIntoFrame(doc, activeFrame, kind, LOCAL);
      setSelected([id]);
      if (kind === "text") setEditingId(id);
    });
  };
  /** False when refused while a gesture is held: the editor stays open with its draft (C2 review BLOCK 2). */
  const commitText = (id: string, text: string, measured: number) => {
    // A press saves the editor before its gesture opens (saveCardField); this catches any other way in.
    if (refuseHeld("Text")) return false;
    const n = maker.byId.get(id);
    // A peer locked the layer while it was edited: keep the editor and its draft, and say why (audit 2026-12-15).
    if (n?.type === "text" && n.locked) {
      setError("Text is locked. Unlock it to save, or press Escape to discard.");
      return false;
    }
    setEditingId(null);
    hostRef.current?.focus();
    if (!doc || !n || n.type !== "text") return;
    const frame = maker.byId.get(n.parentId);
    run("Text", () =>
      doc.transact(() => {
        if (text !== n.text) setText(doc, id, text, LOCAL);
        // Grow (never shrink) the box to fit what was typed, keeping its top-left.
        if (frame?.type === "frame" && measured > n.height + 0.5) {
          const b = frameLocalBox(frame, n);
          setBounds(doc, id, { ...toWorld(frame, b.left, b.top, b.width, measured), height: measured }, LOCAL);
        }
      }, LOCAL),
    );
  };
  /** In-frame layer guides span their frame (FrameLayer); every other guide is drawn over the canvas with its extent. */
  const frameGuides = guides.filter((g) => g.from === undefined);
  const moving = drag.current;
  const dragSources = moving?.kind === "move" ? moving.groups?.filter((g) => g.memberIds.some((id) => moving.ids.includes(id))) : null;
  const canExplode = !!one && one.part == null && CANVAS_SPEC[one.itemKind].explodable;
  const canDetach =
    !!one && one.part != null && !one.detachedFrom && CANVAS_SPEC[one.itemKind].detachable.includes(partBase(one.part));

  return (
    <div
      ref={hostRef}
      data-testid="canvas-host"
      data-canvas-id={canvasId}
      data-status={status}
      role="application"
      aria-label={`Canvas ${canvasId}`}
      aria-roledescription="infinite canvas"
      tabIndex={-1}
      data-sheet-open={sheetOpen || sidebarSheet || undefined}
      style={{ "--canvas-rail-height": `${railH}px` } as React.CSSProperties}
      data-hand={panning ? "grabbing" : spaceDown ? "grab" : undefined}
      className="relative h-dvh w-full touch-none overflow-clip bg-page outline-none data-sheet-open:[&_[data-testid=agent-layer]]:invisible data-[hand=grab]:cursor-grab data-[hand=grab]:[&_[data-testid=canvas-world]_*]:cursor-grab data-[hand=grabbing]:cursor-grabbing data-[hand=grabbing]:[&_*]:cursor-grabbing"
      onPointerDownCapture={onPointerDownCapture}
      onPointerUpCapture={onTouchEndCapture}
      onPointerCancelCapture={onTouchEndCapture}
      onPointerDown={onBackgroundDown}
      onDoubleClick={(e) => {
        // Pointer capture retargets a real card's click to the host. Sheet controls keep their own clicks.
        const t = e.target as Element;
        if (selecting || e.button !== 0 || t.closest("button, input, textarea, select, a, [contenteditable=true]")) return;
        const id = t === e.currentTarget ? pressedNode.current
          : t.closest<HTMLElement>("[data-lod]")?.dataset.testid?.slice("canvas-node-".length)
            ?? t.closest<HTMLElement>('[data-node-type="layer"]:not([inert])')?.dataset.testid?.slice("maker-node-".length);
        if (!id) return;
        const node = byId.get(id) ?? maker.byId.get(id);
        if (node?.type === "item" || node?.type === "layer") openReference(id);
        else if (node?.type === "text" && !node.locked) editFrameText(id);
      }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onLostPointerCapture={onPointerEnd}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        if (e.key.startsWith("Arrow")) endCapture();
      }}
      onBlur={endCapture}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(STASH_ITEM_MIME) || hasFiles(e.dataTransfer)) e.preventDefault();
      }}
      onDrop={onDrop}
    >
      <CanvasDots viewport={vp} />
      <CanvasRail
        model={sidebar}
        narrow={narrow}
        bottom={railBottom}
        horizontal={horizontal}
        collapsed={collapsed}
        columnWidth={sideFit.reserve}
        navLayout={navLayout}
        onToggleRail={() => moveRail(collapsed ? "left" : "collapsed")}
        room={narrow && !horizontal ? railRoom : Infinity}
        settings={
          <RailMoreMenu
            settings
            side={railW}
            items={[
              { name: "rail-left", label: "Left", icon: <PanelLeft />, radio: true, checked: !horizontal, onClick: () => moveRail("left") },
              { name: "rail-bottom", label: "Bottom", icon: <PanelBottom />, radio: true, checked: horizontal, onClick: () => moveRail("bottom") },
              { name: "settings-snap", label: snapLabel, keys: KEYS.snap, icon: snapIcon, checked: snapOn, onClick: toggleSnap },
            ]}
          />
        }
      >
        {narrow ? null : (
          <Tool name="zoom-out" label="Zoom out" onClick={() => zoomBy(1 / 1.25)}>
            <Minus className="size-4" aria-hidden />
          </Tool>
        )}
        {!(narrow && (sheetOpen || horizontal)) && (
          <button
            type="button"
            data-testid="canvas-tool-zoom"
            aria-label={`Zoom ${Math.round(vp.zoom * 100)}%, fit to content`}
            onClick={fit}
            className={`${RAIL_BUTTON} text-xs tabular-nums sm:min-w-12`}
          >
            {Math.round(vp.zoom * 100)}%
          </button>
        )}
        {narrow ? null : (
          <>
            <Tool name="zoom-in" label="Zoom in" onClick={() => zoomBy(1.25)}>
              <Plus className="size-4" aria-hidden />
            </Tool>
            <Tool name="fit" label="Fit to content" onClick={fit}>
              <Maximize2 className="size-4" aria-hidden />
            </Tool>
            <Tool name="snap" label={snapLabel} pressed={snapOn} onClick={toggleSnap}>
              {snapIcon}
            </Tool>
          </>
        )}
        {!narrow && <span aria-hidden className={horizontal ? "mx-1 h-5 w-px shrink-0 bg-[#2f2f2f]" : "my-1 h-px w-5 shrink-0 bg-[#2f2f2f]"} />}
        <NewFrameMenu
          onCreate={createFrame}
          side={railW}
          choices={[
            { name: "note", label: "Add note card", Icon: StickyNote, disabled: !doc, onClick: () => createCard("note") },
            { name: "checklist", label: "Add checklist card", Icon: ListChecks, disabled: !doc, onClick: () => createCard("checklist") },
            ...(narrow && !activeFrame ? [] : INSERTS).map(([name, label, Icon]) => ({
              name, label: activeFrame ? `Add ${label}` : `Add ${label} (select a frame first)`, Icon,
              disabled: !activeFrame || activeFrame.locked,
              onClick: () => insert(name),
            })),
          ]}
        />
        {/* W2-3 slot (Agent-B): recipe actions for one selected image open the make bar pre-filled. */}
        <RecipeMenu canvasId={canvasId} doc={doc} selectedIds={sel} nodes={byId} narrow={narrow} side={railW} />
        <Tool
          name="delete"
          label="Delete selection"
          disabled={!canDelete}
          hidden={narrow && !canDelete}
          onClick={() => {
            if (!doc) return;
            deleteSelection();
            // A click that did not move focus leaves it on a node this delete removes, then on body; keep Cmd+Z working.
            const a = document.activeElement;
            if (!a || !hostRef.current?.contains(a) || a.closest("[data-testid^=canvas-node-]")) hostRef.current?.focus();
          }}
        >
          <Trash2 className="size-4" aria-hidden />
        </Tool>
        <RailMoreMenu
          side={railW}
          items={[
            { name: "tray", label: sidebar.open && sidebar.tab === "assets" ? "Hide library" : "Show library", checked: sidebar.open && sidebar.tab === "assets", icon: <Library className="size-4" />, onClick: sidebar.library },
            ...(narrow
              ? [
                  { name: "zoom-out", label: "Zoom out", icon: <Minus className="size-4" />, onClick: () => zoomBy(1 / 1.25) },
                  { name: "zoom-in", label: "Zoom in", icon: <Plus className="size-4" />, onClick: () => zoomBy(1.25) },
                  { name: "fit", label: horizontal || sheetOpen ? `Fit to content · ${Math.round(vp.zoom * 100)}%` : "Fit to content", icon: <Maximize2 className="size-4" />, onClick: fit },
                  { name: "snap", label: snapLabel, keys: KEYS.snap, checked: snapOn, icon: snapIcon, onClick: toggleSnap },
                ]
              : []),
            {
              name: "display",
              label: one?.locked ? "Display (locked: unlock it first)" : one?.display === "sheet" ? "Show as card" : "Open as sheet",
              checked: one?.display === "sheet",
              disabled: !one || one.locked,
              icon: <Layers className="size-4" />,
              onClick: () => one && doc && !refuseHeld("Display") && run("Display", () => ops.setDisplay(doc, one.id, one.display === "sheet" ? "card" : "sheet", LOCAL)),
            },
            { name: "explode", label: "Explode into parts", disabled: !canExplode, icon: <Scissors className="size-4" />, onClick: () => one && !refuseHeld("Explode") && void explodeNode(one.id) },
            { name: "detach", label: "Detach part", disabled: !canDetach, icon: <Unlink className="size-4" />, onClick: () => one && void detachPart(one) },
            {
              name: "motion",
              label: motionWhy ? `Make motion (${motionWhy})` : motionReading ? "Make motion (reading the item…)" : "Make motion",
              disabled: !!motionWhy || motionReading,
              icon: <Film className="size-4" />,
              onClick: () => void makeMotion(),
            },
            // Lock and stack order for the selection (N2a), with the inspector's icons.
            {
              name: "lock",
              label: allLocked ? "Unlock (Cmd+Shift+L)" : "Lock in place (Cmd+Shift+L)",
              keys: KEYS.lock,
              checked: allLocked,
              disabled: !lockable.length,
              icon: allLocked ? <Lock className="size-4" /> : <LockOpen className="size-4" />,
              onClick: toggleLock,
            },
            ...ARRANGE_TOOLS.map(([where, label, Icon]) => ({
              name: `arrange-${where}`,
              label,
              keys: KEYS[where],
              disabled: !arrangeable || arrangeable.locked,
              icon: <Icon className="size-4" />,
              onClick: () => arrange(where),
            })),
          ]}
        />
      </CanvasRail>
      {sidebar.open ? (
        <CanvasSidebar
          model={sidebar}
          narrow={sidebarSheet}
          fit={sideFit}
          left={sidebarSheet ? 0 : railW}
          canvasId={canvasId}
          doc={doc}
          maker={maker}
          items={nodes}
          canvasCards={cards}
          selected={sel}
          onPick={pickLayer}
          onHover={setHoveredLayers}
          edit={layerEdit}
          onOpenDock={() => narrow && setInspectorOpen(false)}
          onAdd={addTray}
          onAddSelection={addSelection}
          onDragStart={startTrayDrag}
          onSeen={onSeen}
        />
      ) : null}

      <div
        data-testid="canvas-world"
        onFocusCapture={({ target }) => {
          if (!target.matches('[data-make-type][aria-roledescription="frame"]:focus-visible')) return;
          const frame = maker.byId.get(target.dataset.testid!.slice("maker-frame-".length));
          if (frame?.type !== "frame") return;
          const pad = insets(!!activeFrame && (!narrow || inspectorOpen));
          const r = target.getBoundingClientRect();
          if (r.left < pad.left || r.top < pad.top || r.right > size.width - pad.right || r.bottom > size.height - pad.bottom) {
            setVp(fitViewport(nodeRect(frame), size, pad));
          }
        }}
        // Native media drag cancels captured pointers. Keep the inspector's section drag outside this boundary.
        onDragStartCapture={(e) => e.preventDefault()}
        className="absolute top-0 left-0 origin-top-left [&_[data-make-type]:focus-visible]:outline-solid [&_[data-make-type]:focus-visible]:outline-ring [&_[data-make-type]:focus-visible]:outline-offset-[var(--frame-gap)] [&_[data-make-type]:focus-visible]:outline-[length:var(--frame-ring)]"
        style={{
          transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`,
          "--frame-gap": `${6 / vp.zoom}px`,
          "--frame-ring": `${2 / vp.zoom}px`,
        } as React.CSSProperties}
      >
        {groups.map((g) => {
          return <GroupOutline key={g.id} group={dragSources?.find((source) => source.id === g.id) ?? g} zoom={vp.zoom} target={groupTarget === g.id}
            editing={renaming === g.id && !g.locked} edit={(id) => id ? startTitle(g) : setRenaming(null)}
            rename={(name) => doc && !refuseHeld("Rename") && run("Rename", () => renameGroup(doc, g.id, name, LOCAL))}
            dissolve={() => doc && !refuseHeld("Ungroup") && run("Ungroup", () => {
              ungroup(doc, g.id, LOCAL);
              hostRef.current?.focus({ preventScroll: true });
            })} />;
        })}
        {maker.frames.length ? (
          <FrameLayer
            canvasId={canvasId}
            frames={maker.frames}
            childrenOf={maker.children}
            selected={selSet}
            zoom={vp.zoom}
            view={visibleWorldRect(vp, size)}
            editingId={editingId}
            dropTargetId={ghost?.frameId ?? moveTarget}
            draggedOut={dragOutSet}
            guides={frameGuides}
            handles={!group && !selecting}
            onNodeDown={onNodeDown}
            onResizeDown={onResizeDown}
            openReference={selecting ? undefined : openReference}
            onEditText={editFrameText}
            onCommitText={commitText}
            onCancelEdit={() => {
              setEditingId(null);
              hostRef.current?.focus();
            }}
          />
        ) : null}
        {point.target && (
          <FramePoint key={point.target.id} frame={point.target} mark={point.control?.mark} viewport={vp}
            host={hostRef} generation={ownerGen} cancelDrag={point.cancelDrag} place={point.place} />
        )}
        {dragOut.length ? <DragOutPreview ids={dragOut} byId={maker.byId} /> : null}
        {doc && maker.frames.length
          ? MAKER_OVERLAYS.map(({ id, Overlay }) =>
              Overlay ? <Overlay key={id} canvasId={canvasId} doc={doc} frames={maker.frames} childrenOf={maker.children} selected={selSet} zoom={vp.zoom} view={visibleWorldRect(vp, size)} select={setSelected} undo={undo} /> : null,
            )
          : null}
        {visible.map((n) => (
          <CanvasNode
            key={n.id}
            node={n}
            zoom={vp.zoom}
            selected={sel.includes(n.id)}
            handles={!group && !selecting}
            knownSummary={known.current.get(n.itemId)}
            openReference={selecting ? undefined : openReference}
            onPointerDown={onNodeDown}
            onResizeDown={onResizeDown}
            onViewChange={(id, view) => {
              // False tells the sheet nothing was saved, so it can put back what it shows (C2 review WARN 8).
              if (!doc || refuseHeld("View")) return false;
              // A control click (a step, a page, a crop) is one step. Typing in a sheet field, sliding or scrolling
              // writes per event: that run is one step, a pause included (C2 review WARN 7).
              if (Object.keys(view).some((k) => !RUN_VIEW_KEYS.has(k))) return run("View", () => ops.setView(doc, id, view, LOCAL));
              try {
                captured(`view:${id}`, () => ops.setView(doc, id, view, LOCAL));
                setError(null);
              } catch (e) {
                setError(`View: ${e instanceof Error ? e.message : String(e)}`);
                return false;
              }
            }}
          />
        ))}
        {doc
          ? visibleCards.map((c) => (
              <CanvasCardNode
                key={c.id}
                doc={doc}
                card={c}
                zoom={vp.zoom}
                selected={selSet.has(c.id)}
                handles={!group && !selecting}
                edit={cardEdit}
                onPointerDown={onNodeDown}
                onResizeDown={onResizeDown}
              />
            ))
          : null}
        {doc ? (
          <ResultCardActionsContext.Provider value={panelCardActions}>
            {visiblePanels.map((p) => (
              <LivePanelNode
                key={p.id}
                doc={doc}
                canvasId={canvasId}
                focusNodes={focusNodesStable}
                panel={p}
                frames={maker.byId}
                zoom={vp.zoom}
                selected={selSet.has(p.id)}
                handles={!group && !selecting}
                onPointerDown={onNodeDown}
                onResizeDown={onResizeDown}
              />
            ))}
          </ResultCardActionsContext.Provider>
        ) : null}
        {guides.map((g, i) =>
          g.from === undefined || g.to === undefined ? null : (
            <div
              key={i}
              data-testid="canvas-guide"
              data-axis={g.axis}
              data-at={g.at}
              aria-hidden
              className="pointer-events-none absolute z-20 bg-[rgb(var(--like))]"
              style={
                g.axis === "x"
                  ? { left: g.at - 0.5 / vp.zoom, top: g.from, width: 1 / vp.zoom, height: g.to - g.from }
                  : { top: g.at - 0.5 / vp.zoom, left: g.from, height: 1 / vp.zoom, width: g.to - g.from }
              }
            />
          ),
        )}
        {group && !selecting ? (
          <div
            data-testid="canvas-group-bounds"
            className="pointer-events-none absolute"
            style={{
              left: group.bounds.x,
              top: group.bounds.y,
              width: group.bounds.w,
              height: group.bounds.h,
              boxShadow: `0 0 0 ${1 / vp.zoom}px rgb(var(--brand))`,
            }}
          >
            <div className="pointer-events-auto">
              <Handles
                zoom={vp.zoom}
                label={`Resize ${group.members.length} selected`}
                testId={(h) => (h === "se" ? "canvas-group-resize" : `canvas-group-resize-${h}`)}
                onDown={onGroupResizeDown}
              />
            </div>
          </div>
        ) : null}
        {(hoveredLayers.length ? hoveredLayers : highlighted).map((id) => {
          const n = byId.get(id) ?? floatById.get(id) ?? maker.byId.get(id);
          if (!n) return null;
          const b = boxOf(n);
          // 6 screen px outside the node, so it reads apart from the brand selection ring the focus also draws.
          const o = 6 / vp.zoom;
          return (
            <motion.div
              key={id}
              data-testid={`canvas-highlight-${id}`}
              aria-hidden
              className="pointer-events-none absolute z-10"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={reduceMotion ? REDUCED : { duration: 0.12, ease: EO }}
              style={{
                left: b.x - o,
                top: b.y - o,
                width: b.w + 2 * o,
                height: b.h + 2 * o,
                borderRadius: 6 / vp.zoom,
                boxShadow: `0 0 0 ${1.5 / vp.zoom}px rgb(var(--white)), 0 0 0 ${5 / vp.zoom}px rgb(var(--white) / .14)`,
              }}
            />
          );
        })}
      </div>

      {marquee ? (
        <div
          data-testid="canvas-marquee"
          aria-hidden
          className="pointer-events-none absolute z-20 rounded-[2px] border border-brand bg-brand/10"
          style={{ left: marquee.left, top: marquee.top, width: marquee.right - marquee.left, height: marquee.bottom - marquee.top }}
        />
      ) : null}

      {fonts.css ? <style data-testid="maker-font-faces">{fonts.css}</style> : null}

      {doc && !sidebarSheet && !sheetOpen && !renaming && !editor && !marquee && (selecting || reference || sel.length > 1) && (
        <SelectionTools left={leftW} right={pinColumn} count={sel.length} selecting={selecting}
          toggle={() => setSelecting(!selecting)} group={!selecting && selectedMaker?.type === "layer" ? undefined : makeGroup}
          note={reference && !selecting ? () => openReference(reference.id) : undefined}
          replace={one && !selecting && !replaceItemProblem(doc, one.id) ? () => openReference(one.id, true) : undefined}
          attachedPart={attachedPart}
          remove={groupedSelection && !setGroupProblem(doc, sel, null)
            ? () => !refuseHeld("Remove") && run("Remove", () => setGroup(doc, sel, null, LOCAL)) : undefined} />
      )}
      {doc && editor && editingNode && (
        <ReferenceEditor key={editingNode.id} node={editingNode} vp={vp} size={size}
          readOnly={!!referenceTargetProblem(doc, editingNode.id)} replacing={editor.replacing} close={closeReference}
          save={(patch) => !refuseHeld("Reference") && run("Reference", () => {
            setReference(doc, editingNode.id, patch, LOCAL);
            closeReference();
          })}
          replace={async (itemId, signal) => {
            const item = await fetchItem(itemId, signal);
            if (!live() || signal.aborted) return;
            if (!item) throw new Error("This item is no longer in the library.");
            const current = doc.getMap<Y.Map<unknown>>("artboards").get(editingNode.id);
            if (current?.get("itemId") !== editingNode.itemId) throw new Error("This card changed. Reopen it to replace it.");
            if (dropBlocked()) throw new Error("Finish the current action first.");
            const summary = summaryFromItem(item);
            const end = beginGesture(undo);
            try {
              replaceItemNode(doc, editingNode.id, { itemId, itemKind: item.kind, cache: cacheFromSummary(summary) }, LOCAL);
              closeReference();
            } finally { end(); }
          }} />
      )}
      {doc && canvasEmpty(nodes.length, maker.frames.length, floats.length + groups.length) ? (
        // Centred in the free canvas between the rail with its open column and the pinned chat (review rail WARN 6).
        <div data-testid="canvas-empty" className="pointer-events-none absolute inset-0 grid place-items-center px-4" style={{ left: sidebarSheet ? railW : leftW, right: narrow ? 0 : chatW, bottom: railH }}>
          <p className="text-center text-sm text-muted-foreground">Drag items from the library onto the canvas, or start a frame from the toolbar.</p>
        </div>
      ) : null}


      <CanvasAgentLayer
        point={point.control}
        canvasId={canvasId}
        doc={doc}
        selectedNodeIds={sel}
        nodes={nodes}
        viewport={vp}
        focusNodes={focusNodes}
        highlightNodeIds={highlightNodeIds}
        onPinnedChange={onDockPinned}
        onOpenChange={onDockOpen}
        closeRequest={dockClose}
        trayWidth={sidebarSheet ? size.width : leftW}
        dockLeft={narrow || sidebarSheet ? 0 : leftW}
        railHeight={railH}
        phoneLeft={phoneLeft}
      />
      {review.dialog}
      {doc && panelFrame ? (
        <Inspector
          review={review.controls}
          doc={doc}
          frame={panelFrame}
          kids={panelKids}
          node={oneMaker && oneMaker.type !== "frame" ? oneMaker : null}
          selectedIds={panelSel}
          fonts={fonts}
          narrow={narrow}
          phoneLeft={size.width - DOCK_GAP - INSPECT_CHIP_WIDTH}
          railHeight={railH}
          insertions={activeFrame && !activeFrame.locked && activeFrame.id === panelFrame.id ? (
            <div role="group" aria-label="Add to frame" className="flex flex-wrap items-center justify-between border-b border-white/[.06] px-3 py-1">
              {INSERTS.map(([kind, label, Icon]) => (
                <button
                  key={kind}
                  type="button"
                  aria-label={`Add ${label}`}
                  title={`Add ${label}`}
                  onClick={() => insert(kind)}
                  className="grid size-11 place-items-center rounded-full text-foreground outline-none hover:bg-gray-800 focus-visible:ring-2 focus-visible:ring-gray-400 sm:size-9 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                >
                  <Icon className="size-4" strokeWidth={2.15} aria-hidden />
                </button>
              ))}
            </div>
          ) : null}
          open={inspectorOpen}
          yielded={inspectorYielded}
          dock={inspectorDock}
          onOpenChange={(o) => {
            setInspectorOpen(o);
            if (o && narrow) fitFrame(panelFrame.id, true);
            // Wide: the Inspect chip swaps the agent dock out (unpin and close) and keeps the Inspector docked.
            if (o && !narrow) {
              setInspectWins(true);
              setDockClose((n) => n + 1);
            }
          }}
          act={run}
          guarded={step}
          onSelect={setSelected}
          onArrange={arrange}
          onLock={toggleLock}
        />
      ) : null}
      {doc ? <MakerPanelHost canvasId={canvasId} doc={doc} selectedNodeIds={panelSel} focusNodes={focusNodesStable} /> : null}

      {ghost ? (
        <div
          data-testid="canvas-drag-ghost"
          aria-hidden
          className="pointer-events-none fixed z-50 w-32 -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-grid opacity-80 shadow-2xl"
          style={{ left: ghost.x, top: ghost.y }}
        >
          {(() => {
            const Card = KIND_RENDERERS[ghost.s.kind].Card;
            return <Card summary={ghost.s} size="small" inView={false} />;
          })()}
        </div>
      ) : null}


      {/* Above an open full-width sheet (z-[45]) so a refused Add says why while the sheet stays (B02 review). */}
      <motion.div
        className={`pointer-events-none absolute ${stackStatus ? "top-16" : "top-3"} flex flex-col items-end gap-2 ${sidebarSheet && sidebar.open ? "z-[46]" : "z-30"}`}
        initial={false}
        animate={{ right: statusRight }}
        transition={slide}
        style={{ right: statusRight }}
      >
        <span
          data-testid="canvas-status"
          role="status"
          aria-label={`Sync ${status}`}
          // A ring and shadow lift the pill off a pinned panel under it (same gray-900 fill as the panels).
          // Over the full-width sheet the sync pill would cover the sheet's tabs and close button: it steps aside there
          // (notices and alerts below it still show over the sheet).
          style={{ maxWidth: statusWidth }}
          title={syncLabel}
          className={`truncate rounded-full bg-gray-900 px-3 py-1.5 text-xs text-muted-foreground shadow-lg ring-1 ring-gray-800 max-sm:py-3 pointer-coarse:py-3 ${sidebarSheet && sidebar.open ? "hidden" : ""}`}
        >
          {syncLabel}
        </span>
        {refusal?.stopped ? (
          <span data-testid="canvas-sync-stopped" role="alert" className="max-w-80 rounded-grid bg-gray-900 px-3 py-2 text-xs text-[rgb(var(--destructive))]">
            {REFUSED_STOPPED_MESSAGE}
          </span>
        ) : null}
        {uploading.length ? (
          <span data-testid="canvas-file-uploading" role="status" className="rounded-full bg-gray-900 px-3 py-1 text-xs text-muted-foreground shadow-lg ring-1 ring-gray-800">
            {[
              [false, "Uploading"],
              [true, "Waiting to place"],
            ]
              .map(([waiting, label]) => [label, uploading.filter((u) => u.waiting === waiting).reduce((n, u) => n + u.files, 0)] as const)
              .filter(([, n]) => n > 0)
              .map(([label, n]) => `${label} ${n} file(s)…`)
              .join(" ")}
          </span>
        ) : null}
        {error ? (
          <span data-testid="canvas-error" role="alert" className="max-w-80 rounded-grid bg-gray-900 px-3 py-2 text-xs text-[rgb(var(--destructive))]">
            {error}
          </span>
        ) : null}
        {/* Its own line: the offline-copy warning must not hide a refusal or an action's error (review S2 W2). */}
        {offlineSaveFailed ? (
          <span data-testid="canvas-offline-warning" role="alert" className="max-w-80 rounded-grid bg-gray-900 px-3 py-2 text-xs text-[rgb(var(--destructive))]">
            {OFFLINE_SAVE_FAILED_MESSAGE}
          </span>
        ) : null}
      </motion.div>
    </div>
  );
}

/** One file drop whose items are created, waiting to be placed (N1a). */
interface FileDropJob {
  id: number;
  doc: Y.Doc;
  batch: CreatedBatch;
  failed: DropFailure[];
  refused: string[];
  target: DropTarget;
  scope: RequestScope;
  /** `ownerGen` when its last read started, and how many reads came after the first. */
  readGen: number;
  rereads: number;
}

/** Node keys that place or size a box. */
const BOX_KEYS = new Set(["left", "top", "width", "height", "scaleX", "scaleY", "angle", "parentId"]);
/** Whether a deep event on a node map adds or removes one of `ids`, or changes its box (canvas audit B03). */
function changesBox(e: Y.YEvent<Y.AbstractType<unknown>>, ids: ReadonlySet<string>): boolean {
  if (!("keysChanged" in e)) return false;
  const keys = [...(e as Y.YMapEvent<unknown>).keysChanged];
  if (!e.path.length) return keys.some((k) => ids.has(k));
  return e.path.length === 1 && ids.has(String(e.path[0])) && keys.some((k) => BOX_KEYS.has(k));
}

/** What an action refused during a held drag says after its name (canvas audit B01). */
const HELD_NOTICE = "did nothing while a drag was held. Try again.";
/** Parts whose detached copy is a snapshot (`embedded`): a palette or a prompt. */
/** Sheet view keys written per event while typing, sliding or scrolling; every other view key is a discrete control. */
const RUN_VIEW_KEYS = new Set(["viewTitle", "viewNote", "viewSampleText", "viewFontSize", "viewFontWeight", "viewAxes", "viewTrimIn", "viewTrimOut", "viewScroll"]);
const SNAPSHOT_PARTS = new Set(["palette", "swatches", "prompt", "text", "body"]);
const OFFLINE_NOTICE = "you are offline. Nothing was placed.";
/** A resize or group resize that a peer's move or resize made stale (canvas audit B03 review). */
const STALE_NOTICE = "Resize: someone else moved or resized this. Release and try again.";

/** A gesture that owns the undo capture: a drop waits for it. */
function ownsCapture(d: { kind: string } | null): boolean {
  return !!d && (d.kind === "move" || d.kind === "resize" || d.kind === "group" || d.kind === "pinch");
}

function cachedSummary(qc: ReturnType<typeof useQueryClient>, itemId: string): ItemSummary | undefined {
  const item = qc.getQueryData<StashItem | null>(itemQueryKey(itemId));
  return item ? summaryFromItem(item) : undefined;
}

/** A toolbar button: a 44px target on phones (audit #5), 36px from `sm`. It never shrinks; the bar scrolls instead. */
function Tool(props: { name: string; label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; hidden?: boolean; children: ReactNode }) {
  if (props.hidden) return null;
  return (
    <button
      type="button"
      data-testid={`canvas-tool-${props.name}`}
      aria-label={props.label}
      title={props.label}
      aria-pressed={props.pressed}
      disabled={props.disabled}
      onClick={props.onClick}
      className={RAIL_BUTTON}
    >
      {props.children}
    </button>
  );
}

const INSERTS: [InsertKind, string, typeof Type][] = [
  ["text", "text", Type],
  ["rect", "rectangle", Square],
  ["ellipse", "ellipse", Circle],
  ["line", "line", Slash],
  ["swatch", "swatch", Pipette],
];

const ARRANGE_TOOLS: [ArrangeWhere, string, typeof Type][] = [
  ["front", "Bring to front (Cmd+])", ArrowUpToLine],
  ["forward", "Bring forward (])", ArrowUp],
  ["backward", "Send backward ([)", ArrowDown],
  ["back", "Send to back (Cmd+[)", ArrowDownToLine],
];

/** The shortcuts the More menu shows (the host's keydown handles them, menu open or not). */
const KEYS = {
  snap: { show: "S", aria: "S" },
  lock: { show: "⇧⌘L", aria: "Meta+Shift+L Control+Shift+L" },
  front: { show: "⌘]", aria: "Meta+BracketRight Control+BracketRight" },
  forward: { show: "]", aria: "BracketRight" },
  backward: { show: "[", aria: "BracketLeft" },
  back: { show: "⌘[", aria: "Meta+BracketLeft Control+BracketLeft" },
} as const;

export type { CanvasItemNode };
