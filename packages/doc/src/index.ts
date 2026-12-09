/**
 * @stash/doc — the canvas document (owner: builder C). Port of morphic-studio-clone/packages/doc
 * (schema, ops, document, scene, ids) plus the `item` node type from docs/research/CANVAS-MODEL.md.
 *
 * Contract (do not change signatures without the integrator):
 * - One Y.Doc per canvas, document name `project:<canvasId>`.
 * - Only functions in this package write to the doc, each inside `doc.transact(fn, origin)`.
 * - Item nodes live in the `artboards` Y.Map and parse with CanvasItemNodeSchema from @stash/schema.
 */
import * as Y from "yjs";
import type { CanvasItemNode } from "@stash/schema";
import * as core from "./ops.ts";
import type { OpOrigin, PlaceItemInput } from "./ops.ts";
import { ROOT_MAPS } from "./schema.ts";

export * from "./schema.ts";
export * from "./ops.ts";
export { slotNodeId, uuidv7 } from "./ids.ts";
export * from "./slot-plan.ts";
export * from "./document.ts";
export * from "./scene.ts";
export * from "./agent-ops.ts";
export * from "./validate.ts";
export * from "./maker-ops.ts";

export const DOC_NAME_PREFIX = "project:";
export function canvasDocName(canvasId: string): string {
  return `${DOC_NAME_PREFIX}${canvasId}`;
}
/** Canvas-owned text body of a node: `project:<canvasId>:doc:<subdocGuid>`. */
export function subdocName(canvasId: string, subdocGuid: string): string {
  return `${canvasDocName(canvasId)}:doc:${subdocGuid}`;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

/** The op surface builder C implements. UI and agents call only these. */
export interface CanvasOps {
  placeItem(doc: Y.Doc, input: PlaceItemInput, origin: OpOrigin): string;
  moveNodes(doc: Y.Doc, ids: string[], dx: number, dy: number, origin: OpOrigin): void;
  resizeNode(doc: Y.Doc, id: string, width: number, height: number, origin: OpOrigin): void;
  setView(doc: Y.Doc, id: string, view: Record<`view${string}`, unknown>, origin: OpOrigin): void;
  setDisplay(doc: Y.Doc, id: string, display: "card" | "sheet", origin: OpOrigin): void;
  /** Explode a kit/guideline/site-template into one node per part; returns new node ids. */
  explode(doc: Y.Doc, id: string, origin: OpOrigin, ratios?: core.PartRatios): string[];
  /** Detach a part node from its parent item (sets detachedFrom). */
  detach(doc: Y.Doc, id: string, origin: OpOrigin): void;
  deleteNodes(doc: Y.Doc, ids: string[], origin: OpOrigin): void;
  listItemNodes(doc: Y.Doc): CanvasItemNode[];
}

export function createCanvasDoc(): Y.Doc {
  const doc = new Y.Doc();
  for (const name of ROOT_MAPS) doc.getMap(name);
  return doc;
}

/** Kept for callers of the first contract; no op throws it any more. */
export class NotImplementedError extends Error {
  constructor(what: string) {
    super(`${what} is not implemented yet (builder C)`);
  }
}

export const ops: CanvasOps = {
  placeItem: core.placeItem,
  moveNodes: core.moveBy,
  resizeNode: core.resizeNode,
  setView: core.setView,
  setDisplay: core.setDisplay,
  explode: core.explode,
  detach: (doc, id, origin) => core.detach(doc, id, origin),
  deleteNodes: core.remove,
  listItemNodes: core.listItemNodes,
};
