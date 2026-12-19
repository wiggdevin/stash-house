import { get, hasNode, root } from "@stash/doc";
import type { AgentToolInput } from "@stash/schema";
import type { Doc } from "yjs";
import { editRefusal } from "./maker/http";
import { isOutsideAgent } from "./room";
import type { ToolContext } from "./tools";

/**
 * Typed per-item results for place_assets. One bad item no longer sinks the batch: each requested entry gets
 * its own outcome, in input order, and the call returns a ready-made `retry` input for the entries that failed
 * for a reason that may pass on a second try.
 */
export type PlaceAssetsInput = AgentToolInput<"place_assets">;
export type PlaceAssetEntry = PlaceAssetsInput["items"][number];
export type PlaceAssetsLayout = NonNullable<PlaceAssetsInput["layout"]>;
export type PlaceAssetFailureCode =
  | "item_not_found"
  | "item_unavailable"
  | "part_not_found"
  | "parent_not_found"
  | "parent_not_allowed"
  | "slot_conflict"
  | "invalid_item";
export type PlaceAssetStatus = "placed" | "already_placed" | "failed";
interface OutcomeBase { index: number; itemId: string; part: string | null }
export type PlaceAssetOutcome =
  | (OutcomeBase & { status: "placed" | "already_placed"; nodeId: string; x: number; y: number })
  | (OutcomeBase & { status: "failed"; code: PlaceAssetFailureCode; error: string; retryable: boolean });
export interface PlacedNodeSummary { nodeId: string; itemId: string; part: string | null; x: number; y: number }
export interface PlaceAssetsResult {
  canvasId: string;
  layout: PlaceAssetsLayout;
  outcomes: PlaceAssetOutcome[];
  counts: { requested: number; placed: number; alreadyPlaced: number; failed: number };
  /** Every node that now stands for a requested entry (placed by this call or already there), in input order. */
  nodeIds: string[];
  /** Nodes this call wrote, in input order. */
  placed: PlacedNodeSummary[];
  sectionId?: string;
  warnings?: string[];
  /** Send this back as the place_assets input to try the retryable failures again. */
  retry?: PlaceAssetsInput;
}
export interface PlaceAssetFailure { code: PlaceAssetFailureCode; error: string; retryable: boolean }

const ERROR_MAX = 300;
const RETRYABLE: ReadonlySet<PlaceAssetFailureCode> = new Set(["item_unavailable"]);
export const clipError = (s: unknown): string =>
  (typeof s === "string" ? s : "unknown error").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, ERROR_MAX) || "unknown error";
export const failure = (code: PlaceAssetFailureCode, error: unknown): PlaceAssetFailure => ({ code, error: clipError(error), retryable: RETRYABLE.has(code) });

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

/** The parent checks place_assets ran before per-item outcomes, now reported per entry. Same rules, same refusals. */
export function parentProblem(ctx: ToolContext, doc: Doc, parentId: string): PlaceAssetFailure | null {
  if (!hasNode(doc, parentId)) return failure("parent_not_found", `parent ${parentId} not found`);
  if (isOutsideAgent(ctx)) {
    if (!root(doc, "sections").has(parentId)) return failure("parent_not_allowed", `section ${parentId} not found`);
    const why = editRefusal(ctx, doc, parentId);
    if (why) return failure("parent_not_allowed", `${why}. Edit only sections you placed or the user selected.`);
  }
  const type = get<Json>(doc, "artboards", parentId)?.type;
  if (type === "frame") return failure("parent_not_allowed", `parent ${parentId} is a frame; an item cannot go inside a frame, add a layer instead`);
  if (type !== undefined && type !== "item") return failure("parent_not_allowed", `parent ${parentId} is not a section or an item`);
  return null;
}

/** Puts the result together in input order and builds the retry input from the retryable failures. */
export function placementResult(o: {
  input: PlaceAssetsInput;
  canvasId: string;
  layout: PlaceAssetsLayout;
  outcomes: PlaceAssetOutcome[];
  placed: PlacedNodeSummary[];
  sectionId?: string;
  warnings: string[];
}): PlaceAssetsResult {
  const counts = { requested: o.outcomes.length, placed: 0, alreadyPlaced: 0, failed: 0 };
  const nodeIds: string[] = [];
  const retryItems: PlaceAssetEntry[] = [];
  for (const out of o.outcomes) {
    if (out.status === "failed") {
      counts.failed++;
      if (out.retryable) retryItems.push(o.input.items[out.index]!);
    } else {
      if (out.status === "placed") counts.placed++; else counts.alreadyPlaced++;
      nodeIds.push(out.nodeId);
    }
  }
  const retry: PlaceAssetsInput | undefined = retryItems.length
    ? {
        canvasId: o.canvasId,
        items: retryItems,
        ...(o.input.layout !== undefined ? { layout: o.input.layout } : {}),
        ...(o.input.gap !== undefined ? { gap: o.input.gap } : {}),
        ...(o.input.sectionName !== undefined ? { sectionName: o.input.sectionName } : {}),
      }
    : undefined;
  return {
    canvasId: o.canvasId,
    layout: o.layout,
    outcomes: o.outcomes,
    counts,
    nodeIds,
    placed: o.placed,
    ...(o.sectionId ? { sectionId: o.sectionId } : {}),
    ...(o.warnings.length ? { warnings: o.warnings } : {}),
    ...(retry ? { retry } : {}),
  };
}
