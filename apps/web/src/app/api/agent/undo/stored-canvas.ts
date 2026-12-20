import { CanvasUpdatesTooLargeError, readStoredCanvasUpdates } from "@stash/data";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { CanvasUnavailableError } from "./canvas";

/*
 * A canvas as the sync server stored it (lane 1's readStoredCanvasUpdates, from the canvas database at canvasDbPath(),
 * the file apps/sync writes). The server stores every update it accepts (apps/sync store.ts appendUpdate) inside a
 * write transaction on the store database that first checks the canvas is live and reads again every item the update
 * binds (#6, server.ts append). Read inside a store transaction, which holds that write lock, the stored updates are
 * every update the canvas holds, and stay so through that transaction: a write that lands later finds the canvas soft
 * deleted, or the items gone, if the transaction did that, and is refused.
 *
 * The server waits at most 200 ms for that lock (#6), and decoding a canvas's stored updates can take far longer (about
 * 0.7 s for 2,000 small edits not yet compacted). So the undo reads each canvas before its store transaction
 * (scanStoredCanvas). In the transaction it reads the updates again, which is quick, and while the ones it read before
 * are still the first ones stored, unchanged (a digest of them), it decodes only the updates stored since. A canvas
 * whose stored updates changed otherwise (the server compacts them into one) is decoded whole in the transaction.
 */

/**
 * A canvas's stored updates, read before the store transaction: how many, a digest of them, and what they hold: the
 * node count, and the nodes that bind one of `items`, the items it was read for (or the first node that is not a
 * shared map, `unreadable`).
 */
export type StoredScan =
  | { kind: "read"; count: number; digest: string; nodes: number; items: ReadonlySet<string>; bound: BoundNode[]; unreadable: string | null }
  | { kind: "too-large" };

/** The stored updates of a canvas, oldest first; null when they come to more than an undo reads (CANVAS_UPDATES_READ_MAX_BYTES). */
function storedUpdates(workspaceId: string, canvasId: string, why: string): Uint8Array[] | null {
  try {
    return readStoredCanvasUpdates(canvasDocName(workspaceId, canvasId), workspaceId, canvasId);
  } catch (e) {
    if (e instanceof CanvasUpdatesTooLargeError) return null;
    throw unreadable(canvasId, why, e);
  }
}
const unreadable = (canvasId: string, why: string, e: unknown) =>
  new CanvasUnavailableError("canvas-unreachable", `canvas ${canvasId} could not be read as the sync server stored it ${why} (${e instanceof Error ? e.message : "unreadable"}); nothing was changed`, canvasId);

/** A digest of the first `count` stored updates, each with its length, so no two lists of updates share one. */
function digestOf(updates: readonly Uint8Array[], count: number): string {
  const hash = createHash("sha256");
  for (const update of updates.slice(0, count)) hash.update(`${update.byteLength}:`).update(update);
  return hash.digest("base64url");
}

/** Decodes stored updates into a canvas document for `read`; throws CanvasUnavailableError when they cannot be decoded or are incomplete. */
function decoded<T>(canvasId: string, updates: readonly Uint8Array[], why: string, read: (doc: Y.Doc) => T): T {
  const doc = createCanvasDoc();
  try {
    try {
      if (updates.length > 0) Y.applyUpdate(doc, Y.mergeUpdates([...updates]));
    } catch (e) { throw unreadable(canvasId, why, e); }
    if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) throw unreadable(canvasId, why, new Error("the stored document is incomplete"));
    return read(doc);
  } finally { doc.destroy(); }
}
const nodeCount = (doc: Y.Doc) => doc.getMap("artboards").size + doc.getMap("sections").size;

/**
 * Reads a canvas as the sync server stored it, before the store transaction: its node count and the nodes that bind
 * one of these items (none asked: none read). Null when it cannot be read now; the transaction then reads it whole.
 */
export function scanStoredCanvas(workspaceId: string, canvasId: string, itemIds: ReadonlySet<string>): StoredScan | null {
  try {
    const updates = storedUpdates(workspaceId, canvasId, "before the undo");
    if (updates === null) return { kind: "too-large" };
    return decoded(canvasId, updates, "before the undo", (doc) => {
      let bound: BoundNode[] = [], unreadableNode: string | null = null;
      if (itemIds.size > 0) {
        try { bound = nodesShowingItems(doc, itemIds); } catch (e) {
          if (!(e instanceof UnreadableNodeError)) throw e;
          unreadableNode = e.node;
        }
      }
      return { kind: "read" as const, count: updates.length, digest: digestOf(updates, updates.length), nodes: nodeCount(doc), items: new Set(itemIds), bound, unreadable: unreadableNode };
    });
  } catch { return null; }
}

/** The updates stored since `before`, when the ones it read are still the first ones stored, unchanged; otherwise null. */
function storedSince(updates: readonly Uint8Array[], before: StoredScan | null | undefined): Uint8Array[] | null {
  if (before?.kind !== "read" || updates.length < before.count || digestOf(updates, before.count) !== before.digest) return null;
  return updates.slice(before.count);
}

/**
 * How many nodes (artboards and sections) a canvas holds as the sync server stored it. Read inside a store
 * transaction, this is every node the canvas holds and stays so through that transaction (above). With `before`, read
 * before the transaction, the count is taken from it when no update was stored since, and the canvas is decoded whole
 * otherwise. A canvas the server never stored holds none. Null when its stored updates come to more than an undo reads:
 * a canvas created empty that has grown so far cannot be checked, so the caller refuses. Throws
 * CanvasUnavailableError("canvas-unreachable") when the database cannot be read or its document is incomplete, so the
 * caller writes nothing.
 */
export function storedCanvasNodeCount(workspaceId: string, canvasId: string, before?: StoredScan | null): number | null {
  const why = "to check that it is empty";
  const updates = storedUpdates(workspaceId, canvasId, why);
  if (updates === null) return null;
  if (before?.kind === "read" && storedSince(updates, before)?.length === 0) return before.nodes;
  return decoded(canvasId, updates, why, nodeCount);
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

/** Text a struct's content holds, to search for an item id in; null for content that holds none (a type, a deletion). */
function contentText(content: Y.Item["content"]): string | null {
  if (content instanceof Y.ContentType || content instanceof Y.ContentDeleted) return null;
  if (content instanceof Y.ContentString) return content.str;
  if (content instanceof Y.ContentBinary) return Buffer.from(content.content).toString("latin1");
  if (content instanceof Y.ContentDoc) return JSON.stringify({ guid: content.doc?.guid, opts: content.opts });
  if (content instanceof Y.ContentFormat) return `${content.key}\u0000${JSON.stringify(content.value)}`;
  if (content instanceof Y.ContentAny || content instanceof Y.ContentJSON || content instanceof Y.ContentEmbed) {
    return JSON.stringify(content.getContent(), (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v));
  }
  return "";
}

/**
 * The items of `itemIds` that any of these updates names: in a value it writes, under any key, or in the key or parent
 * name it writes at. Decoded each on its own, without the canvas they apply to, so it cannot tell which node a value
 * lands in, or whether a later deletion took it away; any mention counts. Content of a kind it cannot read names every
 * item.
 */
function itemsNamedIn(updates: readonly Uint8Array[], itemIds: ReadonlySet<string>): string[] {
  const named = new Set<string>();
  const search = (text: string | null) => { if (text) for (const id of itemIds) if (text.includes(id)) named.add(id); };
  for (const update of updates) {
    for (const struct of Y.decodeUpdate(update).structs) {
      if (!(struct instanceof Y.Item)) continue;
      search(struct.parentSub);
      if (typeof struct.parent === "string") search(struct.parent);
      const text = contentText(struct.content);
      if (text === "") for (const id of itemIds) named.add(id);
      else search(text);
    }
  }
  return [...named];
}

/**
 * The nodes of a canvas, as the sync server stored it, that bind one of these items (nodesShowingItems), and the
 * items an update stored since `before` names (`since`: such an update may bind one, in a node it adds or restores).
 * Read inside a store transaction, this holds until it commits (above). Without `before`, when it was read for other
 * items, or when the updates it read are no longer the first ones stored, unchanged, the canvas is decoded whole and
 * `since` is empty. Null when its
 * stored updates come to more than an undo reads, so the caller cannot tell. Throws UnreadableNodeError on a stored
 * node that is not a shared map, and CanvasUnavailableError("canvas-unreachable") when the updates cannot be read or
 * the stored document is incomplete.
 */
export function storedCanvasItemNodes(
  workspaceId: string, canvasId: string, itemIds: ReadonlySet<string>, before?: StoredScan | null,
): { bound: BoundNode[]; since: string[] } | null {
  if (itemIds.size === 0) return { bound: [], since: [] };
  const why = "to check what it shows";
  const updates = storedUpdates(workspaceId, canvasId, why);
  if (updates === null) return null;
  const covered = before?.kind === "read" && [...itemIds].every((id) => before.items.has(id));
  const since = covered ? storedSince(updates, before) : null;
  if (before?.kind === "read" && since !== null) {
    if (before.unreadable !== null) throw new UnreadableNodeError(before.unreadable);
    try {
      return { bound: before.bound.filter((b) => itemIds.has(b.itemId)), since: itemsNamedIn(since, itemIds) };
    } catch (e) {
      throw unreadable(canvasId, why, e);
    }
  }
  return { bound: decoded(canvasId, updates, why, (doc) => nodesShowingItems(doc, itemIds)), since: [] };
}
