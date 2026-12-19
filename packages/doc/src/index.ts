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
export * from "./agent-ops.ts";
export * from "./scope.ts";
export * from "./validate.ts";
export * from "./maker-ops.ts";
export * from "./card-ops.ts";
export * from "./frame-still.ts";
export * from "./membership.ts";
export * from "./group-ops.ts";
export * from "./names.ts";

export interface Viewport { x: number; y: number; zoom: number }
export interface CanvasOps {
  placeItem(doc: Y.Doc, input: PlaceItemInput, origin: OpOrigin): string;
  moveNodes(doc: Y.Doc, ids: string[], dx: number, dy: number, origin: OpOrigin): void;
  resizeNode(doc: Y.Doc, id: string, width: number, height: number, origin: OpOrigin): void;
  setView(doc: Y.Doc, id: string, view: Record<`view${string}`, unknown>, origin: OpOrigin): void;
  setDisplay(doc: Y.Doc, id: string, display: "card" | "sheet", origin: OpOrigin): void;
  explode(doc: Y.Doc, id: string, origin: OpOrigin, ratios?: Readonly<Record<string, number>>): string[];
  detach(doc: Y.Doc, id: string, origin: OpOrigin, embedded?: Record<string, unknown> | null): string;
  deleteNodes(doc: Y.Doc, ids: string[], origin: OpOrigin): void;
  listItemNodes(doc: Y.Doc): CanvasItemNode[];
}
export function createCanvasDoc(): Y.Doc {
  const doc = new Y.Doc();
  for (const name of ROOT_MAPS) doc.getMap(name);
  return doc;
}
export const ops: CanvasOps = {
  placeItem: core.placeItem,
  moveNodes: core.moveBy,
  resizeNode: core.resizeNode,
  setView: core.setView,
  setDisplay: core.setDisplay,
  explode: core.explode,
  detach: (doc, id, origin, embedded) => core.detach(doc, id, origin, embedded),
  deleteNodes: core.remove,
  listItemNodes: core.listItemNodes,
};
