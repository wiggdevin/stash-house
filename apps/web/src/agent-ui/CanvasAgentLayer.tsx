"use client";
import { unscopedPath } from "@stash/schema";
/**
 * Canvas agent layer (owner: Agent-B). Mounted once by CanvasHost. Holds Dock v2 (agent-ui/dock/DockShell; spec
 * docs/research/design-companion/dock.md): one capsule centred on the canvas above the toolbar, which grows into the
 * composer and the thread, pins as the 400px right column, and shrinks to the working capsule while a run goes on.
 * It streams /api/agent/chat with scope {type:"canvas", canvasId} and context {surface:"canvas", selectedNodeIds,
 * itemIds of those nodes minus the stubs left out, viewport} read at send time. The prompt bar is the dock's Make mode
 * (Generate, and Remix when the selection holds image nodes or video nodes with a poster; placeholders excluded; the
 * first 4 eligible nodes are the sources); both show the estimate confirm before POST /api/generate with maxCredits
 * and the canvas target {canvasId, x, y}. Agent writes come only from the server. The one doc op here is a person's
 * click on a result card's Place (slice 1Y): `placeItemFree` near the view centre with origin `local-user`, like the
 * tray's Add. Hovering a card outlines the canvas nodes that show its item. The `A` key opens the dock
 * (library/hotkeys onOpenAgentDock).
 */
import { focusScope, getCard, getFrame, getLivePanel, LOCAL, placeItemFree } from "@stash/doc";
import { GEN_MAX_SOURCES, type AgentContext, type AgentFocusScope, type CanvasItemNode, type GenEstimateRequest, type GenSource } from "@stash/schema";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { fetchItem } from "@/canvas/CanvasNode";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";
import { screenToWorld, type Viewport } from "@/canvas/viewport";
import { getPicks } from "@/maker/picks";
import { getSiteSelection, useSiteSelectionEntry, type SiteSelectionContext } from "@/maker/site/selection-store";
import { siteApi } from "@/maker/site/client";
import { recheckSiteSelection } from "@/maker/site/recheck";
import { siteKey } from "@/maker/site/useSite";
import { useQueryClient } from "@tanstack/react-query";
import { registerCanvasChat } from "@/maker/site/start";
import { PanelCanvas } from "@/genui";
import { selectedFrame } from "@/maker/MakerPanelHost";
import {useAgentCapabilities} from "./capabilities";
import { GetDirection, selectedItemIds } from "@/inspo/GetDirection";
import type { PointControl } from "@/canvas/FramePoint";
import { DockShell, PIN_WIDTH } from "./dock/DockShell";
import { visibleBand } from "./dock/visibleBand";
import type { Stub } from "./dock/Stubs";
import { EstimateConfirm } from "./EstimateConfirm";
import { cachedGenOptions, choiceFields, choiceOf, resolveChoice, storeChoice, storedChoice, useGenOptions, useStoredChoice, type GenChoice } from "./genOptions";
import { GenerationStatus, showsStatus } from "./GenerationStatus";
import { ResultCardActionsContext, type ResultCardActions } from "./thread/actions";
import type { ResultCardItem } from "./thread/ResultCard";
import { scopeText } from "./thread";
import { useGeneration } from "./useGeneration";
import { batchTotal, sameQuotes, useMakeBatch } from "./makeBar";
import { MakeBatchStatus } from "./MakeBatchStatus";
import { anchorKeyOf, onRecipeRequest, recipeAnchor, type RecipeRequest } from "./RecipeMenu";
import { buildRecipe, recipeFields, recipeLine, recipeSize, recipeSourceKey, recordSources, type Recipe, type RecipeAction, type RecipeAnchor, type SourceIssue } from "./recipe";
import { AgentHttpError, previewEstimate } from "./client";
import { refreshGenOptions } from "./genOptions";
import type { GenerationProvenance } from "@stash/schema";

/**
 * The frame chat panels act on: the selected frame, or the frame a selected pinned panel applies to. Pinning a panel
 * selects it, so without the second case the chat copy of a pinned ad sheet lost its frame (review design/2y WARN 7).
 */
export function chatFrameId(doc: Y.Doc, selectedNodeIds: string[]): string | null {
  const direct = selectedFrame(doc, selectedNodeIds)?.id;
  if (direct) return direct;
  if (selectedNodeIds.length !== 1) return null;
  const target = getLivePanel(doc, selectedNodeIds[0]!)?.targetIds[0];
  return target && getFrame(doc, target) ? target : null;
}

/**
 * The selection's focus scope (W1-D), re-read on every doc update so a renamed frame or a new layer shows at once.
 * The snapshot is the JSON string, so React sees a change only when the scope changed. Null with no doc.
 */
export function useFocusScope(doc: Y.Doc | null, selectedNodeIds: readonly string[]): AgentFocusScope | null {
  const key = selectedNodeIds.join("\n");
  const store = useMemo(() => {
    const ids = key ? key.split("\n") : [];
    const read = () => JSON.stringify(doc && ids.length ? focusScope(doc, ids) : null);
    const subscribe = (onChange: () => void) => {
      if (!doc) return () => {};
      doc.on("update", onChange);
      return () => doc.off("update", onChange);
    };
    return { read, subscribe };
  }, [doc, key]);
  const json = useSyncExternalStore(store.subscribe, store.read, store.read);
  return useMemo(() => JSON.parse(json) as AgentFocusScope | null, [json]);
}

/**
 * The identity of the one selected picture a recipe can start from (anchorKeyOf), re-read on every doc update: a frame
 * layer lives in the doc, so a peer replacing its image under the same id changes this with no new props (B2).
 */
function useLiveAnchorKey(doc: Y.Doc | null, selectedNodeIds: readonly string[], nodes: readonly CanvasItemNode[]): string {
  const key = selectedNodeIds.join("\n");
  const store = useMemo(() => {
    const ids = key ? key.split("\n") : [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const read = () => anchorKeyOf(recipeAnchor(doc, ids, byId));
    const subscribe = (onChange: () => void) => {
      if (!doc) return () => {};
      doc.on("update", onChange);
      return () => doc.off("update", onChange);
    };
    return { read, subscribe };
  }, [doc, key, nodes]);
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}

/**
 * B6: whether a record source can still be sent, asked through the server's own scoped source check (a preview
 * estimate of a one-source remix: no key, no spend). A refusal or a failed check leaves the source out, named.
 */
async function checkSource(itemId: string, part: string | null): Promise<SourceIssue | null> {
  let reason: SourceIssue["reason"] | null = null;
  try {
    await previewEstimate({ mode: "remix", prompt: "source check", sources: [{ itemId, part }] });
  } catch (e) {
    const code = e instanceof AgentHttpError ? e.code : null;
    reason = code === "source_not_found" ? "gone" : code === "source_not_image" ? "not-image" : "unchecked";
  }
  if (!reason) return null;
  const item = reason === "gone" && !part ? null : await fetchItem(itemId).catch(() => null);
  const name = item?.title ? `"${item.title.slice(0, 60)}"` : "a source image";
  return { reason, name: part ? `${name} · ${part}` : name };
}

/** What a recipe was asked from (W6: built again from these when the catalog arrives). */
interface RecipeInput {
  key: number;
  action: RecipeAction;
  anchor: RecipeAnchor;
  record: GenerationProvenance | null;
  issues: ReadonlyMap<string, SourceIssue>;
}

export interface CanvasAgentLayerProps {
  point?: PointControl;
  canvasId: string;
  doc: Y.Doc | null;
  /** Selected node ids, already filtered to live nodes. */
  selectedNodeIds: string[];
  nodes: CanvasItemNode[];
  viewport: Viewport;
  /** Select these nodes and fit the view to them (CanvasHost). The done capsule's View uses it. */
  focusNodes?: (ids: readonly string[]) => void;
  /** Outline these nodes on the canvas until the next press anywhere in CanvasHost; [] clears. The done capsule's View uses it. */
  highlightNodeIds?: (ids: readonly string[]) => void;
  /** The dock pinned or unpinned (CanvasHost hides the docked Inspector while pinned: one right slot, dock.md §3 S7). */
  onPinnedChange?: (pinned: boolean) => void;
  /** The dock opened or closed. */
  onOpenChange?: (open: boolean) => void;
  /** Bump to unpin and close the dock (the Inspect toggle). */
  closeRequest?: number;
  /** Width the open canvas sidebar takes on wide screens in px (0 when closed or a sheet): the Direction card sits beside
   * it and remix lands right of it. */
  trayWidth?: number;
  /** Space the canvas's left rail and an open column take, in px: the floating chat box centres right of it (0 on
   * phones, where the dock spans the screen). The dock still anchors on the whole layer. */
  dockLeft?: number;
  railHeight?: number;
  /** Phones: the left edge of the canvas chips (Get direction), right of the left rail. */
  phoneLeft?: number;
}

/** A node Remix can use: an image, or a video with a poster; never a running or failed placeholder. */
export function isRemixable(n: CanvasItemNode): boolean {
  if (n.genStatus) return false;
  return n.itemKind === "image" || (n.itemKind === "video" && !!n.cache.cover);
}

const SUGGESTIONS = ["What is on this canvas?", "Find three references like the selection and place them", "Arrange the selection in a row"];

/**
 * The screen centre of the largest canvas area the open dock panel leaves free (above it, left of it or right of it).
 * The plain centre when the dock is closed. `w` already excludes a pinned column; `left` is the open canvas
 * sidebar's width (W2-4a): nothing lands under it.
 */
export function clearOfDock(w: number, h: number, panel: Pick<DOMRect, "top" | "left" | "right" | "width" | "height"> | null, left = 0): { x: number; y: number } {
  const centre = { x: left + (w - left) / 2, y: h / 2 };
  if (!panel || panel.width <= 0 || panel.height <= 0) return centre;
  const covers = panel.left < centre.x && panel.right > centre.x && panel.top < centre.y;
  if (!covers) return centre;
  const pr = Math.max(panel.right, left);
  const regions = [
    { x: left, y: 0, w: w - left, h: panel.top },
    { x: left, y: 0, w: panel.left - left, h },
    { x: pr, y: 0, w: w - pr, h },
  ].filter((r) => r.w > 0 && r.h > 0);
  const best = regions.reduce<(typeof regions)[number] | null>((a, r) => (!a || r.w * r.h > a.w * a.h ? r : a), null);
  return best ? { x: best.x + best.w / 2, y: best.y + best.h / 2 } : centre;
}

/** The open dock's panel rect. The dock portals out of this layer, so it is read from the document (W2-4a fix 1, W6). */
function dockPanelRect(): DOMRect | null {
  return document.querySelector<HTMLElement>('[data-testid="agent-dock"] [data-testid="agent-panel"]')?.getBoundingClientRect() ?? null;
}

export function CanvasAgentLayer({ point, canvasId, doc, selectedNodeIds, nodes, viewport, focusNodes, highlightNodeIds, onPinnedChange, onOpenChange, closeRequest, trayWidth = 0, dockLeft = 0, railHeight = 0, phoneLeft }: CanvasAgentLayerProps) {
  const capabilities=useAgentCapabilities();
  const [pinned, setPinnedState] = useState(false);
  // getContext is memoised on canvasId only; it reads the pin state through this ref (slice 2G request b).
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const setPinned = useCallback(
    (p: boolean) => {
      setPinnedState(p);
      onPinnedChange?.(p);
    },
    [onPinnedChange],
  );
  const [prompt, setPrompt] = useState("");
  const layerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const gen = useGeneration({ scope: capabilities.generation ? `canvas:${canvasId}` : undefined });
  // W2-1b: count > 1 is N jobs under one cost confirm (count 1 and Remix stay on `gen`).
  const batch = useMakeBatch();
  // Loaded by the image form when it opens (not on page load); read here at click time.
  // W2-3: a recipe action filled the bar (RecipeMenu in the toolbar asks; recipe.ts builds). It wins over the selection
  // for mode, sources and placement until the bar closes, it is cleared, another action replaces it, its own run
  // starts, or its picture is no longer the one selected (B2).
  const [recipeIn, setRecipeIn] = useState<RecipeInput | null>(null);
  // Loaded by the image form when it opens (not on page load), or for a recipe; read here at click time.
  const genOptions = useGenOptions(capabilities.generation && (gen.flow.phase !== "idle" || !!recipeIn));
  // W6: built from the catalog as it is now, so a catalog that arrives late applies the record's choice then.
  const recipe = useMemo((): (Recipe & { key: number }) | null => (recipeIn ? { ...buildRecipe(recipeIn.action, recipeIn.anchor, recipeIn.record, genOptions, recipeIn.issues), key: recipeIn.key } : null), [recipeIn, genOptions]);
  // W5: the recipe's model and settings stay on the recipe; only a person's own change is stored (and kept here too).
  const [recipePick, setRecipePick] = useState<{ key: number; choice: GenChoice } | null>(null);
  const rememberedRecipeChoice = useStoredChoice(genOptions, recipe?.mode ?? "generate");
  const recipeChoice: GenChoice | null = recipe
    ? recipePick?.key === recipe.key
      ? genOptions
        ? resolveChoice(genOptions, recipe.mode, recipePick.choice)
        : recipePick.choice
      : recipe.choice ?? rememberedRecipeChoice
    : null;
  const recipeRequestFields = recipe ? recipeFields(recipe, genOptions, recipeChoice, canvasId) : null;
  const [makeRequest, setMakeRequest] = useState(0);
  const recipeSeq = useRef(0);
  /** The image field the cost confirm returns focus to (set when Generate or Remix asks for the price). */
  const promptField = useRef<HTMLElement | null>(null);
  const confirmOpener = useRef<HTMLElement | null>(null);
  const scope = useMemo(() => ({ type: "canvas" as const, canvasId }), [canvasId]);

  const selectedNodes = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    return selectedNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasItemNode => !!n);
  }, [nodes, selectedNodeIds]);
  // The items the agent will use: the selected ones, else every finished item on the canvas (same rule as the server).
  const inspiration = useMemo(() => {
    const finished = (n: CanvasItemNode) => !n.genStatus || n.genStatus === "success";
    return {
      selected: new Set(selectedNodes.filter(finished).map((n) => n.itemId)).size,
      onCanvas: new Set(nodes.filter(finished).map((n) => n.itemId)).size,
    };
  }, [nodes, selectedNodes]);
  const focus = useFocusScope(doc, selectedNodeIds);
  // A lock can change without a selection change or a new focus label.
  const frameId = capabilities.authorityKey === null && selectedNodeIds.length === 1 ? selectedNodeIds[0] : undefined;
  const frameName = useSyncExternalStore(
    useCallback((notify) => {
      doc?.on("update", notify);
      return () => { doc?.off("update", notify); };
    }, [doc]),
    () => {
      const f = doc && frameId ? getFrame(doc, frameId) : null;
      return f && !f.locked && f.sitePage === undefined && (f.makeType === "ad" || f.makeType === "motion") ? f.name || "Untitled" : null;
    },
    () => null,
  );
  const remixNodes = useMemo(() => selectedNodes.filter(isRemixable).slice(0, GEN_MAX_SOURCES), [selectedNodes]);
  const canRemix = remixNodes.length > 0;
  // One stub per selected item (frames and placeholders have no item to send).
  const stubs = useMemo((): Stub[] => {
    const seen = new Set<string>();
    const out: Stub[] = [];
    for (const n of selectedNodes) {
      if (n.genStatus || seen.has(n.itemId)) continue;
      seen.add(n.itemId);
      out.push({ id: n.itemId, label: n.cache.title || n.itemKind, cover: n.cache.cover });
    }
    return out;
  }, [selectedNodes]);

  // Latest values for the send-time context (the dock reads it when the user presses Enter).
  const live = useRef({ selectedNodes, selectedNodeIds, viewport, nodes, doc, trayWidth, railHeight });
  live.current = { selectedNodes, selectedNodeIds, viewport, nodes, doc, trayWidth, railHeight };
  const getContext = useCallback(
    (excluded: ReadonlySet<string>, checked?: SiteSelectionContext | null): AgentContext => {
      const { selectedNodes: sel, selectedNodeIds: ids, viewport: vp } = live.current;
      const usable = sel.filter((n) => !n.genStatus && !excluded.has(n.itemId));
      const dropped = new Set(sel.filter((n) => excluded.has(n.itemId)).map((n) => n.id));
      const picks = getPicks(canvasId).filter((p) => !excluded.has(p.itemId));
      // After the send check, exactly the selection it validated (or none); otherwise the store's.
      const siteSelection = checked === undefined ? getSiteSelection() : checked;
      // The world band the person can see clear of the open dock and the pinned column: place_item lands in it.
      const w = window.innerWidth - (pinnedRef.current && window.innerWidth >= 640 ? PIN_WIDTH : 0);
      const panel = dockPanelRect();
      const visible = visibleBand(vp, w, window.innerHeight, panel, live.current.railHeight, live.current.trayWidth);
      return {
        surface: "canvas",
        // Every selected id, frames and native layers included: the agent reads them with get_selection (audit 2026-12-09 #99).
        selectedNodeIds: ids.filter((id) => !dropped.has(id)).slice(0, 200),
        itemIds: [...new Set(usable.map((n) => n.itemId))].slice(0, 200),
        viewport: { x: vp.x, y: vp.y, zoom: vp.zoom },
        ...(visible ? { visible } : {}),
        ...(picks.length ? { picks: [...picks] } : {}),
        ...(siteSelection ? { siteSelection } : {}),
      };
    },
    [canvasId],
  );

  // S2b: a picked site element goes with a message only if it still holds at send (recheck.ts, a fresh state read).
  const qc = useQueryClient();
  const checkSend = useCallback(
    () =>
      recheckSiteSelection({
        canvasId,
        doc,
        selectedNodeIds: () => live.current.selectedNodeIds,
        readState: (makeId) => siteApi.state(makeId).then((s) => (qc.setQueryData(siteKey(makeId), s), s)),
      }),
    [canvasId, doc, qc],
  );

  // The site start card in an empty frame sends through this chat with this context, narrowed to its frame (S2a).
  // The start card sends only where this page has the canvas chat (W13): no dock, no registration.
  const chatOn = capabilities.agent;
  useEffect(() => (chatOn ? registerCanvasChat(canvasId, () => getContext(new Set())) : undefined), [chatOn, canvasId, getContext]);

  // W2-3: a recipe action from the toolbar. The record is read from the item (provenance.generation); each record
  // source is checked through the server's source check, so a source it cannot send is said, not sent. Only the newest
  // action applies, and only while its picture is still the one selected (B1): a selection change, a closed bar, another
  // canvas or an unmount drops a read still running.
  const genOn = capabilities.agent && capabilities.generation;
  useEffect(() => {
    if (!genOn) return;
    const off = onRecipeRequest((r: RecipeRequest) => {
      if (r.canvasId !== canvasId) return;
      const seq = ++recipeSeq.current;
      void (async () => {
        const record = r.item?.provenance.generation ?? null;
        if (!cachedGenOptions()) await refreshGenOptions();
        const wanted = record && (r.action === "rerun" || r.action === "variations") ? recordSources(record) : [];
        const checked = await Promise.all(wanted.map((s) => checkSource(s.itemId, s.part ?? null)));
        if (seq !== recipeSeq.current) return;
        // The live anchor, read now: the picture asked about must still be the one selected, the same item in the same place.
        const { doc: d, selectedNodeIds: ids, nodes: ns } = live.current;
        if (anchorKeyOf(recipeAnchor(d, ids, new Map(ns.map((n) => [n.id, n])))) !== anchorKeyOf(r.anchor)) return;
        const issues = new Map(wanted.flatMap((s, i) => (checked[i] ? [[recipeSourceKey(s), checked[i]!] as const] : [])));
        gen.cancelPending();
        batch.reset();
        const built = buildRecipe(r.action, r.anchor, record, cachedGenOptions(), issues);
        setPrompt(built.prompt);
        setRecipeIn({ key: seq, action: r.action, anchor: r.anchor, record, issues });
        setMakeRequest((n) => n + 1);
      })();
    });
    return () => {
      off();
      recipeSeq.current++;
    };
  }, [genOn, canvasId, gen.cancelPending, batch.reset]);

  /** End the recipe and drop an estimate it asked that is not yet approved. The prompt stays as the person has it. */
  const endRecipe = useCallback(() => {
    recipeSeq.current++;
    gen.cancelPending();
    batch.reset();
    setRecipeIn(null);
  }, [gen.cancelPending, batch.reset]);
  // B1, B2: another selection, a deleted or undone picture, or a peer's replace under the same id ends the recipe and
  // drops any read still running.
  const anchorNow = useLiveAnchorKey(doc, selectedNodeIds, nodes);
  const recipeAnchorKey = recipeIn ? anchorKeyOf(recipeIn.anchor) : null;
  useEffect(() => {
    recipeSeq.current++;
  }, [anchorNow]);
  useEffect(() => {
    if (recipeAnchorKey !== null && recipeAnchorKey !== anchorNow) endRecipe();
  }, [recipeAnchorKey, anchorNow, endRecipe]);

  /** Where the server puts the placeholder: right of the remixed nodes, else the middle of the free canvas. */
  const target = (mode: "generate" | "remix", r: Recipe | null = null) => {
    const w = typeof window !== "undefined" ? window.innerWidth - (pinned && window.innerWidth >= 640 ? PIN_WIDTH : 0) : 1280;
    const h = typeof window !== "undefined" ? window.innerHeight : 800;
    // Clear of the open dock panel, so the new node and its hover outline are not hidden behind it (review WARN 10).
    const panel = typeof document !== "undefined" ? dockPanelRect() : null;
    // A recipe from a free card lands beside the card (a frame picture's recipe targets its frame: see start()).
    const anchorNode = r ? nodes.find((n) => n.id === r.anchor.nodeId) : undefined;
    const besides = r ? (anchorNode ? [anchorNode] : []) : mode === "remix" ? remixNodes : [];
    if (besides.length) {
      const right = Math.max(...besides.map((n) => n.left + (n.width * (n.scaleX || 1)) / 2));
      const want = { x: right + 200, y: besides[0]!.top };
      // Right of the source while that is in the free band; else the nearest point in it (W2-4a fix 1, W6).
      const band = visibleBand(viewport, w, h, panel, railHeight, trayWidth);
      const at = band
        ? { x: Math.min(Math.max(want.x, band.x), band.x + band.width), y: Math.min(Math.max(want.y, band.y), band.y + band.height) }
        : want;
      return { canvasId, x: Math.round(at.x), y: Math.round(at.y) };
    }
    const c = screenToWorld(viewport, clearOfDock(w, h - railHeight, panel, trayWidth));
    return { canvasId, x: Math.round(c.x), y: Math.round(c.y) };
  };

  // An unresolved single start blocks both count paths. A known-unused key can retry through its status pill.
  const held = gen.flow.phase === "held" || gen.flow.phase === "retry" || batch.held;
  /** The draft a count-1 run was asked with: only that draft is cleared when its job finishes (W5; W2-3 W7). */
  const genDraft = useRef<number | null>(null);
  // Every change to the prompt is a new draft, so a finished job never clears a draft typed after its ask.
  const promptRev = useRef(0);
  useEffect(() => {
    promptRev.current++;
  }, [prompt]);
  const start = (asked: "generate" | "remix", n = 1) => {
    if (held) return;
    const text = prompt.trim();
    if (!text) return inputRef.current?.focus();
    // A recipe sets the mode and sources (its record's, or the picture as the source), not the selection.
    const r = recipe;
    const mode = r?.mode ?? asked;
    const table = cachedGenOptions();
    let req: GenEstimateRequest;
    if (r && recipeRequestFields) {
      // Preview and confirmation use the exact fields and picker choice resolved for this render.
      const fields = recipeRequestFields;
      req = { prompt: text, canvas: fields.canvas ?? target(mode, r), ...fields };
      // A frame takes one picture (B4).
      if (r.anchor.frameId) n = 1;
    } else {
      const sources: GenSource[] = mode === "remix" ? remixNodes.map((nd) => ({ itemId: nd.itemId, part: nd.part ?? null })) : [];
      // The remembered model and level, checked against the table (no table yet: the server's defaults).
      const choice = table ? choiceFields(resolveChoice(table, mode, storedChoice())) : {};
      req = { mode, prompt: text, sources, canvas: target(mode), ...choice };
    }
    promptField.current = inputRef.current?.closest('[data-testid="agent-dock"]')?.querySelector<HTMLElement>('[data-testid="prompt-input"]') ?? null;
    const active = document.activeElement;
    // A modal sheet gives focus back to its invoking control. A pointer that left no focus returns to the image field.
    confirmOpener.current = active instanceof HTMLElement && active.closest('[aria-modal="true"][data-testid="agent-dock"]')
      && active.matches('[data-testid="prompt-generate"], [data-testid="remix-button"]') ? active : promptField.current;
    batch.reset();
    const path = (mode === "generate" || r) && n > 1 ? "batch" : "gen";
    // Which recipe this ask belongs to (B3): only that recipe ends when this path starts.
    recipeAsk.current = r ? { key: r.key, path } : null;
    if (path === "batch") {
      // One confirm at a time: a count-1 estimate still open is dropped.
      gen.cancelPending();
      void batch.ask(req, n);
    } else {
      genDraft.current = promptRev.current;
      void gen.ask(req);
    }
  };

  // B3: the recipe ends when its own run starts (its count-1 start, or its batch run), on the transition into a started
  // phase after its ask; a run that finished earlier (done stays) does not end a later recipe.
  const recipeAsk = useRef<{ key: number; path: "gen" | "batch" } | null>(null);
  const genStarted = gen.flow.phase === "running" || gen.flow.phase === "done" || gen.flow.phase === "held";
  const batchStarted = batch.batch.phase === "starting";
  const wasStarted = useRef({ gen: genStarted, batch: batchStarted });
  useEffect(() => {
    const was = wasStarted.current;
    wasStarted.current = { gen: genStarted, batch: batchStarted };
    const ask = recipeAsk.current;
    if (!ask) return;
    if ((ask.path === "gen" && genStarted && !was.gen) || (ask.path === "batch" && batchStarted && !was.batch)) {
      recipeAsk.current = null;
      setRecipeIn((cur) => (cur?.key === ask.key ? null : cur));
    }
  }, [genStarted, batchStarted]);

  /**
   * A request with a new choice. A recipe's free-canvas request asks its aspect by size at the level (B5), so a new
   * level gives a new size; other requests keep theirs.
   */
  const withChoice = (req: GenEstimateRequest, c: GenChoice): GenEstimateRequest => {
    const next: GenEstimateRequest = { ...req, model: c.model, resolution: c.resolution ?? undefined, quality: c.quality ?? undefined };
    if (!recipe || recipe.anchor.frameId || !recipe.aspect) return next;
    const size = recipeSize(genOptions, c, recipe.aspect);
    return size ? { ...next, ...size } : next;
  };

  const flow = gen.flow;
  const shown = flow.phase === "confirm" || flow.phase === "starting" ? flow.estimate : flow.phase === "stale" ? flow.estimate : null;
  const confirmTitle =
    flow.phase === "confirm" || flow.phase === "starting" || flow.phase === "stale"
      ? flow.req.mode === "remix"
        ? `Remix ${flow.req.sources.length} ${flow.req.sources.length === 1 ? "image" : "images"}`
        : "Generate an image"
      : "";
  // A prompt edit while the cost confirm is open drops that estimate (G-A3): Generate prices the new text.
  const pendingPrompt = flow.phase === "confirm" || flow.phase === "stale" ? flow.req.prompt : null;
  useEffect(() => {
    if (pendingPrompt !== null && prompt.trim() !== pendingPrompt) gen.cancelPending();
  }, [prompt, pendingPrompt, gen.cancelPending]);
  // The same for the count > 1 confirm: a prompt edit drops its N estimates.
  const b = batch.batch;
  const batchPrompt = b.phase === "confirm" || b.phase === "estimating" ? b.req.prompt : null;
  useEffect(() => {
    if (batchPrompt !== null && prompt.trim() !== batchPrompt) batch.reset();
  }, [prompt, batchPrompt, batch.reset]);
  // A finished count-1 run clears its own prompt once: a newer prompt, or one an open batch confirm priced, is kept (W5).
  const doneJob = gen.flow.phase === "done" && gen.flow.job.status === "success" ? gen.flow.job.id : null;
  const batchOpen = useRef(false);
  batchOpen.current = b.phase === "estimating" || b.phase === "confirm" || b.phase === "starting";
  useEffect(() => {
    if (!doneJob) return;
    const mine = genDraft.current;
    genDraft.current = null;
    if (mine === null || batchOpen.current) return;
    if (promptRev.current === mine) setPrompt("");
  }, [doneJob]);

  // ---- result cards (slice 1Y): Place on this doc, hover outlines the item's live nodes (Open is the thread's own)
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  /** The card under the pointer (or focused): Place re-outlines it so the new node lights up without a new hover. */
  const hoveredRef = useRef<ResultCardItem | null>(null);
  const cardActions = useMemo((): ResultCardActions => {
    const liveNodeIds = (card: ResultCardItem) => {
      const all = nodesRef.current;
      const live = new Set(all.map((n) => n.id));
      const ids = new Set(all.filter((n) => n.itemId === card.itemId).map((n) => n.id));
      for (const id of card.nodeIds ?? []) if (live.has(id)) ids.add(id);
      return [...ids];
    };
    return {
      async place(card) {
        if (!doc) throw new Error("the canvas is not loaded yet");
        const item = await fetchItem(card.itemId);
        if (!item) throw new Error("the item no longer exists");
        const s = summaryFromItem(item);
        const at = target("generate");
        const placed = placeItemFree(doc, { itemId: s.id, itemKind: s.kind, x: at.x, y: at.y, name: s.title, cache: cacheFromSummary(s), parts: item.canvas.parts }, LOCAL);
        // Still on the card: outline what it shows now, the new node included (the click itself cleared the outline,
        // and the node list prop has not caught up yet).
        if (hoveredRef.current?.itemId === card.itemId) highlightNodeIds?.([...new Set([...liveNodeIds(card), placed])]);
      },
      hover(card) {
        hoveredRef.current = card;
        highlightNodeIds?.(card ? liveNodeIds(card) : []);
      },
    };
    // target() reads the viewport, pin state and canvas insets through its closure.
  }, [doc, highlightNodeIds, viewport, pinned, trayWidth, railHeight]);

  const busy = gen.flow.phase === "estimating" || gen.flow.phase === "starting";
  const batchBusy = b.phase === "estimating" || b.phase === "starting";
  const busyMode = busy && "req" in gen.flow ? gen.flow.req.mode : batchBusy ? "generate" : null;
  // A cost confirm or a start is open: the bar's live price waits.
  const makePaused = flow.phase === "confirm" || flow.phase === "stale" || busy || b.phase === "confirm" || batchBusy;
  const count = focus?.via === "selected" && focus.frameCount === 1 ? `Frame: ${focus.frames[0]?.name || "Untitled"}` : inspiration.selected ? `${inspiration.selected} selected` : null;

  // The item view (/i/<id>) opens over the canvas: the dock steps out under it, not over it (review BLOCK 1).
  const itemOpen = unscopedPath(usePathname() ?? "/")?.startsWith("/i/") ?? false;
  return (
    <div data-testid="agent-layer" ref={layerRef} style={{ bottom: railHeight }} className="pointer-events-none absolute inset-0 z-30">
      <PanelCanvas.Provider value={{ doc, canvasId, frameId: doc ? chatFrameId(doc, selectedNodeIds) : null, focusNodes }}>
        <ResultCardActionsContext.Provider value={cardActions}>
        {capabilities.agent?<DockShell
          key={canvasId}
          loopTargetExists={capabilities.authorityKey === null ? id => !!doc && !!(getFrame(doc, id) || getCard(doc, id)) : undefined}
          scope={scope}
          frame={frameId && frameName ? { id: frameId, name: frameName } : undefined}
          point={point}
          checkSend={() => {
            if (gen.flow.phase === "error") gen.reset();
            return checkSend();
          }}
          title={`Canvas ${canvasId}`}
          getContext={getContext}
          suggestions={SUGGESTIONS}
          stubs={stubs}
          contextLine={<CanvasContextChip selected={inspiration.selected} onCanvas={inspiration.onCanvas} scope={focus}
            reveal={selectedNodeIds.length && focusNodes ? () => focusNodes(selectedNodeIds) : undefined} />}
          countLabel={count}
          placeholder="Ask, or describe what to make"
          anchorRef={layerRef}
          insetLeft={dockLeft}
          bottom={{ wide: 24, narrow: 16 }}
          canPin
          kbd="A"
          hotkey
          hidden={itemOpen}
          onViewPlaced={(ids) => {
            focusNodes?.(ids);
            highlightNodeIds?.(ids);
          }}
          inputRef={inputRef}
          onPinnedChange={setPinned}
          onOpenChange={onOpenChange}
          closeRequest={closeRequest}
          makeRequest={makeRequest}
          make={capabilities.generation?{
            value: prompt,
            setValue: value => {
              if (gen.flow.phase === "error") gen.reset();
              setPrompt(value);
            },
            canRemix,
            remixCount: remixNodes.length,
            busyMode,
            held,
            onGenerate: (n) => start("generate", n),
            onRemix: () => start("remix"),
            onClose: endRecipe,
            recipe: recipe && recipeRequestFields
              ? {
                  key: recipe.key,
                  fields: recipeRequestFields,
                  choice: recipeChoice,
                  aspect: recipe.aspect,
                  count: recipe.count,
                  maxCount: recipe.anchor.frameId ? 1 : undefined,
                  line: recipeLine(recipe),
                  note: recipe.notes.length ? recipe.notes.join(" ") : null,
                  onClear: () => {
                    endRecipe();
                    inputRef.current?.closest('[data-testid="agent-dock"]')?.querySelector<HTMLElement>('[data-testid="prompt-input"]')?.focus();
                  },
                }
              : null,
            selectPrompt: recipe?.action === "remix",
            paused: makePaused,
            scope: canvasId,
            // A held batch says so in its status pill (with "I checked"), not twice.
            message: b.phase === "done" && !b.held ? { text: b.message, error: b.error } : null,
            // A new count drops a confirm priced for the old one.
            onCount: () => {
              gen.cancelPending();
              if (b.phase === "confirm" || b.phase === "estimating" || b.phase === "done") batch.reset();
            },
            // Any edit invalidates the shown estimate (G-A3): a new choice re-prices the open confirm.
            onChoice: (c) => {
              if (gen.flow.phase === "error") gen.reset();
              if (recipe) setRecipePick({ key: recipe.key, choice: c });
              if (b.phase === "confirm" || b.phase === "estimating" || b.phase === "done") batch.reset();
              const f = gen.flow;
              if ((f.phase !== "confirm" && f.phase !== "stale") || !f.estimate) return;
              const r = genOptions ? resolveChoice(genOptions, f.req.mode, c) : c;
              gen.change(withChoice(f.req, r), f.estimate);
            },
          }:undefined}
          confirm={
            capabilities.generation && (b.phase === "confirm" || b.phase === "starting") ? (
              <EstimateConfirm
                estimate={b.cards[0]!.estimate}
                title={`${b.req.mode === "remix" ? "Remix" : "Generate"} ${b.cards.length} images`}
                busy={b.phase === "starting"}
                options={genOptions}
                mode={b.req.mode}
                count={b.cards.length}
                total={batchTotal(b.cards)}
                lines={sameQuotes(b.cards.map((c) => c.estimate)) ? undefined : b.cards.map((c) => c.estimate)}
                quotes={b.cards.map((c) => c.estimate)}
                returnRef={confirmOpener}
                onRun={() => void batch.run()}
                onCancel={() => {
                  batch.reset();
                  (promptField.current?.isConnected ? promptField.current : inputRef.current)?.focus();
                }}
              />
            ) : capabilities.generation && shown && (flow.phase === "confirm" || flow.phase === "starting" || flow.phase === "stale") ? (
              <EstimateConfirm
                estimate={shown}
                title={confirmTitle}
                note={flow.phase === "confirm" ? flow.note : null}
                busy={flow.phase === "starting"}
                stale={flow.phase === "stale"}
                error={flow.phase === "stale" ? flow.error : null}
                options={genOptions}
                mode={flow.req.mode}
                choice={choiceOf(flow.req, flow.phase === "stale" ? null : shown)}
                onChoice={(c) => {
                  storeChoice(c);
                  if (recipe) setRecipePick({ key: recipe.key, choice: c });
                  gen.change(withChoice(flow.req, c), shown);
                }}
                returnRef={confirmOpener}
                onRun={() => void gen.run()}
                onCancel={() => {
                  gen.reset();
                  // The trap returns to a connected opener. If the image form closed, use the chat composer.
                  (promptField.current?.isConnected ? promptField.current : inputRef.current)?.focus();
                }}
              />
            ) : null
          }
          status={
            // No wrapper when neither pill has anything to show (NN1).
            capabilities.generation && (showsStatus(gen.flow) || batch.sent.length > 0 || batch.held) ? (
              <div data-testid="make-status-slot" className="flex flex-col items-center gap-1.5">
                <GenerationStatus flow={gen.flow} where="canvas" onDismiss={gen.reset} onClearHeld={gen.clearHeld} onRetry={gen.retry} />
                <MakeBatchStatus sent={batch.sent} held={batch.held} heldText={b.phase === "done" && b.held ? b.message : null} onClearHeld={batch.clearHeld} onDismiss={batch.dismiss} />
              </div>
            ) : null
          }
        />:null}
        {itemOpen ? null : <GetDirection itemIds={selectedItemIds(nodes, selectedNodeIds)} leftInset={trayWidth} phoneLeft={phoneLeft} />}
        </ResultCardActionsContext.Provider>
      </PanelCanvas.Provider>
    </div>
  );
}

/**
 * Preview of what the next message takes as inspiration (the server decides again at send time; inspiration.ts). With
 * a selection the scope words apply (scopeText: "Frame: Spring ad · 3 layers"), never "N items on this canvas".
 */
export function canvasContextText(selected: number, onCanvas: number, scope: AgentFocusScope | null): string {
  if (scope) return scopeText(scope, { items: selected, onCanvas });
  return selected
    ? `Using ${selected} selected`
    : onCanvas
      ? `Using ${onCanvas} ${onCanvas === 1 ? "item" : "items"} on this canvas`
      : "Sees this canvas and your library";
}

function CanvasContextChip({ selected, onCanvas, scope, reveal }: { selected: number; onCanvas: number; scope: AgentFocusScope | null; reveal?: () => void }) {
  const pick = useSiteSelectionEntry()?.selection;
  const target = pick ? [pick.tag, pick.text.trim() || pick.stashId].join(" · ") : null;
  const label = [target, canvasContextText(selected, onCanvas, scope)].filter(Boolean).join(" · ");
  if (reveal) return (
    <button type="button" data-testid="agent-context" onClick={reveal} aria-live="polite"
      aria-label={`Show selection · ${label}`} title={label}
      className="min-w-0 truncate text-left text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
      {label}
    </button>
  );
  return (
    <p data-testid="agent-context" role="status" tabIndex={0} aria-label={label} title={label} aria-live="polite"
      className="min-w-0 truncate text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">
      {label}
    </p>
  );
}
