import { CanvasUpdatesTooLargeError, readStoredCanvasUpdates } from "@stash/data";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import * as Y from "yjs";
import { CanvasUnavailableError } from "./canvas";

/**
 * How many nodes (artboards and sections) a canvas holds as the sync server stored it (lane 1's
 * readStoredCanvasUpdates, from the canvas database at canvasDbPath(), the file apps/sync writes). The server stores
 * every update it accepts (apps/sync store.ts appendUpdate) before it applies it, inside a write transaction on the
 * store database that first checks the canvas is live (server.ts append and checked). Read inside a store transaction,
 * which holds that write lock, this is every node the canvas holds, and stays so through that transaction: a write that
 * lands later finds the canvas soft deleted, if the transaction deleted it, and is refused. A canvas the server never
 * stored holds none. Null when its stored updates come to more than an undo reads (CANVAS_UPDATES_READ_MAX_BYTES): a
 * canvas created empty that has grown so far cannot be checked, so the caller refuses. Throws
 * CanvasUnavailableError("canvas-unreachable") when the database cannot be read or its document is incomplete, so the
 * caller writes nothing.
 */
export function storedCanvasNodeCount(workspaceId: string, canvasId: string): number | null {
  try {
    const updates = readStoredCanvasUpdates(canvasDocName(workspaceId, canvasId), workspaceId, canvasId);
    if (updates.length === 0) return 0;
    const doc = createCanvasDoc();
    try {
      Y.applyUpdate(doc, Y.mergeUpdates(updates));
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) throw new Error("the stored document is incomplete");
      return doc.getMap("artboards").size + doc.getMap("sections").size;
    } finally { doc.destroy(); }
  } catch (e) {
    if (e instanceof CanvasUpdatesTooLargeError) return null;
    throw new CanvasUnavailableError("canvas-unreachable", `canvas ${canvasId} could not be read as the sync server stored it to check that it is empty (${e instanceof Error ? e.message : "unreadable"}); nothing was undone`, canvasId);
  }
}

/**
 * The node fields that bind a library item, as the sync server checks them when a node is written (@stash/doc
 * validate.ts bindingProblem): `itemId` (an item node or a frame layer shows the item) and `fontItemId` (a text node
 * sets its type in the font item). Read on every node, whatever its type, so a later node type that binds under these
 * names counts too. One list for the live document and the stored canvases alike; local until @stash/doc exports the
 * list its validator reads (Needs integrator).
 */
export const NODE_ITEM_BINDINGS = ["itemId", "fontItemId"] as const;
export type NodeItemBinding = (typeof NODE_ITEM_BINDINGS)[number];
export type BoundNode = { node: string; itemId: string; binding: NodeItemBinding };

/** A canvas node whose value is not a shared map (the sync server refuses to write one): what it binds cannot be read. */
export class UnreadableNodeError extends Error {
  constructor(readonly node: string) { super(`canvas node ${node} is not a shared map, so what it binds cannot be read`); }
}

/**
 * The nodes of a canvas document that bind one of these items through any of NODE_ITEM_BINDINGS: node id, item id
 * and the field. Throws UnreadableNodeError on a node that is not a shared map, rather than passing it over.
 */
export function nodesShowingItems(doc: Y.Doc, itemIds: ReadonlySet<string>): BoundNode[] {
  const out: BoundNode[] = [];
  for (const root of ["artboards", "sections"]) {
    doc.getMap(root).forEach((value, node) => {
      if (!(value instanceof Y.Map)) throw new UnreadableNodeError(node);
      for (const binding of NODE_ITEM_BINDINGS) {
        const itemId = value.get(binding);
        if (typeof itemId === "string" && itemIds.has(itemId)) out.push({ node, itemId, binding });
      }
    });
  }
  return out;
}

/**
 * The nodes of a canvas, as the sync server stored it (see storedCanvasNodeCount), that bind one of these items
 * (nodesShowingItems). Read inside a store transaction, this holds until it commits. Null when its stored updates come
 * to more than an undo reads, so the caller cannot tell. Throws UnreadableNodeError on a stored node that is not a
 * shared map, and CanvasUnavailableError("canvas-unreachable") when the updates cannot be read or the stored document
 * is incomplete.
 */
export function storedCanvasItemNodes(workspaceId: string, canvasId: string, itemIds: ReadonlySet<string>): BoundNode[] | null {
  if (itemIds.size === 0) return [];
  try {
    const updates = readStoredCanvasUpdates(canvasDocName(workspaceId, canvasId), workspaceId, canvasId);
    if (updates.length === 0) return [];
    const doc = createCanvasDoc();
    try {
      Y.applyUpdate(doc, Y.mergeUpdates(updates));
      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) throw new Error("the stored document is incomplete");
      return nodesShowingItems(doc, itemIds);
    } finally { doc.destroy(); }
  } catch (e) {
    if (e instanceof CanvasUpdatesTooLargeError) return null;
    if (e instanceof UnreadableNodeError) throw e;
    throw new CanvasUnavailableError("canvas-unreachable", `canvas ${canvasId} could not be read as the sync server stored it to check what it shows (${e instanceof Error ? e.message : "unreadable"}); nothing more was changed`, canvasId);
  }
}
