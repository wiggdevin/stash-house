"use client";
import { focusScope, getCard, getFrame, getLivePanel, LOCAL, placeItemFree } from "@stash/doc";
import { GEN_MAX_SOURCES, unscopedPath, type AgentContext, type AgentFocusScope, type CanvasItemNode, type GenEstimateRequest, type GenerationProvenance, type GenSource } from "@stash/schema";
import { useQueryClient } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { fetchItem } from "@/canvas/CanvasNode";
import type { PointControl } from "@/canvas/FramePoint";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";
import { screenToWorld, type Viewport } from "@/canvas/viewport";
import { PanelCanvas } from "@/genui";
import { GetDirection, selectedItemIds } from "@/inspo/GetDirection";
import { selectedFrame } from "@/maker/MakerPanelHost";
import { getPicks } from "@/maker/picks";
import { siteApi } from "@/maker/site/client";
import { recheckSiteSelection } from "@/maker/site/recheck";
import { getSiteSelection, useSiteSelectionEntry, type SiteSelectionContext } from "@/maker/site/selection-store";
import { registerCanvasChat } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";
import { useAgentCapabilities } from "./capabilities";
import { AgentHttpError, previewEstimate } from "./client";
import { DockShell, PIN_WIDTH, type Stub } from "./dock/DockShell";
import { visibleBand } from "./dock/visibleBand";
import { EstimateConfirm } from "./EstimateConfirm";
import { GenerationStatus, MakeBatchStatus, showsStatus } from "./GenerationStatus";
import { cachedGenOptions, choiceFields, choiceOf, refreshGenOptions, resolveChoice, storeChoice, storedChoice, useGenOptions, useStoredChoice, type GenChoice } from "./genOptions";
import { batchTotal, sameQuotes, useMakeBatch } from "./makeBar";
import { buildRecipe, recipeFields, recipeLine, recipeSize, recipeSourceKey, recordSources, type Recipe, type RecipeAction, type RecipeAnchor, type SourceIssue } from "./recipe";
import { anchorKeyOf, onRecipeRequest, recipeAnchor, type RecipeRequest } from "./RecipeMenu";
import { scopeText } from "./thread";
import { ResultCardActionsContext, type ResultCardActions } from "./thread/actions";
import type { ResultCardItem } from "./thread/ResultCard";
import { useGeneration } from "./useGeneration";

function useDocSnap<T>(doc: Y.Doc | null, read: () => T, server: T): T {
  const subscribe = useCallback((fn: () => void) => (!doc ? () => {} : (doc.on("update", fn), () => doc.off("update", fn))), [doc]);
  return useSyncExternalStore(subscribe, read, () => server);
}

export function chatFrameId(doc: Y.Doc, selectedNodeIds: string[]): string | null {
  const direct = selectedFrame(doc, selectedNodeIds)?.id;
  if (direct) return direct;
  const target = selectedNodeIds.length === 1 ? getLivePanel(doc, selectedNodeIds[0]!)?.targetIds[0] : null;
  return target && getFrame(doc, target) ? target : null;
}

export function useFocusScope(doc: Y.Doc | null, selectedNodeIds: readonly string[]): AgentFocusScope | null {
  const key = selectedNodeIds.join("\n");
  const json = useDocSnap(doc, useCallback(() => JSON.stringify(doc && key ? focusScope(doc, key.split("\n")) : null), [doc, key]), "null");
  return useMemo(() => JSON.parse(json) as AgentFocusScope | null, [json]);
}

async function checkSource(itemId: string, part: string | null): Promise<SourceIssue | null> {
  let reason: SourceIssue["reason"] | null = null;
  try { await previewEstimate({ mode: "remix", prompt: "source check", sources: [{ itemId, part }] }); } catch (e) {
    const code = e instanceof AgentHttpError ? e.code : null;
    reason = code === "source_not_found" ? "gone" : code === "source_not_image" ? "not-image" : "unchecked";
  }
  if (!reason) return null;
  const item = reason === "gone" && !part ? null : await fetchItem(itemId).catch(() => null);
  const name = item?.title ? `"${item.title.slice(0, 60)}"` : "a source image";
  return { reason, name: part ? `${name} · ${part}` : name };
}

type RecipeInput = { key: number; action: RecipeAction; anchor: RecipeAnchor; record: GenerationProvenance | null; issues: ReadonlyMap<string, SourceIssue> };
export interface CanvasAgentLayerProps {
  point?: PointControl; canvasId: string; doc: Y.Doc | null; selectedNodeIds: string[]; nodes: CanvasItemNode[]; viewport: Viewport;
  focusNodes?: (ids: readonly string[]) => void; highlightNodeIds?: (ids: readonly string[]) => void;
  onPinnedChange?: (pinned: boolean) => void; onOpenChange?: (open: boolean) => void;
  closeRequest?: number; trayWidth?: number; dockLeft?: number; railHeight?: number; phoneLeft?: number;
}

export const isRemixable = (n: CanvasItemNode): boolean => !n.genStatus && (n.itemKind === "image" || (n.itemKind === "video" && !!n.cache.cover));
const SUGGESTIONS = ["What is on this canvas?", "Find three references like the selection and place them", "Arrange the selection in a row"];
const dockPanelRect = () => document.querySelector<HTMLElement>('[data-testid="agent-dock"] [data-testid="agent-panel"]')?.getBoundingClientRect() ?? null;

export function clearOfDock(w: number, h: number, panel: Pick<DOMRect, "top" | "left" | "right" | "width" | "height"> | null, left = 0): { x: number; y: number } {
  const centre = { x: left + (w - left) / 2, y: h / 2 };
  if (!panel || panel.width <= 0 || panel.height <= 0 || !(panel.left < centre.x && panel.right > centre.x && panel.top < centre.y)) return centre;
  const pr = Math.max(panel.right, left);
  const regions = [{ x: left, y: 0, w: w - left, h: panel.top }, { x: left, y: 0, w: panel.left - left, h }, { x: pr, y: 0, w: w - pr, h }].filter((r) => r.w > 0 && r.h > 0);
  const best = regions.reduce<(typeof regions)[number] | null>((a, r) => (!a || r.w * r.h > a.w * a.h ? r : a), null);
  return best ? { x: best.x + best.w / 2, y: best.y + best.h / 2 } : centre;
}

export function CanvasAgentLayer({ point, canvasId, doc, selectedNodeIds, nodes, viewport, focusNodes, highlightNodeIds, onPinnedChange, onOpenChange, closeRequest, trayWidth = 0, dockLeft = 0, railHeight = 0, phoneLeft }: CanvasAgentLayerProps) {
  const capabilities = useAgentCapabilities(), [pinned, setPinnedState] = useState(false), pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const setPinned = useCallback((p: boolean) => { setPinnedState(p); onPinnedChange?.(p); }, [onPinnedChange]);
  const [prompt, setPrompt] = useState(""), layerRef = useRef<HTMLDivElement>(null), inputRef = useRef<HTMLTextAreaElement>(null);
  const gen = useGeneration({ scope: capabilities.generation ? `canvas:${canvasId}` : undefined }), batch = useMakeBatch();
  const [recipeIn, setRecipeIn] = useState<RecipeInput | null>(null);
  const genOptions = useGenOptions(capabilities.generation && (gen.flow.phase !== "idle" || !!recipeIn));
  const recipe = useMemo((): (Recipe & { key: number }) | null => (recipeIn ? { ...buildRecipe(recipeIn.action, recipeIn.anchor, recipeIn.record, genOptions, recipeIn.issues), key: recipeIn.key } : null), [recipeIn, genOptions]);
  const [recipePick, setRecipePick] = useState<{ key: number; choice: GenChoice } | null>(null);
  const rememberedRecipeChoice = useStoredChoice(genOptions, recipe?.mode ?? "generate");
  const recipeChoice: GenChoice | null = recipe ? (recipePick?.key === recipe.key ? (genOptions ? resolveChoice(genOptions, recipe.mode, recipePick.choice) : recipePick.choice) : (recipe.choice ?? rememberedRecipeChoice)) : null;
  const recipeRequestFields = recipe ? recipeFields(recipe, genOptions, recipeChoice, canvasId) : null;
  const [makeRequest, setMakeRequest] = useState(0), recipeSeq = useRef(0), promptField = useRef<HTMLElement | null>(null), confirmOpener = useRef<HTMLElement | null>(null);
  const scope = useMemo(() => ({ type: "canvas" as const, canvasId }), [canvasId]);

  const selectedNodes = useMemo(() => { const byId = new Map(nodes.map((n) => [n.id, n])); return selectedNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasItemNode => !!n); }, [nodes, selectedNodeIds]);
  const inspiration = useMemo(() => { const fin = (n: CanvasItemNode) => !n.genStatus || n.genStatus === "success"; return { selected: new Set(selectedNodes.filter(fin).map((n) => n.itemId)).size, onCanvas: new Set(nodes.filter(fin).map((n) => n.itemId)).size }; }, [nodes, selectedNodes]);
  const focus = useFocusScope(doc, selectedNodeIds);
  const frameId = capabilities.authorityKey === null && selectedNodeIds.length === 1 ? selectedNodeIds[0] : undefined;
  const frameName = useDocSnap(doc, () => {
    const f = doc && frameId ? getFrame(doc, frameId) : null;
    return f && !f.locked && f.sitePage === undefined && (f.makeType === "ad" || f.makeType === "motion") ? f.name || "Untitled" : null;
  }, null);
  const remixNodes = useMemo(() => selectedNodes.filter(isRemixable).slice(0, GEN_MAX_SOURCES), [selectedNodes]);
  const stubs = useMemo((): Stub[] => {
    const seen = new Set<string>(), out: Stub[] = [];
    for (const n of selectedNodes) if (!n.genStatus && !seen.has(n.itemId)) { seen.add(n.itemId); out.push({ id: n.itemId, label: n.cache.title || n.itemKind, cover: n.cache.cover }); }
    return out;
  }, [selectedNodes]);

  const live = useRef({ selectedNodes, selectedNodeIds, viewport, nodes, doc, trayWidth, railHeight });
  live.current = { selectedNodes, selectedNodeIds, viewport, nodes, doc, trayWidth, railHeight };
  const getContext = useCallback((excluded: ReadonlySet<string>, checked?: SiteSelectionContext | null): AgentContext => {
    const { selectedNodes: sel, selectedNodeIds: ids, viewport: vp } = live.current;
    const usable = sel.filter((n) => !n.genStatus && !excluded.has(n.itemId)), dropped = new Set(sel.filter((n) => excluded.has(n.itemId)).map((n) => n.id));
    const picks = getPicks(canvasId).filter((p) => !excluded.has(p.itemId)), siteSelection = checked === undefined ? getSiteSelection() : checked;
    const w = window.innerWidth - (pinnedRef.current && window.innerWidth >= 640 ? PIN_WIDTH : 0);
    const visible = visibleBand(vp, w, window.innerHeight, dockPanelRect(), live.current.railHeight, live.current.trayWidth);
    return { surface: "canvas", selectedNodeIds: ids.filter((id) => !dropped.has(id)).slice(0, 200), itemIds: [...new Set(usable.map((n) => n.itemId))].slice(0, 200), viewport: { x: vp.x, y: vp.y, zoom: vp.zoom }, ...(visible ? { visible } : {}), ...(picks.length ? { picks: [...picks] } : {}), ...(siteSelection ? { siteSelection } : {}) };
  }, [canvasId]);

  const qc = useQueryClient();
  const checkSend = useCallback(() => recheckSiteSelection({ canvasId, doc, selectedNodeIds: () => live.current.selectedNodeIds, readState: (id) => siteApi.state(id).then((s) => (qc.setQueryData(siteKey(id), s), s)) }), [canvasId, doc, qc]);
  useEffect(() => (capabilities.agent ? registerCanvasChat(canvasId, () => getContext(new Set())) : undefined), [capabilities.agent, canvasId, getContext]);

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
        const { doc: d, selectedNodeIds: ids, nodes: ns } = live.current;
        if (anchorKeyOf(recipeAnchor(d, ids, new Map(ns.map((n) => [n.id, n])))) !== anchorKeyOf(r.anchor)) return;
        const issues = new Map(wanted.flatMap((s, i) => (checked[i] ? [[recipeSourceKey(s), checked[i]!] as const] : [])));
        gen.cancelPending(); batch.reset();
        setPrompt(buildRecipe(r.action, r.anchor, record, cachedGenOptions(), issues).prompt);
        setRecipeIn({ key: seq, action: r.action, anchor: r.anchor, record, issues });
        setMakeRequest((n) => n + 1);
      })();
    });
    return () => { off(); recipeSeq.current++; };
  }, [genOn, canvasId, gen.cancelPending, batch.reset]);

  const endRecipe = useCallback(() => { recipeSeq.current++; gen.cancelPending(); batch.reset(); setRecipeIn(null); }, [gen.cancelPending, batch.reset]);
  const selKey = selectedNodeIds.join("\n");
  const anchorNow = useDocSnap(doc, useCallback(() => anchorKeyOf(recipeAnchor(doc, selKey ? selKey.split("\n") : [], new Map(nodes.map((n) => [n.id, n])))), [doc, selKey, nodes]), "");
  const recipeAnchorKey = recipeIn ? anchorKeyOf(recipeIn.anchor) : null;
  useEffect(() => { recipeSeq.current++; }, [anchorNow]);
  useEffect(() => { if (recipeAnchorKey !== null && recipeAnchorKey !== anchorNow) endRecipe(); }, [recipeAnchorKey, anchorNow, endRecipe]);

  const target = (mode: "generate" | "remix", r: Recipe | null = null) => {
    const w = typeof window !== "undefined" ? window.innerWidth - (pinned && window.innerWidth >= 640 ? PIN_WIDTH : 0) : 1280;
    const h = typeof window !== "undefined" ? window.innerHeight : 800, panel = typeof document !== "undefined" ? dockPanelRect() : null;
    const anchorNode = r ? nodes.find((n) => n.id === r.anchor.nodeId) : undefined;
    const besides = r ? (anchorNode ? [anchorNode] : []) : mode === "remix" ? remixNodes : [];
    if (besides.length) {
      const right = Math.max(...besides.map((n) => n.left + (n.width * (n.scaleX || 1)) / 2)), want = { x: right + 200, y: besides[0]!.top };
      const band = visibleBand(viewport, w, h, panel, railHeight, trayWidth);
      const at = band ? { x: Math.min(Math.max(want.x, band.x), band.x + band.width), y: Math.min(Math.max(want.y, band.y), band.y + band.height) } : want;
      return { canvasId, x: Math.round(at.x), y: Math.round(at.y) };
    }
    const c = screenToWorld(viewport, clearOfDock(w, h - railHeight, panel, trayWidth));
    return { canvasId, x: Math.round(c.x), y: Math.round(c.y) };
  };

  const flow = gen.flow, b = batch.batch, held = flow.phase === "held" || flow.phase === "retry" || batch.held;
  const genDraft = useRef<number | null>(null), promptRev = useRef(0), recipeAsk = useRef<{ key: number; path: "gen" | "batch" } | null>(null);
  useEffect(() => { promptRev.current++; }, [prompt]);

  const start = (asked: "generate" | "remix", n = 1) => {
    if (held) return;
    const text = prompt.trim();
    if (!text) return inputRef.current?.focus();
    const r = recipe, mode = r?.mode ?? asked, table = cachedGenOptions();
    let req: GenEstimateRequest;
    if (r && recipeRequestFields) { req = { prompt: text, canvas: recipeRequestFields.canvas ?? target(mode, r), ...recipeRequestFields }; if (r.anchor.frameId) n = 1; }
    else {
      const sources: GenSource[] = mode === "remix" ? remixNodes.map((nd) => ({ itemId: nd.itemId, part: nd.part ?? null })) : [];
      req = { mode, prompt: text, sources, canvas: target(mode), ...(table ? choiceFields(resolveChoice(table, mode, storedChoice())) : {}) };
    }
    promptField.current = inputRef.current?.closest('[data-testid="agent-dock"]')?.querySelector<HTMLElement>('[data-testid="prompt-input"]') ?? null;
    const act = document.activeElement;
    confirmOpener.current = act instanceof HTMLElement && act.closest('[aria-modal="true"][data-testid="agent-dock"]') && act.matches('[data-testid="prompt-generate"], [data-testid="remix-button"]') ? act : promptField.current;
    batch.reset();
    const path = (mode === "generate" || r) && n > 1 ? "batch" : "gen";
    recipeAsk.current = r ? { key: r.key, path } : null;
    if (path === "batch") { gen.cancelPending(); void batch.ask(req, n); } else { genDraft.current = promptRev.current; void gen.ask(req); }
  };

  const genStarted = flow.phase === "running" || flow.phase === "done" || flow.phase === "held", batchStarted = b.phase === "starting";
  const wasStarted = useRef({ gen: genStarted, batch: batchStarted });
  useEffect(() => {
    const was = wasStarted.current; wasStarted.current = { gen: genStarted, batch: batchStarted };
    const ask = recipeAsk.current;
    if (ask && ((ask.path === "gen" && genStarted && !was.gen) || (ask.path === "batch" && batchStarted && !was.batch))) { recipeAsk.current = null; setRecipeIn((cur) => (cur?.key === ask.key ? null : cur)); }
  }, [genStarted, batchStarted]);

  const withChoice = (req: GenEstimateRequest, c: GenChoice): GenEstimateRequest => {
    const next: GenEstimateRequest = { ...req, model: c.model, resolution: c.resolution ?? undefined, quality: c.quality ?? undefined };
    const size = recipe && !recipe.anchor.frameId && recipe.aspect ? recipeSize(genOptions, c, recipe.aspect) : null;
    return size ? { ...next, ...size } : next;
  };

  const shown = flow.phase === "confirm" || flow.phase === "starting" || flow.phase === "stale" ? flow.estimate : null;
  const pendingPrompt = flow.phase === "confirm" || flow.phase === "stale" ? flow.req.prompt : null;
  const batchPrompt = b.phase === "confirm" || b.phase === "estimating" ? b.req.prompt : null;
  useEffect(() => {
    if (pendingPrompt !== null && prompt.trim() !== pendingPrompt) gen.cancelPending();
    if (batchPrompt !== null && prompt.trim() !== batchPrompt) batch.reset();
  }, [prompt, pendingPrompt, batchPrompt, gen.cancelPending, batch.reset]);

  const doneJob = flow.phase === "done" && flow.job.status === "success" ? flow.job.id : null;
  const batchOpen = useRef(false); batchOpen.current = b.phase === "estimating" || b.phase === "confirm" || b.phase === "starting";
  useEffect(() => { if (!doneJob) return; const mine = genDraft.current; genDraft.current = null; if (mine !== null && !batchOpen.current && promptRev.current === mine) setPrompt(""); }, [doneJob]);

  const nodesRef = useRef(nodes); nodesRef.current = nodes;
  const hoveredRef = useRef<ResultCardItem | null>(null);
  const cardActions = useMemo((): ResultCardActions => {
    const liveNodeIds = (card: ResultCardItem) => {
      const all = nodesRef.current, liveIds = new Set(all.map((n) => n.id)), ids = new Set(all.filter((n) => n.itemId === card.itemId).map((n) => n.id));
      for (const id of card.nodeIds ?? []) if (liveIds.has(id)) ids.add(id);
      return [...ids];
    };
    return {
      async place(card) {
        if (!doc) throw new Error("the canvas is not loaded yet");
        const item = await fetchItem(card.itemId);
        if (!item) throw new Error("the item no longer exists");
        const s = summaryFromItem(item), at = target("generate");
        const placed = placeItemFree(doc, { itemId: s.id, itemKind: s.kind, x: at.x, y: at.y, name: s.title, cache: cacheFromSummary(s), parts: item.canvas.parts }, LOCAL);
        if (hoveredRef.current?.itemId === card.itemId) highlightNodeIds?.([...new Set([...liveNodeIds(card), placed])]);
      },
      hover(card) { hoveredRef.current = card; highlightNodeIds?.(card ? liveNodeIds(card) : []); },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, highlightNodeIds, viewport, pinned, trayWidth, railHeight]);

  const busy = flow.phase === "estimating" || flow.phase === "starting", batchBusy = b.phase === "estimating" || b.phase === "starting";
  const busyMode = busy && "req" in flow ? flow.req.mode : batchBusy ? "generate" : null;
  const count = focus?.via === "selected" && focus.frameCount === 1 ? `Frame: ${focus.frames[0]?.name || "Untitled"}` : inspiration.selected ? `${inspiration.selected} selected` : null;
  const itemOpen = unscopedPath(usePathname() ?? "/")?.startsWith("/i/") ?? false;
  const focusReturn = () => (promptField.current?.isConnected ? promptField.current : inputRef.current)?.focus();

  return (
    <div data-testid="agent-layer" ref={layerRef} style={{ bottom: railHeight }} className="pointer-events-none absolute inset-0 z-30">
      <PanelCanvas.Provider value={{ doc, canvasId, frameId: doc ? chatFrameId(doc, selectedNodeIds) : null, focusNodes }}>
        <ResultCardActionsContext.Provider value={cardActions}>
          {capabilities.agent && (
            <DockShell key={canvasId} scope={scope} title={`Canvas ${canvasId}`} getContext={getContext} suggestions={SUGGESTIONS} stubs={stubs}
              loopTargetExists={capabilities.authorityKey === null ? (id) => !!doc && !!(getFrame(doc, id) || getCard(doc, id)) : undefined}
              frame={frameId && frameName ? { id: frameId, name: frameName } : undefined} point={point}
              checkSend={() => { if (flow.phase === "error") gen.reset(); return checkSend(); }}
              contextLine={<CanvasContextChip selected={inspiration.selected} onCanvas={inspiration.onCanvas} scope={focus} reveal={selectedNodeIds.length && focusNodes ? () => focusNodes(selectedNodeIds) : undefined} />}
              countLabel={count} placeholder="Ask, or describe what to make" anchorRef={layerRef} insetLeft={dockLeft} bottom={{ wide: 24, narrow: 16 }}
              canPin kbd="A" hotkey hidden={itemOpen} inputRef={inputRef} onPinnedChange={setPinned} onOpenChange={onOpenChange} closeRequest={closeRequest} makeRequest={makeRequest}
              onViewPlaced={(ids) => { focusNodes?.(ids); highlightNodeIds?.(ids); }}
              make={capabilities.generation ? {
                value: prompt, setValue: (v) => { if (flow.phase === "error") gen.reset(); setPrompt(v); },
                canRemix: remixNodes.length > 0, remixCount: remixNodes.length, busyMode, held, onGenerate: (n) => start("generate", n), onRemix: () => start("remix"), onClose: endRecipe,
                recipe: recipe && recipeRequestFields ? {
                  key: recipe.key, fields: recipeRequestFields, choice: recipeChoice, aspect: recipe.aspect, count: recipe.count, maxCount: recipe.anchor.frameId ? 1 : undefined,
                  line: recipeLine(recipe), note: recipe.notes.length ? recipe.notes.join(" ") : null,
                  onClear: () => { endRecipe(); inputRef.current?.closest('[data-testid="agent-dock"]')?.querySelector<HTMLElement>('[data-testid="prompt-input"]')?.focus(); },
                } : null,
                selectPrompt: recipe?.action === "remix", paused: flow.phase === "confirm" || flow.phase === "stale" || busy || b.phase === "confirm" || batchBusy, scope: canvasId,
                message: b.phase === "done" && !b.held ? { text: b.message, error: b.error } : null,
                onCount: () => { gen.cancelPending(); if (b.phase === "confirm" || b.phase === "estimating" || b.phase === "done") batch.reset(); },
                onChoice: (c) => {
                  if (flow.phase === "error") gen.reset();
                  if (recipe) setRecipePick({ key: recipe.key, choice: c });
                  if (b.phase === "confirm" || b.phase === "estimating" || b.phase === "done") batch.reset();
                  if ((flow.phase === "confirm" || flow.phase === "stale") && flow.estimate) gen.change(withChoice(flow.req, genOptions ? resolveChoice(genOptions, flow.req.mode, c) : c), flow.estimate);
                },
              } : undefined}
              confirm={capabilities.generation && (b.phase === "confirm" || b.phase === "starting") ? (
                <EstimateConfirm estimate={b.cards[0]!.estimate} title={`${b.req.mode === "remix" ? "Remix" : "Generate"} ${b.cards.length} images`} busy={b.phase === "starting"} options={genOptions} mode={b.req.mode} count={b.cards.length} total={batchTotal(b.cards)}
                  lines={sameQuotes(b.cards.map((c) => c.estimate)) ? undefined : b.cards.map((c) => c.estimate)} quotes={b.cards.map((c) => c.estimate)} returnRef={confirmOpener} onRun={() => void batch.run()} onCancel={() => { batch.reset(); focusReturn(); }} />
              ) : capabilities.generation && shown && (flow.phase === "confirm" || flow.phase === "starting" || flow.phase === "stale") ? (
                <EstimateConfirm estimate={shown} title={flow.req.mode === "remix" ? `Remix ${flow.req.sources.length} ${flow.req.sources.length === 1 ? "image" : "images"}` : "Generate an image"}
                  note={flow.phase === "confirm" ? flow.note : null} busy={flow.phase === "starting"} stale={flow.phase === "stale"} error={flow.phase === "stale" ? flow.error : null}
                  options={genOptions} mode={flow.req.mode} choice={choiceOf(flow.req, flow.phase === "stale" ? null : shown)}
                  onChoice={(c) => { storeChoice(c); if (recipe) setRecipePick({ key: recipe.key, choice: c }); gen.change(withChoice(flow.req, c), shown); }}
                  returnRef={confirmOpener} onRun={() => void gen.run()} onCancel={() => { gen.reset(); focusReturn(); }} />
              ) : null}
              status={capabilities.generation && (showsStatus(flow) || batch.sent.length > 0 || batch.held) ? (
                <div data-testid="make-status-slot" className="flex flex-col items-center gap-1.5">
                  <GenerationStatus flow={flow} where="canvas" onDismiss={gen.reset} onClearHeld={gen.clearHeld} onRetry={gen.retry} />
                  <MakeBatchStatus sent={batch.sent} held={batch.held} heldText={b.phase === "done" && b.held ? b.message : null} onClearHeld={batch.clearHeld} onDismiss={batch.dismiss} />
                </div>
              ) : null}
            />
          )}
          {!itemOpen && <GetDirection itemIds={selectedItemIds(nodes, selectedNodeIds)} leftInset={trayWidth} phoneLeft={phoneLeft} />}
        </ResultCardActionsContext.Provider>
      </PanelCanvas.Provider>
    </div>
  );
}

export function canvasContextText(selected: number, onCanvas: number, scope: AgentFocusScope | null): string {
  if (scope) return scopeText(scope, { items: selected, onCanvas });
  return selected ? `Using ${selected} selected` : onCanvas ? `Using ${onCanvas} ${onCanvas === 1 ? "item" : "items"} on this canvas` : "Sees this canvas and your library";
}

function CanvasContextChip({ selected, onCanvas, scope, reveal }: { selected: number; onCanvas: number; scope: AgentFocusScope | null; reveal?: () => void }) {
  const pick = useSiteSelectionEntry()?.selection, label = [pick ? [pick.tag, pick.text.trim() || pick.stashId].join(" · ") : null, canvasContextText(selected, onCanvas, scope)].filter(Boolean).join(" · ");
  const cls = "min-w-0 truncate text-left text-xs text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring";
  return reveal ? <button type="button" data-testid="agent-context" onClick={reveal} aria-live="polite" aria-label={`Show selection · ${label}`} title={label} className={cls}>{label}</button>
    : <p data-testid="agent-context" role="status" tabIndex={0} aria-label={label} title={label} aria-live="polite" className={cls}>{label}</p>;
}
