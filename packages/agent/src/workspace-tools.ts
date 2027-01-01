import {
  agentEnsureSectionOnce, agentPlaceItemOnce, createdByOrigin, deletedNode, detach, duplicateNodes, findFreeCentre, GROUP_PAD,
  frameScopeGrant, freeSpot, get, getFrame, getLivePanel, hasNode, LIVE_PANEL_SIZE, listLivePanels,
  obstacles, pinLivePanel, pinWidgetPanel, placedSize, PLACEMENT_GAP, removeNodesAutonomously,
  rename, reorder, resizeFrame, RESTORE_REFUSED_REASON, setBounds, setDisplay, setGroup, setLivePanelState, setLocked,
  sectionOnceProblem, setNodeTransform, setParent, setShot, setView, setVisible, slotNodeId, STALE_REMOVAL_REASON,
  UPDATE_REFUSED_REASON, updateLivePanel, type OpOrigin, type SkippedCopy,
} from "@stash/doc";
import {
  FRAME_CHILDREN_MAX, resolveChromeConfig, scopeKey, type CanvasChromeConfig, type CanvasToolDef, type ComponentArtifact,
  type LivePanelNode, type PlaceAssetOutcome, type PlaceAssetsItemInput, type PlaceAssetsResult, type WorkspaceAgentToolName,
} from "@stash/schema";
import type { AbstractType, Doc } from "yjs";
import { inCanvasOrder } from "./canvas-order";
import { CanvasWriteRefused, ToolError } from "./errors";
import { clientAckErrorText, clientAckProblem } from "./client-ack";
import { cardDrawOf } from "./maker/canvas";
import {
  allowNonGrow, apiFetch, assertEditableIds, call, flushed, jsonInit, mediaOut, needCanvas, origin, post,
} from "./maker/http";
import {
  clipError, failure, fetchPlaceableItem, framesTakeLayers, isSection, parentProblem, placementResult, placementSectionId, placementSlots, type FetchedItem,
  type PlaceAssetFailure, type PlacedNodeSummary,
} from "./place-outcomes";
import { bandOf, placeInBand } from "./placement";
import { researchErrorText, retryableResearchSources } from "./research-errors";
import { clientsOf, confirmDirectRemoval, hasUnsettled, removalLimit, settleRemovals } from "./removal-budget";
import { provenanceForSave, rememberResearchProvenance, researchMemory } from "./research-provenance";
import { isOwnerAutonomous, runWithCanvasCap } from "./room";
import type { ToolContext, ToolHandlers } from "./tools";
import { untrusted } from "./untrusted";
import { noteHeld } from "./write-marks";

type Json = Record<string, any>;
/** A node the call reports as already on the canvas is confirmed by the write that placed it there (write-marks.ts). */
const holdsNode = (doc: Doc, id: string) => noteHeld(doc, doc.getMap<unknown>("artboards").get(id) as AbstractType<unknown> | undefined);
type WriteId = { client: number; clock: number };
/** Which write a node id's entry is now (the Yjs item the canvas keeps for that key, deleted or not), or undefined. */
const entryWrite = (doc: Doc, id: string): WriteId | undefined =>
  (doc.getMap<unknown>("artboards") as unknown as { _map: Map<string, { id: WriteId }> })._map.get(id)?.id;

const COPY_SKIPPED: Record<SkippedCopy["why"], string> = {
  unfinished: "it is a placeholder: its generated picture is not on the canvas yet; duplicate it once the picture is there",
  generation_failed: "its picture could not be generated, so there is nothing to copy",
  frame_full: `its frame already holds ${FRAME_CHILDREN_MAX} layers, the most a frame can hold`,
};
const safeDocOp = <T>(fn: () => T, fallback: string): T => {
  try { return fn(); } catch (e) { if (e instanceof ToolError) throw e; throw new ToolError(e instanceof Error ? e.message.slice(0, 500) : fallback); }
};

function resolveCanvasId(ctx: ToolContext, canvasId: string | undefined, toolName: string): string {
  const id = canvasId ?? (ctx.config.scope.type === "canvas" ? ctx.config.scope.canvasId : ctx.config.context.activeCanvasId);
  if (!id) throw new ToolError(`canvasId is required for ${toolName} outside a canvas conversation`);
  return id;
}

/**
 * A canvas a call works on: the copy it reads and writes, a flush that confirms exactly that copy, and the current copy
 * once it holds everything the sync server holds (CanvasPeer.latest).
 */
type TargetCanvas = { canvasId: string; doc: Doc; workspaceId?: string; flush: () => Promise<void>; latest: () => Promise<Doc> };
async function withTargetCanvas<T>(
  ctx: ToolContext,
  canvasId: string | undefined,
  toolName: string,
  fn: (target: TargetCanvas & { reacquire: () => Promise<TargetCanvas>; refresh: () => Promise<TargetCanvas> }) => Promise<T> | T,
): Promise<T> {
  const targetId = resolveCanvasId(ctx, canvasId, toolName);
  if (ctx.config.scope.type === "canvas" && targetId === ctx.config.scope.canvasId && ctx.canvas) {
    const latest = async () => {
      await (ctx.latest ?? ctx.ready)?.();
      if (!ctx.canvas) throw new ToolError(`canvas ${targetId} is no longer open in this run`);
      return ctx.canvas;
    };
    const target = (doc: Doc): TargetCanvas => ({ canvasId: targetId, doc, workspaceId: ctx.workspaceId, flush: async () => { await ctx.flush?.(doc); }, latest });
    return fn({
      ...target(ctx.canvas),
      reacquire: async () => {
        await ctx.ready?.();
        if (!ctx.canvas) throw new ToolError(`canvas ${targetId} is no longer open in this run`);
        return target(ctx.canvas);
      },
      refresh: async () => target(await latest()),
    });
  }
  if (ctx.peerManager) {
    return ctx.peerManager.withCanvas(targetId, ({ canvasId: cid, doc, workspaceId, flush, ready, current, latest }) => {
      const target = (d: Doc): TargetCanvas => ({ canvasId: cid, doc: d, workspaceId, flush: () => flush(d), latest });
      return fn({ ...target(doc), reacquire: async () => { await ready(); return target(current()); }, refresh: async () => target(await latest()) });
    });
  }
  throw new ToolError(`cannot open canvas ${targetId}: multi-canvas peer manager is not configured`);
}
/**
 * withTargetCanvas for a call that takes its turn on the canvas (canvas-order.ts). The turn is queued on the copy at
 * hand, and when it comes the peer is made ready and the call gets the copy that is current then: a call queued behind
 * a removal the sync server refused works on the reloaded copy, never on the one the peer dropped, and its flush
 * confirms the copy it wrote to. With `fresh`, that copy first holds everything the sync server holds (latest), so a
 * call that judges what is already on the canvas sees what others stored that the server has not broadcast to it yet.
 */
function inTargetCanvasOrder<T>(ctx: ToolContext, canvasId: string | undefined, toolName: string, fn: (target: TargetCanvas & { refresh: () => Promise<TargetCanvas> }) => Promise<T>, { fresh = false } = {}): Promise<T> {
  return withTargetCanvas(ctx, canvasId, toolName, (first) => inCanvasOrder(first.doc, async () => fn({ ...(await (fresh ? first.refresh() : first.reacquire())), refresh: first.refresh })));
}
/** The canvas `id` as a live card of item `itemId` placed by `o`, or undefined. */
const liveCard = (doc: Doc, id: string, itemId: string, o: OpOrigin): Json | undefined => {
  const n = get<Json>(doc, "artboards", id);
  return n?.type === "item" && n.itemId === itemId && createdByOrigin(n, o) ? n : undefined;
};

/** How many stable card slots save_web_asset tries for one item per canvas and run: each deletion uses one up. */
const SAVE_CARD_SLOTS = 32;

/** POST /agent/research; a refusal keeps the route's message, code, retryable flag and remote status. */
async function researchCall(ctx: ToolContext, tool: "research_web" | "save_web_asset", body: Json): Promise<Json> {
  const res = await apiFetch(ctx, "/agent/research", post(body));
  const out: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new ToolError(researchErrorText(tool, res.status, out), { failure: { code: (out as { code?: string } | null)?.code, status: res.status } });
  return out && typeof out === "object" && !Array.isArray(out) ? (out as Json) : {};
}

/** The error of a call whose writes the sync server did not confirm: it names the call and says a repeat is safe. */
const unconfirmed = (what: string, e: unknown): ToolError =>
  new ToolError(`${what}: the sync server has not confirmed the canvas (${clipError(e instanceof Error ? e.message : String(e))}); send the same call again in this run to confirm it; it writes nothing twice`);
/** Waits for the sync server to confirm this copy of the canvas; a refusal names the call and says a repeat is safe. */
async function confirmSync(flush: () => Promise<void>, what: string): Promise<void> {
  try { await flush(); } catch (e) { throw unconfirmed(what, e); }
}
/** A place_assets write the sync server refused as a whole, on the call's first try: the call judges its slots again. */
class PlaceAgain extends Error {}
/** Whether the sync server refused a write because the canvas changed first, so a try on the canvas as it is now may land. */
const changedFirst = (e: CanvasWriteRefused): boolean => e.reason === RESTORE_REFUSED_REASON || e.reason === STALE_REMOVAL_REASON;

function assertLockEditable(ctx: ToolContext, doc: Doc, ids: readonly string[]): void {
  const me = origin(ctx), selected = ctx.config.context.selectedNodeIds;
  const grants = ctx.config.mode === "google" ? [] : (ctx.config.grantFrameIds ?? []);
  const autonomous = isOwnerAutonomous(ctx);
  const problems: string[] = [];
  for (const id of new Set(ids)) {
    const n = get<Json>(doc, "artboards", id) ?? get<Json>(doc, "sections", id);
    if (!n) { problems.push(`node ${id} not found`); continue; }
    if (autonomous || createdByOrigin(n, me) || selected.includes(id)) continue;
    if (grants.length && frameScopeGrant(doc, id, grants)) continue;
    problems.push(`node ${id} was not made by this agent and is not selected`);
  }
  if (problems.length) throw new ToolError(`${problems.slice(0, 5).join("; ")}. Lock or unlock only nodes you made or the user selected.`);
}

export function compactLivePanel(p: LivePanelNode, me: OpOrigin): Json {
  return {
    id: p.id,
    type: "live-panel",
    name: p.name.slice(0, 200),
    ...(p.title !== undefined ? { title: p.title.slice(0, 200) } : {}),
    libraryId: p.libraryId,
    version: p.version,
    ...(p.artifactId ? { artifactId: p.artifactId } : {}),
    targetIds: p.targetIds,
    state: p.state,
    ...(p.props ? { props: p.props } : {}),
    x: p.left,
    y: p.top,
    width: p.width,
    height: p.height,
    parentId: p.parentId ?? null,
    locked: Boolean(p.locked),
    visible: p.visible !== false,
    mine: p.createdBy === me,
  };
}

function defaultSpot(ctx: ToolContext, doc: Doc, canvasId: string, width: number, height: number, x?: number, y?: number): { x: number; y: number } {
  if (x !== undefined && y !== undefined) return { x, y };
  const isCurrent = ctx.config.scope.type === "canvas" && ctx.config.scope.canvasId === canvasId;
  const band = isCurrent ? bandOf(ctx.config.context.visible) : null;
  if (band && x === undefined && y === undefined) return placeInBand(doc, band, { width, height });
  return freeSpot(doc, x, y, width, height);
}

function layoutPositions(
  ctx: ToolContext,
  doc: Doc,
  canvasId: string,
  sizes: { width: number; height: number; x?: number; y?: number }[],
  layout: "grid" | "row" | "column" | "free",
  gap: number,
  pad = 0,
): { x: number; y: number }[] {
  if (layout === "free") {
    return sizes.map((s) => ({
      x: s.x ?? Number.NaN,
      y: s.y ?? Number.NaN,
    }));
  }
  const isCurrent = ctx.config.scope.type === "canvas" && ctx.config.scope.canvasId === canvasId;
  const band = isCurrent ? bandOf(ctx.config.context.visible) : null;
  const obs = obstacles(doc);
  const near = band
    ? { x: band.x + band.width / 2, y: band.y + band.height / 2 }
    : obs.length
      ? { x: Math.max(...obs.map((b) => b.left + b.width)) + gap * 4, y: Math.min(...obs.map((b) => b.top)) }
      : { x: 0, y: 0 };

  if (layout === "row") {
    const totalW = sizes.reduce((a, s) => a + s.width, 0) + Math.max(0, sizes.length - 1) * gap;
    const maxH = Math.max(...sizes.map((s) => s.height));
    const center = findFreeCentre(doc, { near: { x: near.x + totalW / 2, y: near.y + maxH / 2 }, width: totalW + pad * 2, height: maxH + pad * 2, gap, labels: "card" });
    let cursorX = center.x - totalW / 2;
    return sizes.map((s) => {
      const cx = cursorX + s.width / 2;
      cursorX += s.width + gap;
      return { x: Math.round(cx), y: Math.round(center.y) };
    });
  }

  if (layout === "column") {
    const maxW = Math.max(...sizes.map((s) => s.width));
    const totalH = sizes.reduce((a, s) => a + s.height, 0) + Math.max(0, sizes.length - 1) * gap;
    const center = findFreeCentre(doc, { near: { x: near.x + maxW / 2, y: near.y + totalH / 2 }, width: maxW + pad * 2, height: totalH + pad * 2, gap, labels: "card" });
    let cursorY = center.y - totalH / 2;
    return sizes.map((s) => {
      const cy = cursorY + s.height / 2;
      cursorY += s.height + gap;
      return { x: Math.round(center.x), y: Math.round(cy) };
    });
  }

  // "grid"
  const cols = Math.max(1, Math.ceil(Math.sqrt(sizes.length)));
  const rows = Math.ceil(sizes.length / cols);
  const colWidths = Array.from({ length: cols }, () => 0);
  const rowHeights = Array.from({ length: rows }, () => 0);
  sizes.forEach((s, i) => {
    const c = i % cols, r = Math.floor(i / cols);
    colWidths[c] = Math.max(colWidths[c]!, s.width);
    rowHeights[r] = Math.max(rowHeights[r]!, s.height);
  });
  const totalW = colWidths.reduce((a, w) => a + w, 0) + Math.max(0, cols - 1) * gap;
  const totalH = rowHeights.reduce((a, h) => a + h, 0) + Math.max(0, rows - 1) * gap;
  const center = findFreeCentre(doc, { near: { x: near.x + totalW / 2, y: near.y + totalH / 2 }, width: totalW + pad * 2, height: totalH + pad * 2, gap, labels: "card" });
  const x0 = center.x - totalW / 2, y0 = center.y - totalH / 2;
  const colOffsets: number[] = [];
  let accX = x0;
  for (let c = 0; c < cols; c++) { colOffsets.push(accX); accX += colWidths[c]! + gap; }
  const rowOffsets: number[] = [];
  let accY = y0;
  for (let r = 0; r < rows; r++) { rowOffsets.push(accY); accY += rowHeights[r]! + gap; }
  return sizes.map((s, i) => {
    const c = i % cols, r = Math.floor(i / cols);
    return {
      x: Math.round(colOffsets[c]! + colWidths[c]! / 2),
      y: Math.round(rowOffsets[r]! + rowHeights[r]! / 2),
    };
  });
}

async function pinArtifactOnCanvas(
  ctx: ToolContext,
  canvasId: string | undefined,
  artifact: Pick<ComponentArtifact, "id" | "title" | "defaultProps">,
  toolName: string,
): Promise<{ canvasId: string; panelId: string; x: number; y: number }> {
  return withTargetCanvas(ctx, canvasId, toolName, async ({ canvasId: cid, doc, flush }) => {
    const at = defaultSpot(ctx, doc, cid, LIVE_PANEL_SIZE.width, LIVE_PANEL_SIZE.height);
    const panelId = safeDocOp(
      () => runWithCanvasCap(ctx, doc, (t) => pinWidgetPanel(t, {
        title: artifact.title,
        artifactId: artifact.id,
        props: artifact.defaultProps ?? {},
        x: at.x,
        y: at.y,
      }, origin(ctx))),
      "could not pin widget panel to canvas",
    );
    await flush();
    return { canvasId: cid, panelId, x: at.x, y: at.y };
  });
}

function resolveChromeScope(ctx: ToolContext, input: { scope?: string; canvasId?: string }): string {
  if (input.scope) return input.scope;
  if (input.canvasId) return `canvas:${input.canvasId}`;
  if (ctx.config.scope.type === "canvas") return scopeKey(ctx.config.scope);
  return "default";
}

async function readEffectiveChrome(ctx: ToolContext, scope: string): Promise<{ config: CanvasChromeConfig | null; inheritedFrom?: "default" }> {
  const direct = await call<{ config: CanvasChromeConfig | null }>(ctx, `/chrome?scope=${encodeURIComponent(scope)}`);
  if (direct.config !== null || scope === "default") {
    return { config: direct.config };
  }
  const fallback = await call<{ config: CanvasChromeConfig | null }>(ctx, "/chrome?scope=default");
  return fallback.config !== null ? { config: fallback.config, inheritedFrom: "default" } : { config: null };
}

/**
 * What each undo outcome means for the agent. Keyed on the route's `outcome`: only `undone` is a success. The others say
 * whether anything changed, whether sending the same undo again can help, and which canvas nodes are not confirmed.
 */
const UNDO_OUTCOME_HINTS: Record<string, { lead: string; hint: string }> = {
  refused: { lead: "did not undo", hint: "Nothing was changed: a later edit is in the way." },
  "refused-pending": { lead: "only partly undid", hint: "The data changes were undone, but a later edit blocks restoring the canvas nodes listed; fix the canvas, then undo the same receipt again to finish." },
  busy: { lead: "did not undo", hint: "Nothing was changed: this receipt is being undone already. Try again shortly." },
  failed: { lead: "did not undo", hint: "Nothing was changed." },
  unavailable: { lead: "did not undo", hint: "Nothing was changed: the canvas could not be reached. Try again later." },
  pending: { lead: "only partly undid", hint: "The data changes were undone, but the canvas has not confirmed the restore of the nodes listed; undo the same receipt again to finish (the data is not undone twice)." },
};
/** A canvas node id as the change schema bounds it: any text of 1 to 100 UTF-16 units. */
const isUndoNodeId = (id: unknown): id is string => typeof id === "string" && id.length >= 1 && id.length <= 100;
/**
 * JSON for an error detail the model reads: JSON.stringify already escapes quotes, control characters and lone
 * surrogates; this also escapes C1 controls, line and paragraph separators and bidi marks, so an id stays the same
 * value when parsed back but cannot break or reorder the text around it.
 */
const safeJson = (v: unknown): string =>
  JSON.stringify(v).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
/** A parentId the call supplied, whatever its value: null alone means no parent. */
const hasParent = (entry: { parentId?: string | null }): entry is { parentId: string } => entry.parentId !== undefined && entry.parentId !== null;

/**
 * POST /agent/undo for one receipt. Only a full undo is a success; every other answer is an error that says whether the
 * data changes were undone, whether undoing the same receipt again can help, and which canvas nodes are not confirmed.
 * A route without `outcome` is read by its older fields: `undone: true` on a failure is a partial undo. Conflicts are
 * named by code, entity and id only.
 */
async function undoReceipt(ctx: ToolContext, receiptId: string): Promise<Json> {
  const res = await apiFetch(ctx, "/agent/undo", post({ receiptId }));
  const body: any = await res.json().catch(() => null);
  const outcome = typeof body?.outcome === "string" ? body.outcome : null;
  if (outcome === "undone" || (outcome === null && res.ok && body && body.ok !== false && body.undone !== false)) return body as Json;
  const clean = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, n) : "");
  const why = clean(body?.error, 300) || clean(body?.summary, 300)
    || (Array.isArray(body?.errors) ? body.errors.map((e: unknown) => clean(e, 200)).filter(Boolean).slice(0, 3).join("; ") : "") || `HTTP ${res.status}`;
  const conflicts = Array.isArray(body?.conflicts)
    ? body.conflicts.slice(0, 5).map((c: any) => [clean(c?.code, 40), clean(c?.entity ?? c?.entityType, 40), clean(c?.id, 120)].filter(Boolean).join(" ")).filter(Boolean)
    : [];
  const listed = conflicts.length ? `; conflicts: ${conflicts.join("; ")}` : "";
  const known = outcome ? UNDO_OUTCOME_HINTS[outcome] : undefined;
  const retryable = body?.retryable === true;
  // without a known outcome, a failure that still says undone: true undid the data but not (confirmed) the canvas
  const partly = known ? known.lead === "only partly undid" : outcome !== "already-undone" && body?.undone === true;
  if (outcome === "already-undone" || (!known && !partly && !retryable)) {
    throw new ToolError(`undo_run did not undo receipt ${receiptId}: ${why}${body?.alreadyUndone || outcome === "already-undone" ? " (already undone)" : ""}${listed}`, { failure: { status: res.status } });
  }
  const terminalPending = outcome === "refused-pending"
    && body?.retryable === false
    && /will not finish|not sent again|so it is not sent\b/i.test(why);
  const hint = terminalPending
    ? "The data changes were undone, but undoing this receipt again will not finish the canvas restore; "
      + "check the canvas directly."
    : known?.hint ?? (partly
      ? `The data changes were undone, but the canvas has not confirmed the restore of the nodes listed; ${
        retryable
          ? "undo the same receipt again to finish."
          : "check the canvas for them, since undoing this receipt again will not restore them."
      }`
      : "Undo the same receipt again later.");
  // every id the change schema allows is kept, whatever characters it holds; safeJson encodes it below
  const ids: string[] = Array.isArray(body?.unconfirmedNodeIds) ? body.unconfirmedNodeIds.filter(isUndoNodeId) : [];
  const detail = {
    receiptId,
    outcome,
    status: res.status,
    retryable,
    pending: body?.pending === true,
    dataUndone: partly,
    ...(ids.length ? { unconfirmedNodeIds: ids.slice(0, 50), ...(ids.length > 50 ? { moreUnconfirmed: ids.length - 50 } : {}) } : {}),
  };
  throw new ToolError(`undo_run ${partly ? "only partly undid" : "did not undo"} receipt ${receiptId}: ${why.replace(/[.\s]+$/, "")}${listed}. ${hint} ${safeJson(detail)}`, { failure: { status: res.status } });
}

const CHROME_REFRESH_WAIT_MS = 1500;
/** Best effort: no open tab is fine. Returns a warning only when a tab answered and refused the refresh. */
async function notifyChromeRefresh(ctx: ToolContext, scope: string): Promise<string | null> {
  try {
    // the server gives up after timeoutMs and answers; the fetch waits a little longer for that answer
    const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(CHROME_REFRESH_WAIT_MS + 1000) : undefined;
    const res = await ctx.api("/agent/client-command", {
      ...post({
        runId: ctx.config.runId,
        command: { type: "activate_action", actionId: "chrome:refresh", payload: { scope } },
        timeoutMs: CHROME_REFRESH_WAIT_MS,
      }),
      ...(signal ? { signal } : {}),
    });
    const problem = clientAckProblem(res.status, await res.json().catch(() => null));
    return problem?.status === "failed"
      ? `the open tab did not refresh its toolbar (${problem.reason ?? "failed"}); reload the page to see the change`
      : null;
  } catch {
    return null; // no browser tab attached, or it did not answer within the short wait
  }
}

export const handlers: Pick<ToolHandlers, WorkspaceAgentToolName> = {
  // === Boards ===
  async create_board(ctx, input) {
    const body: Json = { title: input.title };
    if (input.description !== undefined) body.description = input.description;
    if (input.parentId !== undefined) body.parentId = input.parentId;
    if (input.isPrivate !== undefined) body.isPrivate = input.isPrivate;
    const res = await call<{ board: Json }>(ctx, "/boards", post(body));
    return untrusted({ board: res.board });
  },

  async update_board(ctx, input) {
    const { boardId, ...patch } = input;
    const body = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const res = await call<{ board: Json }>(ctx, `/boards/${encodeURIComponent(boardId)}`, jsonInit("PATCH", body));
    return untrusted({ board: res.board });
  },

  async delete_board(ctx, input) {
    return call<Json>(ctx, `/boards/${encodeURIComponent(input.boardId)}`, { method: "DELETE" });
  },

  async merge_boards(ctx, input) {
    const body: Json = { sourceIds: input.sourceIds, deleteSources: input.deleteSources ?? false };
    const path = `/boards/${encodeURIComponent(input.targetId)}/merge${input.preview ? "?preview=1" : ""}`;
    return call<Json>(ctx, path, post(body));
  },

  async duplicate_board(ctx, input) {
    const body: Json = input.title !== undefined ? { title: input.title } : {};
    const res = await call<Json>(ctx, `/boards/${encodeURIComponent(input.boardId)}/duplicate`, post(body));
    return untrusted(res);
  },

  async set_board_prefs(ctx, input) {
    const body: Json = { sort: input.sort, ...(input.seed !== undefined ? { seed: input.seed } : {}) };
    return call<Json>(ctx, `/boards/${encodeURIComponent(input.boardId)}/prefs`, jsonInit("PUT", body));
  },

  async reorder_boards(ctx, input) {
    const body: Json = { boardIds: input.boardIds, ...(input.parentId !== undefined ? { parentId: input.parentId } : {}) };
    const res = await call<Json>(ctx, "/boards/reorder", post(body));
    return { ok: true, ...res, boardIds: input.boardIds };
  },

  // === Saves & Library ===
  async manage_saves(ctx, input) {
    if (input.action === "add") {
      const body: Json = { boardId: input.boardId!, itemIds: input.itemIds! };
      if (input.part !== undefined) body.part = input.part;
      const res = await call<Json>(ctx, "/saves", post(body));
      return untrusted({ action: "add", boardId: input.boardId, ...res });
    }
    if (input.action === "remove") {
      if (input.saveIds?.length) {
        if (input.boardId) {
          const res = await call<Json>(ctx, "/saves/batch", post({ action: "remove", boardId: input.boardId, saveIds: input.saveIds }));
          return { action: "remove", boardId: input.boardId, ...res };
        }
        const res = await call<Json>(ctx, "/saves", jsonInit("DELETE", { saveIds: input.saveIds }));
        return { action: "remove", ...res };
      }
      const { saves } = await call<{ saves: Json[] }>(ctx, `/saves?boardId=${encodeURIComponent(input.boardId!)}`);
      const wanted = new Set(input.itemIds!);
      const matchedSaves = saves.filter(
        (s) => wanted.has(s.itemId) && (input.part === undefined || (s.part ?? null) === (input.part ?? null)),
      );
      if (input.part === undefined) {
        const byItem = new Map<string, Array<{ saveId: string; itemId: string; part: string | null }>>();
        for (const s of matchedSaves) {
          const entry = { saveId: String(s.id), itemId: String(s.itemId), part: typeof s.part === "string" ? s.part : null };
          const list = byItem.get(entry.itemId);
          if (list) list.push(entry);
          else byItem.set(entry.itemId, [entry]);
        }
        const ambiguous = [...byItem.values()].filter((list) => list.length > 1).flat();
        if (ambiguous.length) {
          throw new ToolError(
            `ambiguous remove: multiple saves match the same itemId on board ${input.boardId}. Pass saveIds or an explicit part (or part: null for the whole item). Candidates: ${JSON.stringify(ambiguous)}`,
          );
        }
      }
      const matched = matchedSaves.map((s) => String(s.id));
      if (!matched.length) return { action: "remove", boardId: input.boardId, removed: 0, saveIds: [] };
      const res = await call<Json>(ctx, "/saves", jsonInit("DELETE", { saveIds: matched }));
      return { action: "remove", boardId: input.boardId, saveIds: matched, ...res };
    }
    if (input.action === "move" || input.action === "copy") {
      const res = await call<Json>(ctx, "/saves/batch", post({
        action: input.action,
        boardId: input.boardId!,
        destinationId: input.destinationId!,
        saveIds: input.saveIds!,
      }));
      return { action: input.action, boardId: input.boardId, destinationId: input.destinationId, ...res };
    }
    const res = await call<Json>(ctx, `/saves/${encodeURIComponent(input.saveId!)}`, jsonInit("PATCH", {
      before: input.before ?? null,
      after: input.after ?? null,
    }));
    return untrusted({ action: "reorder", ...res });
  },

  async create_item(ctx, input) {
    const body = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
    const res = await call<{ item: Json; saves?: Json[] }>(ctx, "/items", post(body));
    return untrusted({ item: mediaOut(res.item), saves: res.saves ?? [] });
  },

  async update_item(ctx, input) {
    const { itemId, ...patch } = input;
    const body = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const res = await call<{ item: Json }>(ctx, `/items/${encodeURIComponent(itemId)}`, jsonInit("PATCH", body));
    return untrusted({ item: mediaOut(res.item) });
  },

  async delete_item(ctx, input) {
    return call<Json>(ctx, `/items/${encodeURIComponent(input.itemId)}`, { method: "DELETE" });
  },

  async crop_item(ctx, input) {
    const { item } = await call<{ item: Json }>(ctx, `/items/${encodeURIComponent(input.itemId)}`);
    const sourceWidth = input.sourceWidth ?? item.payload?.width ?? item.cover?.width;
    const sourceHeight = input.sourceHeight ?? item.payload?.height ?? item.cover?.height;
    if (!Number.isInteger(sourceWidth) || sourceWidth <= 0 || !Number.isInteger(sourceHeight) || sourceHeight <= 0) {
      throw new ToolError(`could not determine source dimensions for item ${input.itemId}; pass sourceWidth and sourceHeight`);
    }
    const isLibrary = item.provenance?.origin === "library";
    const body: Json = {
      x: input.x,
      y: input.y,
      width: input.width,
      height: input.height,
      sourceWidth,
      sourceHeight,
      ...(!isLibrary && item.updatedAt !== undefined ? { sourceUpdatedAt: item.updatedAt } : {}),
      ...(input.boardId !== undefined ? { boardId: input.boardId } : {}),
    };
    const res = await call<{ item: Json }>(ctx, `/items/${encodeURIComponent(input.itemId)}/crop`, post(body));
    return untrusted({ item: mediaOut(res.item) });
  },

  async set_favorite(ctx, input) {
    return call<Json>(ctx, `/favorites/${encodeURIComponent(input.itemId)}`, { method: input.favorite ? "PUT" : "DELETE" });
  },

  async manage_pills(ctx, input) {
    if (input.action === "list") {
      const res = await call<{ pills: Json[] }>(ctx, "/pills");
      return untrusted(res);
    }
    if (input.action === "create") {
      const res = await call<{ pill: Json }>(ctx, "/pills", post({ label: input.label, filter: input.filter }));
      return untrusted(res);
    }
    if (input.action === "update") {
      const patch: Json = {};
      if (input.label !== undefined) patch.label = input.label;
      if (input.hidden !== undefined) patch.hidden = input.hidden;
      if (input.before !== undefined) patch.before = input.before;
      if (input.after !== undefined) patch.after = input.after;
      const res = await call<{ pill: Json }>(ctx, `/pills/${encodeURIComponent(input.pillId!)}`, jsonInit("PATCH", patch));
      return untrusted(res);
    }
    return call<Json>(ctx, `/pills/${encodeURIComponent(input.pillId!)}`, { method: "DELETE" });
  },

  // === Picks ===
  async manage_picks(ctx, input) {
    const cid = resolveCanvasId(ctx, input.canvasId, "manage_picks");
    if (input.action === "list") {
      const res = await call<{ picks: Json[] }>(ctx, `/picks?canvasId=${encodeURIComponent(cid)}`);
      return untrusted({ canvasId: cid, picks: res.picks });
    }
    if (input.action === "add") {
      const body: Json = { canvasId: cid, itemId: input.itemId! };
      if (input.part !== undefined) body.part = input.part;
      if (input.role !== undefined) body.role = input.role;
      const res = await call<{ picks: Json[] }>(ctx, "/picks", post(body));
      return untrusted({ canvasId: cid, picks: res.picks });
    }
    if (input.action === "remove") {
      const body: Json = { canvasId: cid, itemId: input.itemId! };
      if (input.part !== undefined) body.part = input.part;
      const res = await call<{ picks: Json[] }>(ctx, "/picks", jsonInit("DELETE", body));
      return untrusted({ canvasId: cid, picks: res.picks });
    }
    if (input.action === "set_role") {
      const body: Json = { canvasId: cid, itemId: input.itemId!, role: input.role ?? null };
      if (input.part !== undefined) body.part = input.part;
      const res = await call<{ picks: Json[] }>(ctx, "/picks", jsonInit("PATCH", body));
      return untrusted({ canvasId: cid, picks: res.picks });
    }
    if (input.action === "clear") {
      const res = await call<{ picks: Json[] }>(ctx, "/picks", jsonInit("DELETE", { canvasId: cid, clear: true }));
      return untrusted({ canvasId: cid, picks: res.picks });
    }
    // atomic reorder via PATCH /picks { canvasId, items }
    const items = input.items!.map((it) => ({
      itemId: it.itemId,
      ...(it.part !== undefined ? { part: it.part } : {}),
    }));
    const res = await call<{ picks: Json[] }>(ctx, "/picks", jsonInit("PATCH", { canvasId: cid, items }));
    return untrusted({ canvasId: cid, picks: res.picks });
  },

  // === Canvases & Cross-Canvas ===
  async list_canvases(ctx) {
    const res = await call<{ canvases: Json[] }>(ctx, "/canvases");
    return untrusted({ canvases: res.canvases });
  },

  async create_canvas(ctx, input) {
    const body: Json = { title: input.title, ...(input.id ? { id: input.id } : {}) };
    const res = await call<{ id: string }>(ctx, "/canvases", post(body));
    return { canvasId: res.id, title: input.title };
  },

  async rename_canvas(ctx, input) {
    const res = await call<{ canvas?: Json }>(ctx, `/canvases/${encodeURIComponent(input.canvasId)}`, jsonInit("PATCH", { title: input.title }));
    return untrusted({ canvasId: input.canvasId, canvas: res.canvas ?? { id: input.canvasId, title: input.title } });
  },

  async delete_canvas(ctx, input) {
    const res = await call<{ deleted?: string }>(ctx, `/canvases/${encodeURIComponent(input.canvasId)}`, { method: "DELETE" });
    const scopeCanvasId = ctx.config.scope.type === "canvas" ? ctx.config.scope.canvasId : undefined;
    if (input.canvasId !== scopeCanvasId) await ctx.peerManager?.closeCanvas(input.canvasId);
    return { deleted: res.deleted ?? input.canvasId };
  },

  async place_assets(ctx, input) {
    // One outcome per requested item. A missing item, part or parent fails only its own entry, and every entry has
    // a stable node id (operationId or run, canvas, agent, key), so a repeat call reports what is already there as
    // already_placed and writes only what is missing. Whole-call refusals (the canvas cannot open, the outside-agent
    // size cap) still throw before anything is written.
    const uniqueIds = [...new Set(input.items.map((i) => i.itemId))];
    const fetched = new Map<string, FetchedItem>(
      await Promise.all(uniqueIds.map(async (id) => [id, await fetchPlaceableItem(ctx, id)] as const)),
    );

    const layout = input.layout ?? (input.items.some((i) => i.x !== undefined || i.y !== undefined) ? "free" : "grid");
    const gap = input.gap ?? PLACEMENT_GAP;
    const o = origin(ctx);

    // One try judges every slot on `target` and writes what is missing there. The sync server refuses a placement update
    // as a whole when one of its slots was filled first by a write this copy had not seen (the first exact writer it
    // stored keeps a key), and the peer reloads. A refused first try writes nothing, so the call tries once more on the
    // reloaded canvas, as a repeat would: the entries whose slots are free are placed, and the contested one fails alone.
    const attempt = async ({ canvasId, doc, workspaceId, flush, latest }: TargetCanvas, first: boolean): Promise<PlaceAssetsResult> => {
      const ctxForDraw = workspaceId && workspaceId !== ctx.workspaceId ? { ...ctx, workspaceId } : ctx;
      const slots = placementSlots(input, { canvasId, origin: o, runId: ctx.config.runId });
      const failed = new Map<number, PlaceAssetFailure>();
      const existing = new Map<number, { nodeId: string; x: number; y: number }>();
      // whether node `n` is this entry's placement: this agent's card of the same item and part
      const holdsEntry = (n: Json | undefined, index: number): boolean => {
        const entry = input.items[index]!, got = fetched.get(entry.itemId)!;
        return n?.type === "item" && createdByOrigin(n, o) && (n.part ?? null) === (entry.part ?? null)
          && (n.itemId === entry.itemId || ("item" in got && n.itemId === got.item.id));
      };
      // the write that made each placed entry's node: what the canvas keeps at that id must be it (see below)
      const wroteAs = new Map<number, WriteId>();
      const prepared: Array<{ index: number; entry: PlaceAssetsItemInput; nodeId: string; item: Json; cache: ReturnType<typeof cardDrawOf>; size: { width: number; height: number } }> = [];
      input.items.forEach((entry, index) => {
        const slot = slots[index]!, got = fetched.get(entry.itemId)!;
        if (slot.duplicate) { failed.set(index, failure("slot_conflict", `key ${slot.key} is used by more than one item in this call`)); return; }
        // a slot whose node was deleted stays empty: a repeat must not bring back what the person removed
        if (deletedNode(doc, slot.nodeId)) { failed.set(index, failure("slot_conflict", `the node for key ${slot.key} was deleted from the canvas, so it is not placed again; use a new operationId for a new copy`)); return; }
        if (hasNode(doc, slot.nodeId)) {
          const n = get<Json>(doc, "artboards", slot.nodeId);
          if (holdsEntry(n, index)) existing.set(index, { nodeId: slot.nodeId, x: n!.left, y: n!.top });
          else failed.set(index, failure("slot_conflict", `key ${slot.key} already holds a different node on this canvas`));
          return;
        }
        if (!("item" in got)) { failed.set(index, got); return; }
        const item = got.item;
        if (entry.part && !(item.canvas?.parts ?? []).includes(entry.part)) {
          failed.set(index, failure("part_not_found", `item ${entry.itemId} has no part ${entry.part}`));
          return;
        }
        // any parentId the call supplies is checked, an empty one too: it fails this entry alone, never the whole update
        if (hasParent(entry)) {
          const problem = parentProblem(ctx, doc, entry.parentId, { itemId: item.id, part: entry.part ?? null });
          if (problem) { failed.set(index, problem); return; }
        }
        try {
          const cache = cardDrawOf(ctxForDraw, item);
          prepared.push({ index, entry, nodeId: slot.nodeId, item, cache, size: placedSize({ cache, display: entry.display }) });
        } catch (e) {
          failed.set(index, failure("invalid_item", e instanceof Error ? e.message : `item ${entry.itemId} cannot be drawn`));
        }
      });

      // A sectionName groups the new entries without a parentId into one group per operation and name, under a stable
      // id: a retry, a restart and a second peer running the same operation all fill the same group. When that id is
      // taken (by someone else's group, a locked group, a group the person deleted, or a node), those entries fail
      // before anything is written rather than land outside the group they asked for.
      const sectionSlot = input.sectionName
        ? placementSectionId({ ...input, sectionName: input.sectionName }, { canvasId, origin: o, runId: ctx.config.runId })
        : null;
      const sectionBlock = sectionSlot ? sectionOnceProblem(doc, sectionSlot, o) : null;
      const toPlace = sectionBlock ? prepared.filter((p) => hasParent(p.entry)) : prepared;
      if (sectionBlock) {
        for (const p of prepared) {
          if (!hasParent(p.entry)) failed.set(p.index, failure("slot_conflict", `the group for this operation cannot take new items (${sectionBlock}); use a new operationId for a new group`));
        }
      }

      const positions = toPlace.length
        ? layoutPositions(
            ctx,
            doc,
            canvasId,
            toPlace.map((p) => ({ width: p.size.width, height: p.size.height, x: p.entry.x, y: p.entry.y })),
            layout,
            gap,
            sectionSlot ? GROUP_PAD : 0,
          )
        : [];

      const empty = { nodes: new Map<number, PlacedNodeSummary>(), writeFailures: new Map<number, PlaceAssetFailure>(), sectionId: undefined as string | undefined };
      // An existing group of this operation is ensured even when nothing new joins it, so a repeat refits a group whose
      // bounds came from another peer's half of the operation. Nodes already placed are never pulled back into it. A
      // call that places nothing and finds nothing already placed is an error, so it leaves the group as it is: an
      // error must not rest on a write the sync server never confirmed.
      const sectionLive = !!sectionSlot && !sectionBlock && isSection(doc, sectionSlot);
      let wrote = false;
      const onWrite = () => { wrote = true; };
      doc.on("update", onWrite);
      let written: typeof empty;
      try {
        written = toPlace.length || (sectionLive && existing.size)
          ? safeDocOp(
              () =>
                runWithCanvasCap(ctx, doc, (t) =>
                  t.transact(() => {
                    const nodes = new Map<number, PlacedNodeSummary>();
                    const writeFailures = new Map<number, PlaceAssetFailure>();
                    const intoSection = new Map<string, string[]>(), loose: string[] = [];
                    toPlace.forEach((p, idx) => {
                      const at = layout === "free"
                        ? defaultSpot(ctx, t, canvasId, p.size.width, p.size.height, p.entry.x, p.entry.y)
                        : positions[idx]!;
                      // a section parent is joined through setGroup below so the section refits around its members
                      const sectionParent = isSection(t, p.entry.parentId) ? p.entry.parentId : null;
                      try {
                        const r = agentPlaceItemOnce(t, p.nodeId, {
                          itemId: p.item.id,
                          itemKind: p.item.kind,
                          part: p.entry.part ?? null,
                          display: p.entry.display,
                          parentId: sectionParent ? null : (p.entry.parentId ?? null),
                          x: at.x,
                          y: at.y,
                          name: p.item.title,
                          cache: p.cache,
                          parts: p.item.canvas?.parts ?? [],
                        }, o);
                        if (!r.written) { writeFailures.set(p.index, failure("slot_conflict", `node ${p.nodeId} appeared while placing`)); return; }
                        wroteAs.set(p.index, entryWrite(t, p.nodeId)!);
                        nodes.set(p.index, { nodeId: p.nodeId, itemId: p.item.id, part: p.entry.part ?? null, x: at.x, y: at.y });
                        if (sectionParent) intoSection.set(sectionParent, [...(intoSection.get(sectionParent) ?? []), p.nodeId]);
                        else if (!hasParent(p.entry)) loose.push(p.nodeId);
                      } catch (e) {
                        // placement validates before it writes, so a refusal leaves nothing behind for this entry
                        writeFailures.set(p.index, failure("invalid_item", e instanceof Error ? e.message : "the item could not be placed"));
                      }
                    });
                    for (const [sid, ids] of intoSection) setGroup(t, ids, sid, o);
                    const sectionId = sectionSlot && !sectionBlock && (loose.length || (isSection(t, sectionSlot) && (nodes.size || existing.size)))
                      ? agentEnsureSectionOnce(t, sectionSlot, { name: input.sectionName!, nodeIds: loose }, o).id
                      : undefined;
                    return { nodes, writeFailures, sectionId };
                  }, o),
                ),
              "could not place assets onto canvas",
            )
          : empty;
      } finally { doc.off("update", onWrite); }

      for (const [index, f] of written.writeFailures) failed.set(index, f);
      const resultNow = () => placementResult({
        input,
        canvasId,
        layout,
        slots,
        outcomes: input.items.map((entry, index): PlaceAssetOutcome => {
          const base = { index, itemId: entry.itemId, part: entry.part ?? null };
          const node = written.nodes.get(index);
          if (node) return { ...base, status: "placed", nodeId: node.nodeId, x: node.x, y: node.y };
          const had = existing.get(index);
          if (had) return { ...base, status: "already_placed", nodeId: had.nodeId, x: had.x, y: had.y };
          return { ...base, status: "failed", ...(failed.get(index) ?? failure("invalid_item", "the item was not placed")) };
        }),
        placed: input.items.flatMap((_, index) => written.nodes.get(index) ?? []),
        ...(written.sectionId ? { sectionId: written.sectionId } : {}),
      });
      let result = resultNow();
      // Confirm with the sync server whenever a node is reported as on the canvas: an already_placed slot may be one an
      // earlier call wrote locally whose sync was never confirmed, and success must not rest on that copy alone. Such a
      // slot is confirmed by the write that placed it, never held up by another call's later write.
      for (const had of existing.values()) holdsNode(doc, had.nodeId);
      // A second refusal (the canvas changed where this try placed, again) writes nothing either: each entry is then
      // judged on the canvas as the server holds it, like a confirmed try, and one whose slot is still free fails alone
      // as retryable, so `retry` places it again. A batch the server refused as invalid is not placed again, on this try
      // or by `retry`: nothing of it was stored, and the same batch would be refused the same way, so each entry this
      // call wrote fails as invalid_item. Any other refusal (the connection could not carry the write) leaves the
      // outcome to a repeat of the call, as for an unconfirmed write.
      let refused: CanvasWriteRefused | null = null;
      if (result.nodeIds.length) {
        try { await flush(); } catch (e) {
          const again = e instanceof CanvasWriteRefused && changedFirst(e);
          if (first && again) throw new PlaceAgain();
          if (!again && !(e instanceof CanvasWriteRefused && e.reason === UPDATE_REFUSED_REASON)) throw unconfirmed(`place_assets on canvas ${canvasId}`, e);
          refused = e as CanvasWriteRefused;
        }
      }
      const invalid = refused?.reason === UPDATE_REFUSED_REASON;
      if (result.nodeIds.length) {
        // Two calls that fill one slot at once (the same operation and key, on two peers) each write it while it is
        // empty in their own copy, and the canvas keeps one of the two writes; a person can delete a card right after
        // the server stored it, or move it. So once the server confirmed this call, every slot it reports is read again,
        // from a copy that holds what the server holds, and only a live node of the entry's item counts: this call's own
        // write is placed, another write of the same item is already_placed, and anything else fails the entry. Each
        // reports where its card is on that copy.
        let now: Doc;
        try { now = await latest(); } catch (e) {
          if (refused) throw unconfirmed(`place_assets on canvas ${canvasId}`, refused);
          throw new ToolError(`place_assets on canvas ${canvasId}: the sync server confirmed the placements, but the canvas could not be read again to check its slots (${clipError(e instanceof Error ? e.message : String(e))}); send the same call again in this run to check them; it writes nothing twice`);
        }
        const lost = (index: number, nodeId: string, otherwise: string) => failed.set(index, deletedNode(now, nodeId)
          ? failure("slot_conflict", `the node for key ${slots[index]!.key} was deleted from the canvas, so it is not placed again; use a new operationId for a new copy`)
          : invalid && !hasNode(now, nodeId)
            ? failure("invalid_item", `the sync server refused this call's placements as invalid, as one batch, so none of them was stored; it is not placed again by retry: check the item and part, then place it on its own`)
            : refused && !hasNode(now, nodeId)
              ? { ...failure("slot_conflict", `the sync server refused this placement twice, because the canvas changed where it goes while it was placed; key ${slots[index]!.key} is still free, so send retry back to place it`), retryable: true }
              : failure("slot_conflict", otherwise));
        for (const [index, node] of [...written.nodes]) {
          const mine = wroteAs.get(index), kept = entryWrite(now, node.nodeId), n = get<Json>(now, "artboards", node.nodeId);
          const live = holdsEntry(n, index);
          if (live && mine && kept && kept.client === mine.client && kept.clock === mine.clock) { written.nodes.set(index, { ...node, x: n!.left, y: n!.top }); continue; }
          written.nodes.delete(index);
          if (live) existing.set(index, { nodeId: node.nodeId, x: n!.left, y: n!.top });
          else lost(index, node.nodeId, `another placement filled key ${slots[index]!.key} at the same time with something else, and the canvas kept that; use a new operationId or key for this item`);
        }
        for (const [index, had] of [...existing]) {
          const n = get<Json>(now, "artboards", had.nodeId);
          if (holdsEntry(n, index)) { existing.set(index, { nodeId: had.nodeId, x: n!.left, y: n!.top }); continue; }
          existing.delete(index);
          lost(index, had.nodeId, `key ${slots[index]!.key} no longer holds this item on the canvas; use a new operationId or key for a new copy`);
        }
        if (written.sectionId && !isSection(now, written.sectionId)) written = { ...written, sectionId: undefined };
        result = resultNow();
      }
      if (!result.nodeIds.length) {
        // nothing above writes on a call that places nothing; should anything have, it is confirmed or the error says so
        const unsynced = wrote && !refused ? await flush().then(() => null, (e: unknown) => clipError(e instanceof Error ? e.message : String(e))) : null;
        const note = invalid ? "; the sync server refused its placements as invalid"
          : refused ? "; the sync server refused its placement twice, because the canvas changed where it goes"
          : unsynced ? `; the canvas was changed and the sync server has not confirmed it (${unsynced})` : "";
        throw new ToolError(`place_assets placed nothing on canvas ${canvasId}${note}: ${JSON.stringify({ counts: result.counts, outcomes: result.outcomes, ...(result.retry ? { retry: result.retry } : {}) })}`);
      }
      return result;
    };
    // the slots are read only after any removal on this canvas has settled, as in save_web_asset, and on the canvas as
    // the sync server holds it: a card someone deleted is judged deleted even before its deletion reached this copy
    return inTargetCanvasOrder(ctx, input.canvasId, "place_assets", async (target) => {
      try { return await attempt(target, true); } catch (e) {
        if (!(e instanceof PlaceAgain)) throw e;
        let again: TargetCanvas;
        try { again = await target.refresh(); } catch (err) { throw unconfirmed(`place_assets on canvas ${target.canvasId}`, err); }
        return attempt(again, false);
      }
    }, { fresh: true });
  },

  // === Complete Canvas Doc Parity (canvas-only) ===
  async rename_node(ctx, input) {
    const { doc } = needCanvas(ctx);
    if (!hasNode(doc, input.nodeId)) throw new ToolError(`node ${input.nodeId} not found`);
    assertEditableIds(ctx, doc, [input.nodeId], "Rename only nodes you placed or the user selected.");
    safeDocOp(() => runWithCanvasCap(ctx, doc, (t) => rename(t, input.nodeId, input.name, origin(ctx)), allowNonGrow), "could not rename node");
    return flushed(ctx, { nodeId: input.nodeId, name: input.name }, doc);
  },

  async duplicate_nodes(ctx, input) {
    const { doc } = needCanvas(ctx);
    for (const id of input.nodeIds) if (!hasNode(doc, id)) throw new ToolError(`node ${id} not found`);
    assertEditableIds(ctx, doc, input.nodeIds, "Duplicate only nodes you placed or the user selected.");
    const dx = input.dx ?? 40, dy = input.dy ?? 40;
    let left: SkippedCopy[] = [];
    const createdIds = safeDocOp(
      () => runWithCanvasCap(ctx, doc, (t) => duplicateNodes(t, input.nodeIds, origin(ctx), dx, dy, (left = []))),
      "could not duplicate nodes",
    );
    const skipped = left.map(({ id, why }) => ({ nodeId: id, reason: COPY_SKIPPED[why] }));
    if (!createdIds.length && skipped.length) throw new ToolError(`${[...new Set(skipped.map((s) => s.reason))].map((r) => `${skipped.filter((s) => s.reason === r).map((s) => s.nodeId).join(", ")}: ${r}`).join("; ")}. Nothing was duplicated.`, { failure: { code: "structure" } });
    return flushed(ctx, { nodeIds: createdIds, sourceIds: input.nodeIds, ...(skipped.length ? { skipped } : {}) }, doc);
  },

  async set_node_lock(ctx, input) {
    const { doc } = needCanvas(ctx);
    assertLockEditable(ctx, doc, input.nodeIds);
    safeDocOp(() => runWithCanvasCap(ctx, doc, (t) => setLocked(t, input.nodeIds, input.locked, origin(ctx)), allowNonGrow), "could not update lock state");
    return flushed(ctx, { nodeIds: input.nodeIds, locked: input.locked }, doc);
  },

  async set_node_visibility(ctx, input) {
    const { doc } = needCanvas(ctx);
    for (const id of input.nodeIds) if (!hasNode(doc, id)) throw new ToolError(`node ${id} not found`);
    assertEditableIds(ctx, doc, input.nodeIds, "Change visibility only on nodes you placed or the user selected.");
    safeDocOp(() => runWithCanvasCap(ctx, doc, (t) => setVisible(t, input.nodeIds, input.visible, origin(ctx)), allowNonGrow), "could not update visibility");
    return flushed(ctx, { nodeIds: input.nodeIds, visible: input.visible }, doc);
  },

  async transform_node(ctx, input) {
    const { doc } = needCanvas(ctx);
    if (!hasNode(doc, input.nodeId)) throw new ToolError(`node ${input.nodeId} not found`);
    const grants = ctx.config.mode === "google" ? {} : { grantFrameIds: ctx.config.grantFrameIds ?? [] };
    assertEditableIds(ctx, doc, [input.nodeId], "Transform only nodes you placed or the user selected.", grants);
    if (input.parentId !== undefined && input.parentId !== null) {
      if (!hasNode(doc, input.parentId)) throw new ToolError(`parent ${input.parentId} not found`);
      assertEditableIds(ctx, doc, [input.parentId], "Move only into parents you placed or the user selected.", grants);
      const card = doc.getMap("artboards").get(input.nodeId) as { get(k: string): unknown } | undefined;
      if (card?.get("type") === "item" && getFrame(doc, input.parentId))
        throw new ToolError(`node ${input.nodeId} is a card on the canvas; a card cannot go inside a frame. Nothing was changed. ${framesTakeLayers(ctx)}`, { failure: { code: "structure" } });
    }
    const o = origin(ctx);
    safeDocOp(
      () =>
        runWithCanvasCap(
          ctx,
          doc,
          (t) =>
            t.transact(() => {
              const bounds: Partial<{ left: number; top: number; width: number; height: number }> = {};
              if (input.left !== undefined) bounds.left = input.left;
              if (input.top !== undefined) bounds.top = input.top;
              if (input.width !== undefined) bounds.width = input.width;
              if (input.height !== undefined) bounds.height = input.height;
              if (Object.keys(bounds).length) setBounds(t, input.nodeId, bounds, o);

              const tr: Partial<{ scaleX: number; scaleY: number; angle: number }> = {};
              if (input.scaleX !== undefined) tr.scaleX = input.scaleX;
              if (input.scaleY !== undefined) tr.scaleY = input.scaleY;
              if (input.angle !== undefined) tr.angle = input.angle;
              if (Object.keys(tr).length) setNodeTransform(t, input.nodeId, tr, o);

              if (input.parentId !== undefined) setParent(t, [input.nodeId], input.parentId, o);
            }, o),
          allowNonGrow,
        ),
      "could not transform node",
    );
    const updated = get<Json>(doc, "artboards", input.nodeId) ?? get<Json>(doc, "sections", input.nodeId);
    return flushed(ctx, {
      nodeId: input.nodeId,
      left: updated?.left,
      top: updated?.top,
      width: updated?.width,
      height: updated?.height,
      scaleX: updated?.scaleX,
      scaleY: updated?.scaleY,
      angle: updated?.angle,
      parentId: updated?.parentId ?? null,
    }, doc);
  },

  async set_item_display(ctx, input) {
    const { doc } = needCanvas(ctx);
    assertEditableIds(ctx, doc, [input.nodeId], "Change display only on nodes you placed or the user selected.");
    safeDocOp(() => runWithCanvasCap(ctx, doc, (t) => setDisplay(t, input.nodeId, input.display, origin(ctx)), allowNonGrow), "could not change display");
    return flushed(ctx, { nodeId: input.nodeId, display: input.display }, doc);
  },

  async set_item_view(ctx, input) {
    const { doc } = needCanvas(ctx);
    assertEditableIds(ctx, doc, [input.nodeId], "Change view state only on nodes you placed or the user selected.");
    safeDocOp(
      () => runWithCanvasCap(ctx, doc, (t) => setView(t, input.nodeId, input.view as Record<`view${string}`, unknown>, origin(ctx))),
      "could not update item view",
    );
    return flushed(ctx, { nodeId: input.nodeId, keys: Object.keys(input.view) }, doc);
  },

  async detach_node(ctx, input) {
    const { doc } = needCanvas(ctx);
    assertEditableIds(ctx, doc, [input.nodeId], "Detach only part nodes you placed or the user selected.");
    const copyId = safeDocOp(
      () => runWithCanvasCap(ctx, doc, (t) => detach(t, input.nodeId, origin(ctx), input.embedded)),
      "could not detach node",
    );
    return flushed(ctx, { nodeId: input.nodeId, copyId }, doc);
  },

  async reorder_nodes(ctx, input) {
    const { doc } = needCanvas(ctx);
    for (const id of input.nodeIds) if (!hasNode(doc, id)) throw new ToolError(`node ${id} not found`);
    assertEditableIds(ctx, doc, input.nodeIds, "Reorder only nodes you placed or the user selected.");
    const o = origin(ctx);
    const list = input.where === "back" ? [...input.nodeIds].reverse() : input.nodeIds;
    safeDocOp(
      () =>
        runWithCanvasCap(
          ctx,
          doc,
          (t) => t.transact(() => { for (const id of list) reorder(t, id, input.where, o); }, o),
          allowNonGrow,
        ),
      "could not reorder nodes",
    );
    return flushed(ctx, { nodeIds: input.nodeIds, where: input.where }, doc);
  },

  async resize_frame_preset(ctx, input) {
    const { doc } = needCanvas(ctx);
    if (!getFrame(doc, input.frameId)) throw new ToolError(`frame ${input.frameId} not found`);
    assertEditableIds(ctx, doc, [input.frameId], "Resize only frames you placed or the user selected.");
    safeDocOp(
      () =>
        runWithCanvasCap(
          ctx,
          doc,
          (t) => resizeFrame(t, input.frameId, {
            ...(input.presetId !== undefined ? { presetId: input.presetId } : {}),
            ...(input.width !== undefined ? { width: input.width } : {}),
            ...(input.height !== undefined ? { height: input.height } : {}),
          }, origin(ctx)),
          allowNonGrow,
        ),
      "could not resize frame",
    );
    const updated = getFrame(doc, input.frameId)!;
    return flushed(ctx, { frameId: input.frameId, presetId: updated.presetId, width: updated.width, height: updated.height }, doc);
  },

  async update_storyboard_shot(ctx, input) {
    const { doc } = needCanvas(ctx);
    const { frameId, ...patch } = input;
    if (!getFrame(doc, frameId)) throw new ToolError(`frame ${frameId} not found`);
    assertEditableIds(ctx, doc, [frameId], "Update only storyboard shots you placed or the user selected.");
    safeDocOp(() => runWithCanvasCap(ctx, doc, (t) => setShot(t, frameId, patch, origin(ctx)), allowNonGrow), "could not update storyboard shot");
    const updated = getFrame(doc, frameId)!;
    return flushed(ctx, {
      frameId,
      shotCaption: updated.shotCaption ?? null,
      shotType: updated.shotType ?? null,
      shotCamera: updated.shotCamera ?? null,
      shotDurationS: updated.shotDurationS ?? null,
      shotTransition: updated.shotTransition ?? null,
    }, doc);
  },

  async manage_live_panel(ctx, input) {
    const { doc, canvasId } = needCanvas(ctx);
    const me = origin(ctx);
    if (input.action === "list") {
      return untrusted({ panels: listLivePanels(doc).map((p) => compactLivePanel(p, me)) });
    }
    if (input.action === "pin") {
      const width = input.width ?? LIVE_PANEL_SIZE.width;
      const height = input.height ?? LIVE_PANEL_SIZE.height;
      const at = defaultSpot(ctx, doc, canvasId, width, height, input.x, input.y);
      const panelId = safeDocOp(
        () =>
          runWithCanvasCap(ctx, doc, (t) =>
            input.artifactId && !(input.libraryId && input.version !== undefined && input.source)
              ? pinWidgetPanel(t, {
                  title: input.title ?? "Widget",
                  artifactId: input.artifactId,
                  props: input.props,
                  x: at.x,
                  y: at.y,
                  width: input.width,
                  height: input.height,
                  targetIds: input.targetIds,
                  state: input.state,
                }, me)
              : pinLivePanel(t, {
                  libraryId: input.libraryId!,
                  version: input.version!,
                  source: input.source!,
                  targetIds: input.targetIds ?? [],
                  x: at.x,
                  y: at.y,
                  width: input.width,
                  height: input.height,
                  title: input.title,
                  artifactId: input.artifactId,
                  props: input.props,
                  state: input.state,
                }, me),
          ),
        "could not pin live panel",
      );
      const panel = getLivePanel(doc, panelId)!;
      return flushed(ctx, { panelId, panel: compactLivePanel(panel, me) }, doc);
    }
    if (input.action === "update_state") {
      if (!getLivePanel(doc, input.panelId!)) throw new ToolError(`live panel ${input.panelId} not found`);
      assertEditableIds(ctx, doc, [input.panelId!], "Update only live panels you placed or the user selected.");
      const changed = safeDocOp(
        () => runWithCanvasCap(ctx, doc, (t) => setLivePanelState(t, input.panelId!, input.state!, me)),
        "could not update live panel state",
      );
      return flushed(ctx, { panelId: input.panelId, changed }, doc);
    }
    if (input.action === "update_props") {
      if (!getLivePanel(doc, input.panelId!)) throw new ToolError(`live panel ${input.panelId} not found`);
      assertEditableIds(ctx, doc, [input.panelId!], "Update only live panels you placed or the user selected.");
      const changed = safeDocOp(
        () =>
          runWithCanvasCap(ctx, doc, (t) =>
            updateLivePanel(t, input.panelId!, {
              props: input.props!,
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(input.width !== undefined ? { width: input.width } : {}),
              ...(input.height !== undefined ? { height: input.height } : {}),
            }, me),
          ),
        "could not update live panel props",
      );
      return flushed(ctx, { panelId: input.panelId, changed }, doc);
    }
    // remove: a removal the sync server had not answered is settled first, so the budget counts only what applied
    if (!getLivePanel(doc, input.panelId!)) throw new ToolError(`live panel ${input.panelId} not found`);
    if (hasUnsettled(ctx)) await settleRemovals(ctx);
    const early = ctx.config.maxRemovals - ctx.budget.removals;
    if (early < 1) throw new ToolError(removalLimit(ctx, early));
    // in canvas order with the other removals, on the copy that is current once it is this call's turn
    return inCanvasOrder(doc, async (waited) => {
      if (waited) await ctx.ready?.();
      const now = needCanvas(ctx).doc, left = ctx.config.maxRemovals - ctx.budget.removals;
      if (!getLivePanel(now, input.panelId!)) throw new ToolError(`live panel ${input.panelId} not found`);
      if (left < 1) throw new ToolError(removalLimit(ctx, left));
      const before = clientsOf(now).get(now.clientID) ?? 0;
      const out = removeNodesAutonomously(now, [input.panelId!], me, { ownerAutonomy: isOwnerAutonomous(ctx) });
      if (out.refused.length) throw new ToolError(`live panel ${input.panelId} could not be removed (locked or not owned by this agent)`);
      // written straight to the canvas: charged only while the server may hold it
      return confirmDirectRemoval(ctx, now, before, out.removed.length + out.cascaded.length, { panelId: input.panelId, removed: true });
    });
  },

  // === Client UI Bridge ===
  async ui_command(ctx, input) {
    const res = await apiFetch(ctx, "/agent/client-command", post({
      runId: ctx.config.runId,
      command: input.command,
    }));
    const body: unknown = await res.json().catch(() => null);
    const problem = clientAckProblem(res.status, body);
    if (problem) throw new ToolError(clientAckErrorText(input.command.type, problem), { failure: { code: problem.reason ?? problem.status, status: res.status } });
    return untrusted(body);
  },

  // === Web Research & Ingestion ===
  async research_web(ctx, input) {
    const body: Json = { action: "search" };
    if (input.query !== undefined) body.query = input.query;
    if (input.url !== undefined) body.url = input.url;
    if (input.mode !== undefined) body.mode = input.mode;
    if (input.sources !== undefined) body.sources = input.sources;
    if (input.limit !== undefined) body.limit = input.limit;
    const res = await researchCall(ctx, "research_web", body);
    rememberResearchProvenance(ctx.budget.research ??= researchMemory(), res);
    // a partial failure names the sources that may work later; retry carries the same search limited to those
    const again = retryableResearchSources(res);
    const { action: _search, ...asked } = body;
    return untrusted(again.length ? { ...res, retry: { ...asked, sources: again } } : res);
  },

  async collect_inspiration(ctx, input) {
    const c = await call<{ id: string; brief: string; sources: unknown[]; results: { index: number; source: string; title: string; pageUrl: string }[] } | null>(ctx, "/inspiration", post({ brief: input.brief }));
    if (typeof c?.id !== "string" || !Array.isArray(c.results)) throw new ToolError("the collection came back in an unexpected form; open the Inspiration page to see whether it was made");
    return untrusted({
      id: c.id, brief: c.brief, href: `/inspiration/${c.id}`, count: c.results.length, sources: c.sources,
      results: c.results.slice(0, 40).map(({ index, source, title, pageUrl }) => ({ index, source, title, pageUrl })),
    });
  },

  async save_web_asset(ctx, input) {
    const body: Json = { action: "save", url: input.url };
    if (input.kind !== undefined) body.kind = input.kind;
    if (input.title !== undefined) body.title = input.title;
    if (input.summary !== undefined && input.summary !== null) body.notes = input.summary;
    if (input.tags !== undefined) body.tags = input.tags;
    if (input.boardId !== undefined && input.boardId !== null) body.boardId = input.boardId;
    if (input.resultId !== undefined) body.resultId = input.resultId;
    // The caller's provenance goes as given; a field it leaves out is filled only from the one sighting of this result
    // that fits it (research-provenance.ts), so a save the route can verify is never a different search than the one meant.
    const provenance = provenanceForSave(ctx.budget.research, input.resultId, input.provenance);
    if (provenance !== undefined) body.provenance = provenance;
    const res = (await researchCall(ctx, "save_web_asset", body)) as { item?: Json; boardId?: string; deduplicated?: boolean };
    let placed: { canvasId: string; nodeId: string; alreadyPlaced?: true } | undefined;
    if (input.placeOnCanvas && res.item && typeof res.item.id === "string") {
      const savedItem = res.item;
      const o = origin(ctx);
      // the item is saved by now: every error from here names it, and the card it concerns, so the caller knows what
      // the library holds whatever happened on the canvas
      const saved = `save_web_asset saved item ${savedItem.id}${typeof res.boardId === "string" ? ` on board ${res.boardId}` : ""}`;
      placed = await inTargetCanvasOrder(ctx, input.canvasId, "save_web_asset", async ({ canvasId, doc, workspaceId, flush, latest }) => {
        // A repeat save of the same URL returns the same item, and in one run its card is placed once. The card's id
        // comes from a short chain of stable slots: a slot whose card was deleted stays deleted and the next slot holds
        // the replacement, so a retry of the replacement finds it there instead of adding another card. The slots are
        // read only after any removal on this canvas has settled (recorded, or put back and confirmed), so a card that
        // a refused removal brings back is found again rather than replaced, and on the canvas as the sync server holds
        // it, so a card someone deleted is replaced even before its deletion reached this copy. Once the server confirmed
        // the card, it is read again there: a card deleted right after it was placed is not reported as placed.
        const scope = `save_web_asset\u0000${canvasId}\u0000${o}\u0000run:${ctx.config.runId}`;
        const stillThere = async (id: string) => {
          let now: Doc;
          try { now = await latest(); } catch (e) {
            throw new ToolError(`${saved}, and the sync server confirmed its card ${id} on canvas ${canvasId}, but the canvas could not be read again to check it (${clipError(e instanceof Error ? e.message : String(e))}); send the same call again to check it; it places nothing twice`);
          }
          if (!liveCard(now, id, savedItem.id, o)) {
            throw new ToolError(`${saved}, but its card ${id} on canvas ${canvasId} was ${deletedNode(now, id) ? "deleted" : "replaced"} right after it was placed; send the same call again to place one replacement`);
          }
        };
        let slotId: string | null = null;
        for (let n = 0; n < SAVE_CARD_SLOTS && !slotId; n++) {
          const id = slotNodeId(scope, savedItem.id, n);
          if (liveCard(doc, id, savedItem.id, o)) {
            holdsNode(doc, id);
            await confirmSync(flush, `${saved}; its card ${id} on canvas ${canvasId}`);
            await stillThere(id);
            return { canvasId, nodeId: id, alreadyPlaced: true as const };
          }
          if (!get<Json>(doc, "artboards", id) && !deletedNode(doc, id)) slotId = id;
        }
        if (!slotId) throw new ToolError(`${saved}, but it was placed and deleted on canvas ${canvasId} too often in this run to place it again`);
        const stableId = slotId;
        const ctxForDraw = workspaceId && workspaceId !== ctx.workspaceId ? { ...ctx, workspaceId } : ctx;
        const cache = cardDrawOf(ctxForDraw, savedItem);
        const size = placedSize({ cache });
        const at = defaultSpot(ctx, doc, canvasId, size.width, size.height);
        const nodeId = safeDocOp(
          () =>
            runWithCanvasCap(ctx, doc, (t) => {
              const spec = {
                itemId: savedItem.id,
                itemKind: savedItem.kind ?? "link",
                part: null,
                x: at.x,
                y: at.y,
                name: savedItem.title ?? input.title ?? input.url,
                cache,
                parts: savedItem.canvas?.parts ?? [],
              };
              return agentPlaceItemOnce(t, stableId, spec, o).id;
            }),
          "could not place saved web asset on canvas",
        );
        await confirmSync(flush, `${saved}; its card ${nodeId} on canvas ${canvasId}`);
        await stillThere(nodeId);
        return { canvasId, nodeId };
      }, { fresh: true }).catch((e: unknown) => {
        if (e instanceof ToolError && e.message.startsWith(`save_web_asset saved item ${savedItem.id}`)) throw e;
        // a canvas that could not be reached or written: nothing names the item yet
        const why = e instanceof ToolError ? e.message : "the card could not be placed";
        throw new ToolError(`${saved}, but did not place its card on the canvas: ${why}`);
      });
    }
    return untrusted({
      ...res,
      ...(res.item ? { item: mediaOut(res.item) } : {}),
      ...(placed ? { placed } : {}),
    });
  },

  // === Declarative Chrome ===
  async manage_chrome(ctx, input) {
    const scope = resolveChromeScope(ctx, input);
    if (input.action === "get") {
      const { config, inheritedFrom } = await readEffectiveChrome(ctx, scope);
      return untrusted({ scope, effective: true, ...(inheritedFrom ? { inheritedFrom } : {}), config: resolveChromeConfig(config) });
    }
    if (input.action === "reset") {
      const res = await call<Json>(ctx, `/chrome?scope=${encodeURIComponent(scope)}`, { method: "DELETE" });
      const warning = await notifyChromeRefresh(ctx, scope);
      return { scope, effective: true, reset: true, ...res, ...(warning ? { warnings: [warning] } : {}) };
    }

    const { config: currentConfig } = await readEffectiveChrome(ctx, scope);
    const base: CanvasChromeConfig = resolveChromeConfig(currentConfig);
    let nextTools: CanvasToolDef[] = [...base.tools];

    if (input.action === "upsert_tool") {
      const incoming: CanvasToolDef = input.placement ? { ...input.tool!, placement: input.placement } : input.tool!;
      const idx = nextTools.findIndex((t) => t.id === incoming.id);
      if (idx >= 0) nextTools[idx] = incoming;
      else nextTools.push(incoming);
      nextTools.sort((a, b) => a.order - b.order);
    } else if (input.action === "remove_tool") {
      const before = nextTools.length;
      nextTools = nextTools.filter((t) => t.id !== input.toolId);
      if (nextTools.length === before) throw new ToolError(`chrome tool ${input.toolId} not found`);
    } else if (input.action === "reorder_tools") {
      const orderIds = input.order!;
      const rank = new Map<string, number>(orderIds.map((id, i) => [id, i]));
      const inGroup = (t: CanvasToolDef) => !input.placement || t.placement === input.placement;
      const target = nextTools.filter(inGroup);
      const others = nextTools.filter((t) => !inGroup(t));
      const reordered = [
        ...orderIds.map((id) => target.find((t) => t.id === id)).filter((t): t is CanvasToolDef => !!t),
        ...target.filter((t) => !rank.has(t.id)),
      ].map((t, idx) => ({ ...t, order: idx }));
      nextTools = [...reordered, ...others];
    }

    if (nextTools.length === 0) throw new ToolError("refusing to save an empty toolbar; use reset");
    const nextConfig: CanvasChromeConfig = {
      version: 1,
      tools: nextTools,
      updatedAt: new Date().toISOString(),
    };
    const saved = await call<{ config: CanvasChromeConfig }>(ctx, "/chrome", jsonInit("PUT", { scope, config: nextConfig }));
    const warning = await notifyChromeRefresh(ctx, scope);
    return untrusted({ scope, effective: true, config: saved.config, ...(warning ? { warnings: [warning] } : {}) });
  },

  // === Interactive Widgets, Components & MP4->Component ===
  async list_components(ctx, input) {
    const qs = input.limit !== undefined ? `?limit=${encodeURIComponent(String(input.limit))}` : "";
    const { artifacts } = await call<{ artifacts: ComponentArtifact[] }>(ctx, `/components${qs}`);
    return untrusted({
      artifacts: artifacts.map((a) => ({
        id: a.id,
        title: a.title,
        version: a.version,
        runtime: a.runtime,
        sourceItemId: a.sourceItemId ?? null,
        hasCss: Boolean(a.css),
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      })),
    });
  },

  async get_component(ctx, input) {
    const { artifact } = await call<{ artifact: ComponentArtifact }>(
      ctx,
      `/components/${encodeURIComponent(input.artifactId)}`,
    );
    return untrusted({ artifact });
  },

  async create_component(ctx, input) {
    const body: Json = {
      title: input.title,
      runtime: input.runtime,
      code: input.code,
    };
    if (input.css !== undefined) body.css = input.css;
    if (input.propsSchema !== undefined) body.propsSchema = input.propsSchema;
    if (input.defaultProps !== undefined) body.defaultProps = input.defaultProps;
    if (input.sourceItemId !== undefined) body.sourceItemId = input.sourceItemId;
    if (input.interactionModel !== undefined) body.interactionModel = input.interactionModel;
    if (input.boardId !== undefined) body.boardId = input.boardId;

    const { artifact } = await call<{ artifact: ComponentArtifact }>(ctx, "/components", post(body));
    const pinned = input.pinToCanvas ? await pinArtifactOnCanvas(ctx, input.canvasId, artifact, "create_component") : undefined;
    return untrusted({ artifact, ...(pinned ? { pinned } : {}) });
  },

  async update_component(ctx, input) {
    const { artifactId, ...patch } = input;
    const body = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const { artifact } = await call<{ artifact: ComponentArtifact }>(ctx, `/components/${encodeURIComponent(artifactId)}`, jsonInit("PATCH", body));
    return untrusted({ artifact });
  },

  async video_to_component(ctx, input) {
    const { item } = await call<{ item: { id: string; kind: string; title: string; payload?: { media?: unknown } } }>(ctx, `/items/${encodeURIComponent(input.itemId)}`);
    if (item.kind !== "video" && item.kind !== "motion") throw new ToolError(`item ${input.itemId} is not a video`);
    if (!item.payload?.media) throw new ToolError(`item ${input.itemId} has no video file that Motion could use`);
    return untrusted({
      itemId: item.id, title: item.title, open: `/motion?item=${encodeURIComponent(item.id)}`,
      next: "Nothing was made. Motion rebuilds a video as an editable component on its own page. Give the person this link; they start it there.",
    });
  },

  // === Undo ===
  async undo_run(ctx, input) {
    if (input.receiptId) return untrusted(await undoReceipt(ctx, input.receiptId));
    const runId = input.runId;
    // A reply's receipt is kept when the reply ends, so there is nothing to undo from inside it yet.
    if (runId && runId === ctx.config.runId) throw new ToolError("undo_run cannot undo this reply while it is still running. Edit the nodes back instead; the person can undo the whole reply from the chat when it ends.");
    if (!runId) {
      const found = await call<{ receipts: Json[] }>(ctx, "/agent/undo?previous=1", { headers: { "x-stash-agent-run": ctx.config.runId } });
      const last = found.receipts[0];
      if (!last) throw new ToolError("undo_run has nothing to undo: no earlier reply in this chat left an undo receipt. This reply's own changes cannot be undone while it is running: edit them back instead");
      if (last.undoneAt) throw new ToolError(`undo_run did nothing: the latest undoable reply in this chat (receipt ${last.id}) is already undone`);
      return untrusted({ ...await undoReceipt(ctx, last.id), receiptId: last.id, runId: last.runId, what: last.summary });
    }
    const direct = await call<{ receipts: Json[] }>(ctx, `/agent/undo?runId=${encodeURIComponent(runId)}`);
    let match = direct.receipts.find((r) => r.runId === runId && !r.undoneAt);
    if (!match) {
      const scope = scopeKey(ctx.config.scope);
      const scoped = await call<{ receipts: Json[] }>(ctx, `/agent/undo?scope=${encodeURIComponent(scope)}&limit=50`);
      match = scoped.receipts.find((r) => r.runId === runId && !r.undoneAt);
    }
    if (!match) throw new ToolError(`no undoable receipt found for run ${runId}`);
    return untrusted({ ...await undoReceipt(ctx, match.id), receiptId: match.id, runId });
  },
};

export const descriptions: Record<WorkspaceAgentToolName, string> = {
  create_board: "Create a new user board (optional description, parentId for a sub-board, isPrivate).",
  update_board: "Update a user board's title, description, privacy, cover item, parentId or ord.",
  delete_board: "Delete a user board and its nested sub-boards (removes their saves, not library items).",
  merge_boards: "Merge saves from one or more source boards into targetId (deleteSources defaults to false; pass preview: true for a dry-run impact preview).",
  duplicate_board: "Duplicate a board and its saves under an optional new title.",
  set_board_prefs: "Set a board's sort order (custom, newest, oldest, random) and optional shuffle seed.",
  reorder_boards: "Persist a custom display order for boards (optionally within a parentId).",
  manage_saves: "Add, remove, move, copy or reorder saved items on user boards.",
  create_item: `Create a new user library item and optionally save it to a board. sourceUrl is for an image only. payload depends on kind; one accepted example of each:
link {"url":"https://example.com"}
prompt {"text":"the prompt"}
palette {"swatches":[{"name":"Ink","hex":"#101014"}]}
image {"media":{"root":"remote","url":"https://example.com/a.jpg"},"width":1600,"height":900}
video {"media":{"root":"remote","url":"https://example.com/a.mp4"}}
recipe {"domain":"photo","goal":"what it makes","steps":[{"title":"first step"}]}
editing-tactic {"domain":"video","when":"when to use it","how":["what to do"]}
site-template {"demoUrl":"https://example.com","pages":[{"name":"Home","media":{"media":{"root":"remote","url":"https://example.com/home.jpg"}}}]}
For a file already uploaded here, media is {"root":"store","path":...} with the exact uploads/ path the upload returned.`,
  update_item: "Patch a user item's title, summary, tags, referenceType, colors, owned flag or payload.",
  delete_item: "Delete a user item from the library and remove its board saves.",
  crop_item: "Create a cropped image item from an existing local still image, optionally saving it to a board.",
  set_favorite: "Mark or unmark a library or user item as a favourite.",
  manage_pills: "List, create, update or delete saved library filter pills.",
  manage_picks: "List, add, remove, set role, reorder or clear tray picks for a canvas.",
  list_canvases: "List all canvases in the workspace.",
  create_canvas: "Create a new canvas with a title and optional custom id.",
  rename_canvas: "Rename an existing canvas by canvasId.",
  delete_canvas: "Delete a canvas by canvasId.",
  place_assets: "Batch-place up to 100 library/user items onto any canvas (opening it on demand) in grid, row, column or free layout, optionally grouped in a named section (one group per operationId and sectionName, so a retry or another peer fills the same group). Returns one outcome per item (placed, already_placed or failed with a code); a failed item never blocks the others. Repeating a call with the same operationId (default: this run) and keys writes only what is missing, so send `retry` back as-is to try the retryable failures again. For an extra copy of something already placed use duplicate_nodes or a new operationId.",
  rename_node: "Rename a node or section on this canvas.",
  duplicate_nodes: "Duplicate one or more canvas nodes with an optional dx/dy offset. `skipped` in the result names each node left out and why.",
  set_node_lock: "Lock or unlock one or more canvas nodes.",
  set_node_visibility: "Show or hide one or more canvas nodes.",
  transform_node: "Set exact position, size, scale, angle or parentId on a canvas node in one operation.",
  set_item_display: "Switch an item node between compact card and expanded sheet display.",
  set_item_view: "Update allowed view* keys on an item node (e.g., active tab or playback view state).",
  detach_node: "Detach an exploded part node into a standalone node with optional embedded snapshot data.",
  reorder_nodes: "Change top-level z-order (front, back, forward, backward) for one or more canvas nodes.",
  resize_frame_preset: "Resize a frame to a named presetId or explicit width and height.",
  update_storyboard_shot: "Update a storyboard shot frame's caption, shotType, shotCamera, shotDurationS or shotTransition.",
  manage_live_panel: "Pin, list, update state/props or remove interactive live panels and widgets on this canvas.",
  ui_command: "Send a live UI command to the user's open browser tab (navigate, apply_filters, select_items, open_item, close_modal, focus_nodes, set_viewport, open_inspector, activate_action, interact_preview). Succeeds only when the browser confirms it; a refusal, timeout or failed check is an error. To open a built site, navigate to /makes/site/<makeId> (build_site returns it as sitePageHref): a preview file address is not a page. focus_nodes takes node, frame and group ids; a group is shown whole and its members are selected. A navigation the server redirects (to sign in, say) fails with reason redirected and the address the page went to. activate_action with actionId \"chat:new\" starts a new chat, in the library or on a canvas: use it when the user asks to clear, reset or restart the chat. It happens after this reply ends, and the old chat stays in Chat history. You cannot delete a chat: the user does that in Chat history.",
  research_web: "Search the web or inspect a URL for visual references, inspiration and metadata. Pass sources to search only those (url, web, inspo, awwwards, 21st). When some sources fail, the result lists them in sources.failed and, if any may work later, carries `retry`: the same search limited to those sources. An error says whether the same call can work later (retryable); retry only then.",
  collect_inspiration: "Fan out across design galleries (brand identity, brand guidelines, websites, landing pages, navigation, footers, calls to action) for a brief, such as 'a wine management app', and gather up to 120 references into a review page. Use this when the person asks to fan out, gather or collect inspiration. Nothing enters the library: the person reviews and saves there. Then give them the href, and what stood out with pageUrl links; sources says what was read, what failed and what needs a real browser.",
  save_web_asset: "Download or save a web URL into the library (optionally onto a board and placed on a canvas). Pass the research result's resultId and its provenance, whole and unchanged, to keep where it came from. Fields you leave out are filled from research_web's results in this run only when exactly one result fits what you pass; when the same result came back from more than one search, pass the provenance of the one you mean, or the save stays unverified. provenance.verified is true only when the claim matched what research saw (evidence: matched); an error with changed: false saved nothing. A repeat save returns the stored item (deduplicated, matchedBy) and its card is placed once per run; if the person deleted that card, a re-save places one replacement, which later repeats reuse. An error says whether the same call can work later (retryable).",
  manage_chrome: "Inspect, upsert, remove, reorder or reset declarative canvas chrome tools (optional scope or canvasId; defaults to the current canvas or 'default' from library scope).",
  list_components: "List saved interactive component/widget artifacts (metadata without code; optional limit up to 100).",
  get_component: "Fetch a saved interactive component/widget artifact in full by artifactId (code, CSS, propsSchema, defaultProps, interactionModel).",
  create_component: "Create an interactive component/widget artifact (declarative, html or react) and optionally pin it to a canvas.",
  update_component: "Update an existing interactive component/widget artifact's code, CSS, props or interaction model.",
  video_to_component: "Give the link that opens a video item in Motion, the page that rebuilds its motion as an editable component. It makes nothing itself: the person starts the work there.",
  undo_run: "Undo agent actions. With no arguments: the latest earlier reply in this chat that left a receipt. "
    + "A receiptId or runId names one instead. It cannot undo this reply while it is running: edit those nodes back, "
    + "or the person can undo the reply from the chat. Changed store rows may refuse the undo; changed canvas edits "
    + "may be kept with a partial result.",
};
