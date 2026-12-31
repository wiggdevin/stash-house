import { get, groupName, hasNode, root, slotNodeId, type OpOrigin } from "@stash/doc";
import {
  countPlacements, type PlaceAssetOutcome, type PlaceAssetsInput, type PlaceAssetsItemInput, type PlaceAssetsResult,
  type PlacementFailureCode, type PlacementLayout,
} from "@stash/schema";
import type { Doc } from "yjs";
import { editRefusal } from "./maker/http";
import { isOutsideAgent } from "./room";
import type { ToolContext } from "./tools";

/**
 * Helpers for place_assets: one typed outcome per requested item (contracts in @stash/schema agent-placement), a
 * stable node id per slot so a retry never places an item twice, and the retry input for the failures that may
 * pass on a second try.
 */
export interface PlaceAssetFailure { code: PlacementFailureCode; error: string; retryable: boolean }
export interface PlacedNodeSummary { nodeId: string; itemId: string; part: string | null; x: number; y: number }

const ERROR_MAX = 300;
const RETRYABLE: ReadonlySet<PlacementFailureCode> = new Set(["item_unavailable"]);
export const clipError = (s: unknown): string =>
  (typeof s === "string" ? s : "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, ERROR_MAX) || "unknown error";
export const failure = (code: PlacementFailureCode, error: unknown): PlaceAssetFailure => ({ code, error: clipError(error), retryable: RETRYABLE.has(code) });

type Json = Record<string, any>;
export type FetchedItem = { item: Json } | PlaceAssetFailure;

/** Reads one item for placement and classifies a refusal; never throws. */
export async function fetchPlaceableItem(ctx: ToolContext, id: string): Promise<FetchedItem> {
  let res: Response;
  try { res = await ctx.api(`/items/${encodeURIComponent(id)}`); } catch { return failure("item_unavailable", "the Stash House web API is not reachable"); }
  const body: any = await res.json().catch(() => null);
  if (res.ok) {
    const item = body?.item;
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id || typeof item.kind !== "string") {
      return failure("invalid_item", `item ${id} came back without an id or kind`);
    }
    return { item };
  }
  const msg = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
  if (res.status === 403 || res.status === 404 || res.status === 410) return failure("item_not_found", msg);
  if (res.status === 408 || res.status === 429 || res.status >= 500) return failure("item_unavailable", msg);
  return failure("invalid_item", msg);
}

/** What a frame holds instead of cards. add_layer says itself which items it can draw, so nothing is promised for this one. */
export const framesTakeLayers = (ctx: ToolContext): string =>
  !ctx.config.tools || ctx.config.tools.has("add_layer") ? "A frame holds layers; add_layer makes one from an item" : "A frame holds layers, not cards";

/**
 * The parent checks place_assets always made, now reported per entry, plus the refusals placement itself would hit
 * (a frame parent, a parent that is neither a section nor an item, a locked section) and the one the sync server
 * makes: an attached part sits only on a card of its own library item. Each is caught here, before the batch, because
 * the sync server refuses a whole update for one bad node, which would take the valid entries down with it.
 */
export function parentProblem(ctx: ToolContext, doc: Doc, parentId: string, entry: { itemId: string; part?: string | null }): PlaceAssetFailure | null {
  if (!hasNode(doc, parentId)) return failure("parent_not_found", `parent ${parentId} not found`);
  const section = get<Json>(doc, "sections", parentId);
  if (isOutsideAgent(ctx)) {
    if (!section) return failure("parent_not_allowed", `section ${parentId} not found`);
    const why = editRefusal(ctx, doc, parentId);
    if (why) return failure("parent_not_allowed", `${why}. Edit only sections you placed or the user selected.`);
  }
  if (section) return section.locked === true ? failure("parent_not_allowed", `group ${parentId} is locked`) : null;
  const type = get<Json>(doc, "artboards", parentId)?.type;
  if (type === "frame") return failure("parent_not_allowed", `parent ${parentId} is a frame; an item cannot go inside a frame. ${framesTakeLayers(ctx)}`);
  if (type !== "item") return failure("parent_not_allowed", `parent ${parentId} is not a section or an item`);
  if (entry.part && get<Json>(doc, "artboards", parentId)?.itemId !== entry.itemId) {
    return failure("parent_not_allowed", `part ${entry.part} of item ${entry.itemId} can attach only to a card of that item, and ${parentId} shows another one`);
  }
  return null;
}
export const isSection = (doc: Doc, id: string | null | undefined): id is string => typeof id === "string" && root(doc, "sections").has(id);

/**
 * Slots: each entry's key (its own, or one derived from the occurrence of its itemId and part among the entries
 * without a key) and the node id that key always maps to on this canvas, for this agent and this operation
 * (operationId, or the run when none is given). A key used twice in one call is marked so the second entry fails.
 */
export interface PlacementSlot { key: string; nodeId: string; duplicate: boolean }
export const PLACE_SCOPE_PREFIX = "place_assets";
type ScopeOf = { canvasId: string; origin: OpOrigin; runId: string };
const placementScope = (input: PlaceAssetsInput, o: ScopeOf): string =>
  `${PLACE_SCOPE_PREFIX}\u0000${o.canvasId}\u0000${o.origin}\u0000${input.operationId ?? `run:${o.runId}`}`;
/**
 * The section a call with a sectionName groups its new entries into: one id per operation and name, so a retry, a
 * restart and a second peer running the same operation all land in the same section. Item keys never hold a NUL, so
 * this id cannot be an item's slot.
 */
export const placementSectionId = (input: PlaceAssetsInput & { sectionName: string }, o: ScopeOf): string =>
  slotNodeId(placementScope(input, o), `section\u0000${groupName(input.sectionName)}`);
export function placementSlots(input: PlaceAssetsInput, o: ScopeOf): PlacementSlot[] {
  const scope = placementScope(input, o);
  const occurrences = new Map<string, number>(), seen = new Set<string>();
  return input.items.map((entry) => {
    let key = entry.key;
    if (key === undefined) {
      const what = `${entry.itemId}\u0000${entry.part ?? ""}`, n = occurrences.get(what) ?? 0;
      occurrences.set(what, n + 1);
      key = defaultPlacementKey(entry.itemId, entry.part ?? null, n);
    }
    const duplicate = seen.has(key);
    seen.add(key);
    return { key, nodeId: slotNodeId(scope, key), duplicate };
  });
}
/** The key an entry without one gets: stable for the same item, part and occurrence, and valid as an explicit key. */
export const defaultPlacementKey = (itemId: string, part: string | null, occurrence: number): string =>
  `d${slotNodeId(`${PLACE_SCOPE_PREFIX}.key`, `${itemId}\u0000${part ?? ""}`, occurrence).replace(/-/g, "")}`;

/** Puts the result together in input order and builds the retry input from the retryable failures. */
export function placementResult(o: {
  input: PlaceAssetsInput;
  canvasId: string;
  layout: PlacementLayout;
  slots: readonly PlacementSlot[];
  outcomes: PlaceAssetOutcome[];
  placed: PlacedNodeSummary[];
  sectionId?: string;
}): PlaceAssetsResult {
  const nodeIds: string[] = [];
  const retryItems: PlaceAssetsItemInput[] = [];
  for (const out of o.outcomes) {
    if (out.status !== "failed") { nodeIds.push(out.nodeId); continue; }
    if (!out.retryable) continue;
    const entry = o.input.items[out.index]!;
    // same slot on retry; the sectionName below brings it into the same group, which also refits that group
    retryItems.push({ ...entry, key: o.slots[out.index]!.key });
  }
  const retry: PlaceAssetsInput | undefined = retryItems.length
    ? {
        canvasId: o.canvasId,
        ...(o.input.operationId !== undefined ? { operationId: o.input.operationId } : {}),
        items: retryItems,
        ...(o.input.layout !== undefined ? { layout: o.input.layout } : {}),
        ...(o.input.gap !== undefined ? { gap: o.input.gap } : {}),
        ...(o.input.sectionName !== undefined ? { sectionName: o.input.sectionName } : {}),
      }
    : undefined;
  return {
    canvasId: o.canvasId,
    layout: o.layout,
    ...(o.input.operationId !== undefined ? { operationId: o.input.operationId } : {}),
    outcomes: o.outcomes,
    counts: countPlacements(o.outcomes),
    nodeIds,
    placed: o.placed,
    ...(o.sectionId ? { sectionId: o.sectionId } : {}),
    ...(retry ? { retry } : {}),
  };
}
