import { CanvasUpdatesTooLargeError, readStoredCanvasRows, storedCanvasRevisions } from "@stash/data";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import * as Y from "yjs";
import { CanvasUnavailableError } from "./canvas";

/*
 * A canvas as the sync server stored it (lane 1's readStoredCanvasRows, from the canvas database at canvasDbPath(), the
 * file apps/sync writes). The server stores every update it accepts (apps/sync store.ts appendUpdate) inside a write
 * transaction on the store database that first checks the canvas is live and reads again every item the update binds
 * (#6, server.ts append). Read inside a store transaction, which holds that write lock, the stored updates are every
 * update the canvas holds, and no update is added to them through that transaction: a write that lands later finds the
 * canvas soft deleted, or the items gone, if the transaction did that, and is refused. The server's compaction
 * (compactDoc) does not take that lock, but it only replaces the stored updates with one holding the same document.
 *
 * The server waits at most 200 ms for that lock (#6), and decoding a canvas's stored updates can take far longer (about
 * 0.7 s for 2,000 small edits not yet compacted), as can reading every stored update of a large workspace. So the undo
 * reads each canvas before its store transaction (scanStoredCanvas) and keeps the document it decoded. In the
 * transaction it reads each canvas's revision (storedCanvasRevisions: how many updates, and the seq of the newest, for
 * every canvas in one query), and reads nothing more of a canvas whose revision is the one it read. Rows of doc_updates
 * are never rewritten and its seq is AUTOINCREMENT (apps/sync store.ts only inserts, and compacts by deleting then
 * inserting), so an unchanged revision is the same stored updates. A canvas that changed is read again: when the
 * updates it read are all still there (only appended to), the ones stored since are applied to the kept document, as
 * Yjs applies them, and each node they changed is read again; otherwise (compacted, or no document kept) it is decoded
 * whole.
 */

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

/** A canvas root document's stored updates at one moment (storedCanvasRevisions): how many, and the seq of the newest (0: none). */
export type StoredCanvasRevision = { count: number; lastSeq: number };

/** The shared maps of a canvas document whose entries are its nodes. */
const NODE_ROOTS = ["artboards", "sections"] as const;
const nodeCount = (doc: Y.Doc) => NODE_ROOTS.reduce((n, root) => n + doc.getMap(root).size, 0);

/** What one node binds among `itemIds`; "unreadable" for a node that is not a shared map. */
function bindingsOf(node: string, value: unknown, itemIds: ReadonlySet<string>): BoundNode[] | "unreadable" {
  if (!(value instanceof Y.Map)) return "unreadable";
  const out: BoundNode[] = [];
  for (const binding of NODE_ITEM_BINDINGS) {
    const itemId: unknown = value.get(binding);
    if (typeof itemId === "string" && itemIds.has(itemId)) out.push({ node, itemId, binding });
  }
  return out;
}

/**
 * The nodes of a canvas document that bind one of these items through any of NODE_ITEM_BINDINGS: node id, item id
 * and the field. Throws UnreadableNodeError on a node that is not a shared map, rather than passing it over.
 */
export function nodesShowingItems(doc: Y.Doc, itemIds: ReadonlySet<string>): BoundNode[] {
  const out: BoundNode[] = [];
  for (const root of NODE_ROOTS) {
    doc.getMap(root).forEach((value, node) => {
      const found = bindingsOf(node, value, itemIds);
      if (found === "unreadable") throw new UnreadableNodeError(node);
      out.push(...found);
    });
  }
  return out;
}

/** Where a node sits: its map and key (two maps may use one key). */
const at = (root: string, node: string) => `${root}\u0000${node}`;
const bindingKey = (b: BoundNode) => `${b.node}\u0000${b.binding}\u0000${b.itemId}`;

/**
 * A canvas decoded from its stored updates, kept so that updates stored later can be applied to it: the `count`
 * updates it holds, up to seq `lastSeq`, and, for the items it was read for, each node that binds one of them or is
 * unreadable. Only the stored-canvas reads below change it.
 */
class StoredCanvasView {
  /** By node (at()): what it binds among `items`, or "unreadable". Nodes that bind none are left out. */
  readonly nodes = new Map<string, BoundNode[] | "unreadable">();
  nodeCount = 0;
  constructor(readonly canvasId: string, readonly items: ReadonlySet<string>, public doc: Y.Doc | null, public count: number, public lastSeq: number) {}

  /** Reads these nodes of `doc` again (every node when `which` is null). */
  read(doc: Y.Doc, which: Iterable<string> | null): void {
    if (which === null) this.nodes.clear();
    for (const root of NODE_ROOTS) {
      const map = doc.getMap(root);
      const keys = which === null ? [...map.keys()] : [...which].filter((k) => k.startsWith(`${root}\u0000`)).map((k) => k.slice(root.length + 1));
      for (const node of keys) {
        this.nodes.delete(at(root, node));
        if (!map.has(node)) continue;
        const found = this.items.size === 0 ? [] : bindingsOf(node, map.get(node), this.items);
        if (found === "unreadable" || found.length > 0) this.nodes.set(at(root, node), found);
      }
    }
    this.nodeCount = nodeCount(doc);
  }
  get bound(): BoundNode[] { return [...this.nodes.values()].flatMap((v) => (v === "unreadable" ? [] : v)); }
  get unreadable(): string | null {
    for (const [k, v] of this.nodes) if (v === "unreadable") return k.slice(k.indexOf("\u0000") + 1);
    return null;
  }
}

/**
 * A canvas's stored updates, read before the store transaction: how many, the seq of the newest (0: none), and what
 * they hold: the node count, the nodes that bind one of `items`, the items it was read for, and the first node that is
 * not a shared map (`unreadable`). `view` keeps the decoded document when the scan's budget allowed (scanStoredCanvas).
 */
export type StoredScan =
  | { kind: "read"; count: number; lastSeq: number; nodes: number; items: ReadonlySet<string>; bound: BoundNode[]; unreadable: string | null; view: StoredCanvasView }
  | { kind: "too-large" };

/**
 * How many bytes of stored updates the documents kept by one set of scans may come to (see scanStoredCanvas). A decoded
 * document takes far more memory than its updates: about 18 times for a canvas of 100 nodes stored as 100 separate
 * edits (1.2 GB of heap for 66 MB of updates across 1,000 such canvases). So about 75 MB of heap at most, kept for the
 * canvases stored to most recently (the route scans them first), which are the likeliest to change again before the
 * transaction; any other canvas that does is decoded whole there.
 */
export const KEPT_DOCUMENTS_MAX_BYTES = 4 * 1024 * 1024;
export type KeepBudget = { bytes: number };

/** A canvas, or the list of them, could not be read as the sync server stored it: nothing more is read or written. */
export class StoredCanvasUnavailableError extends CanvasUnavailableError {
  constructor(message: string, canvasId?: string) { super("canvas-unreachable", message, canvasId); this.name = "StoredCanvasUnavailableError"; }
}
const unreadable = (canvasId: string, why: string, e: unknown) =>
  new StoredCanvasUnavailableError(`canvas ${canvasId} could not be read as the sync server stored it ${why} (${e instanceof Error ? e.message : "unreadable"})`, canvasId);

/** A canvas's stored updates after `afterSeq` with their seqs, and how many it holds up to it; null when they come to more than an undo reads. */
function storedRows(workspaceId: string, canvasId: string, why: string, afterSeq = 0): ReturnType<typeof readStoredCanvasRows> | null {
  try {
    return readStoredCanvasRows(canvasDocName(workspaceId, canvasId), workspaceId, canvasId, { afterSeq });
  } catch (e) {
    if (e instanceof CanvasUpdatesTooLargeError) return null;
    throw unreadable(canvasId, why, e);
  }
}

/** Applies stored updates to `doc` in one transaction; throws CanvasUnavailableError when they cannot be decoded or leave it incomplete. */
function apply(doc: Y.Doc, canvasId: string, updates: readonly Uint8Array[], why: string): void {
  try {
    if (updates.length > 0) Y.applyUpdate(doc, Y.mergeUpdates([...updates]));
  } catch (e) { throw unreadable(canvasId, why, e); }
  if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) throw unreadable(canvasId, why, new Error("the stored document is incomplete"));
}

/** A canvas decoded whole from these stored rows, as a view for `items`; its document kept only when `keep`. */
function decodeWhole(canvasId: string, items: ReadonlySet<string>, rows: readonly { seq: number; data: Uint8Array }[], why: string, keep: boolean): StoredCanvasView {
  const doc = createCanvasDoc();
  try {
    apply(doc, canvasId, rows.map((r) => r.data), why);
    const view = new StoredCanvasView(canvasId, items, keep ? doc : null, rows.length, rows.at(-1)?.seq ?? 0);
    view.read(doc, null);
    return view;
  } finally { if (!keep) doc.destroy(); }
}

/**
 * Reads a canvas as the sync server stored it, before the store transaction: its node count and the nodes that bind
 * one of these items (none asked: none read). With `budget`, the decoded document is kept, so the transaction applies
 * to it only the updates stored since, while the stored updates of the documents kept come to no more than the budget
 * (each kept one takes its bytes from it); a canvas past it is decoded whole in the transaction if it changed. Null
 * when it cannot be read now; the transaction then reads it whole.
 */
export function scanStoredCanvas(workspaceId: string, canvasId: string, itemIds: ReadonlySet<string>, budget?: KeepBudget): StoredScan | null {
  try {
    const read = storedRows(workspaceId, canvasId, "before the undo");
    if (read === null) return { kind: "too-large" };
    const bytes = read.rows.reduce((n, r) => n + r.data.byteLength, 0);
    const keep = budget !== undefined && bytes <= budget.bytes;
    if (keep) budget.bytes -= bytes;
    const view = decodeWhole(canvasId, new Set(itemIds), read.rows, "before the undo", keep);
    return { kind: "read", count: view.count, lastSeq: view.lastSeq, nodes: view.nodeCount, items: view.items, bound: view.bound, unreadable: view.unreadable, view };
  } catch { return null; }
}

/**
 * Brings the view a scan kept up to the canvas as stored now. "current": the view holds it (nothing was stored since,
 * or the updates stored since were all appended and are now applied to its document, and each node they changed was
 * read again). "whole": the canvas must be decoded whole (its stored updates were replaced, as compaction does, or no
 * document was kept), with its rows when they were read already. "too-large": more than an undo reads.
 */
function catchUp(
  view: StoredCanvasView, workspaceId: string, why: string, revision?: StoredCanvasRevision,
): { kind: "current" } | { kind: "whole"; rows?: { seq: number; data: Uint8Array }[] } | { kind: "too-large" } {
  if (revision !== undefined && revision.count === view.count && revision.lastSeq === view.lastSeq) return { kind: "current" };
  const read = storedRows(workspaceId, view.canvasId, why, view.lastSeq);
  if (read === null) return { kind: "too-large" };
  if (read.kept !== view.count) return read.kept === 0 ? { kind: "whole", rows: read.rows } : { kind: "whole" };
  if (read.rows.length === 0) return { kind: "current" };
  const doc = view.doc;
  if (doc === null) return { kind: "whole" };
  const changed = new Set<string>();
  const stop = NODE_ROOTS.map((root) => {
    const map = doc.getMap(root);
    const seen = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
      for (const ev of events) {
        if (ev.path.length > 0) changed.add(at(root, String(ev.path[0])));
        else for (const key of ev.keys.keys()) changed.add(at(root, key));
      }
    };
    map.observeDeep(seen);
    return () => map.unobserveDeep(seen);
  });
  try {
    apply(doc, view.canvasId, read.rows.map((r) => r.data), why);
  } catch (e) {
    // Half applied, or incomplete: this document is no longer the stored canvas at any revision.
    view.doc = null;
    doc.destroy();
    throw e;
  } finally { for (const s of stop) s(); }
  view.count += read.rows.length;
  view.lastSeq = read.rows.at(-1)!.seq;
  view.read(doc, changed);
  return { kind: "current" };
}

/**
 * The scan's view when it can answer for these items (it was read for all of them), else null. A view whose document
 * was not kept still answers while nothing was stored since.
 */
const viewFor = (before: StoredScan | null | undefined, itemIds: ReadonlySet<string>): StoredCanvasView | null =>
  before?.kind === "read" && [...itemIds].every((id) => before.items.has(id)) ? before.view : null;

/**
 * Every canvas root document of the workspace with stored updates, live or soft-deleted (a soft-deleted canvas keeps
 * its document and can be restored), by canvas id: its revision. Read inside the store transaction, once, so each canvas
 * read after it is read again only when it changed. Throws CanvasUnavailableError("canvas-unreachable") when the canvas
 * database cannot be read.
 */
export function storedCanvases(workspaceId: string): Map<string, StoredCanvasRevision> {
  try { return storedCanvasRevisions(workspaceId); } catch (e) {
    throw new StoredCanvasUnavailableError(`the canvases could not be listed as the sync server stored them (${e instanceof Error ? e.message : "unreadable"})`);
  }
}
/** The revision of a canvas the sync server stored nothing for. */
export const NOTHING_STORED: StoredCanvasRevision = { count: 0, lastSeq: 0 };

/**
 * How many nodes (artboards and sections) a canvas holds as the sync server stored it. Read inside a store
 * transaction, this is every node the canvas holds and stays so through that transaction (above). With `before`, read
 * before the transaction, the count comes from it as brought up to date (catchUp), and the canvas is decoded whole only
 * when that cannot be done. `revision`: the canvas's revision read in the transaction (storedCanvases), if read. A
 * canvas the server never stored holds none. Null when its stored updates come to more than an undo reads: a canvas
 * created empty that has grown so far cannot be checked, so the caller refuses. Throws
 * CanvasUnavailableError("canvas-unreachable") when the database cannot be read or its document is incomplete, so the
 * caller writes nothing.
 */
export function storedCanvasNodeCount(workspaceId: string, canvasId: string, before?: StoredScan | null, revision?: StoredCanvasRevision): number | null {
  const why = "to check that it is empty";
  const view = before?.kind === "read" ? before.view : null;
  let rows: { seq: number; data: Uint8Array }[] | undefined;
  if (view) {
    const now = catchUp(view, workspaceId, why, revision);
    if (now.kind === "too-large") return null;
    if (now.kind === "current") return view.nodeCount;
    rows = now.rows;
  }
  if (rows === undefined) {
    const read = storedRows(workspaceId, canvasId, why);
    if (read === null) return null;
    rows = read.rows;
  }
  return decodeWhole(canvasId, new Set(), rows, why, false).nodeCount;
}

/**
 * The nodes of a canvas, as the sync server stored it, that bind one of these items (nodesShowingItems), and the
 * items among them that are bound now where `before` did not find them bound (`since`: a node placed or restored, or
 * a font set, while the undo was being checked). Read inside a store transaction, this holds until it commits (above).
 * With `before` (read for all these items), the canvas is brought up to date from it (catchUp); otherwise it is decoded
 * whole, and `since` is empty without `before`. Either way the answer is what decoding the stored canvas whole gives.
 * `revision`: as for storedCanvasNodeCount. Null when its stored updates come to more than an undo reads, so the caller
 * cannot tell. Throws UnreadableNodeError on a stored node that is not a shared map, and
 * CanvasUnavailableError("canvas-unreachable") when the updates cannot be read or the stored document is incomplete.
 */
export function storedCanvasItemNodes(
  workspaceId: string, canvasId: string, itemIds: ReadonlySet<string>, before?: StoredScan | null, revision?: StoredCanvasRevision,
): { bound: BoundNode[]; since: string[] } | null {
  if (itemIds.size === 0) return { bound: [], since: [] };
  const why = "to check what it shows";
  const view = viewFor(before, itemIds);
  let now: StoredCanvasView | null = null, rows: { seq: number; data: Uint8Array }[] | undefined;
  if (view) {
    const caught = catchUp(view, workspaceId, why, revision);
    if (caught.kind === "too-large") return null;
    if (caught.kind === "current") now = view;
    else rows = caught.rows;
  }
  if (now === null) {
    if (rows === undefined) {
      const read = storedRows(workspaceId, canvasId, why);
      if (read === null) return null;
      rows = read.rows;
    }
    now = decodeWhole(canvasId, itemIds, rows, why, false);
  }
  const node = now.unreadable;
  if (node !== null) throw new UnreadableNodeError(node);
  const bound = now.bound.filter((b) => itemIds.has(b.itemId));
  // Read for these items before: what binds them now and did not then. A scan read for other items cannot tell.
  const known = new Set(view && before?.kind === "read" ? before.bound.map(bindingKey) : []);
  const since = view ? [...new Set(bound.filter((b) => !known.has(bindingKey(b))).map((b) => b.itemId))] : [];
  return { bound, since };
}
