// Undo for receipt changes that are not typed row changes (untyped `action` rows and trash entries): those recorded
// before typed changes existed, and the component and canvas writes, which have no typed rows. An inverse here runs
// only when it can check what it undoes: that the thing is still exactly what the run left, and that nothing was
// added on top of it. Otherwise it refuses with a typed conflict before writing, and the whole receipt is refused.
// A record that cannot say what the run left (board, save, item and pick records from before typed changes, a toolbar
// record without `after`, a rename without its title) is refused as unsupported: undoing it could delete or overwrite
// a later edit, and nothing here can tell. Board, save, item and pick writes record typed changes now.
import {
  CANVAS_UPDATES_READ_MAX_BYTES, ChromeStore, ComponentStore, PickStore, UndoConflictError, readCanvasPickRows, readItemPickRows, readItemRow, type ReceiptStore, type Store, type TrashEntry,
} from "@stash/data";
import { CanvasChromeConfigSchema, ComponentArtifactSchema, ComponentRuntimeSchema, StashItemSchema, type ComponentArtifact, type UndoConflict } from "@stash/schema";
import { storedCanvasNodeCount, type StoredScan } from "./stored-canvas";

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** JSON with object keys sorted, so two equal configs compare equal whatever their key order. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (isRecord(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/** A toolbar config for comparison: every write stamps a new updatedAt, so it is left out. */
const toolbarOf = (config: unknown): string => canonical(isRecord(config) ? { ...config, updatedAt: undefined } : config);

const refuse = (entity: UndoConflict["entity"], id: string, code: UndoConflict["code"], message: string): UndoConflictError =>
  new UndoConflictError([{ entity, id: id.slice(0, 400), code, message: message.slice(0, 500) }]);
/** A record from before this guard existed: it does not say what the run left, so its undo cannot check it. */
const tooOld = (action: string, id: string): UndoConflictError =>
  refuse("change", `${action}:${id}`, "unsupported", `this ${action.replaceAll("_", " ")} was recorded without the state it left, so its undo cannot check for later edits and could lose one; nothing was undone, change it by hand`);
const idOf = (v: unknown): string => (typeof v === "string" ? v : "?");
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** A live canvas's summary, or null (deleted or never registered). */
const liveCanvas = (store: Store, canvasId: string) => store.listCanvasSummaries().find((c) => c.id === canvasId) ?? null;

/**
 * A component as compared for undo: every field, its version included, but its stamps (as typed row changes ignore
 * stamps), key order aside. Every edit bumps the version and a trash restore keeps it (ComponentStore.put), so an
 * edit since the run shows in the version even when it put the same content back.
 */
const componentOf = (a: unknown): string =>
  canonical(isRecord(a) ? { ...a, createdAt: undefined, updatedAt: undefined } : a);
/**
 * Refuses (nothing written) unless the component still holds exactly what the run left (`after`). Returns the
 * current artifact, or null when it is gone.
 */
/**
 * A component record names one component throughout: its artifactId, the id of the state the run left (`after`) and,
 * for an edit, the id of the state before it. A record that names another anywhere is damaged and refused whole, so
 * its undo never writes over an unrelated component.
 */
function sameComponent(action: string, artifactId: string, ...states: unknown[]): void {
  if (states.every((s) => isRecord(s) && s.id === artifactId)) return;
  throw refuse("change", `${action}:${artifactId}`, "unsupported", `this ${action.replaceAll("_", " ")} record names another component than ${artifactId}; it is damaged, so nothing was undone`);
}
function guardComponent(components: ComponentStore, id: string, after: unknown): ComponentArtifact | null {
  const cur = components.get(id);
  if (cur && componentOf(cur) !== componentOf(after)) throw refuse("change", `component:${id}`, "changed", `component ${id} was edited after the run`);
  return cur;
}

export type RestoredResult = {
  trashId: string;
  entityType: string;
  entityId: string;
  restored?: unknown;
  alreadyRestored?: boolean;
};

export function restoreTrashEntry(store: Store, receipts: ReceiptStore, trashId: string): RestoredResult | null {
  const entry = receipts.getTrash(trashId);
  if (!entry) return null;
  if (entry.restoredAt !== null) {
    return { trashId: entry.id, entityType: entry.entityType, entityId: entry.entityId, alreadyRestored: true };
  }
  const restored = restorePayload(store, entry);
  if (!receipts.restoreTrash(trashId)) {
    throw new Error("trash entry already restored");
  }
  return { trashId: entry.id, entityType: entry.entityType, entityId: entry.entityId, restored };
}

/**
 * Puts a deleted canvas back exactly: the same id, title and creation stamp, and (since a delete is soft and its
 * document and makes never leave disk) the same content. A canvas that is live already is left as it is. One that is
 * gone for good, or was never in this workspace, is refused: undo never registers a new canvas in its place.
 */
function restoreCanvasExactly(store: Store, canvasId: string): { id: string; title: string; alreadyRestored?: true } {
  const live = liveCanvas(store, canvasId);
  if (live) return { id: canvasId, title: live.title, alreadyRestored: true };
  if (!store.restoreCanvas(canvasId)) throw refuse("change", `canvas:${canvasId}`, "missing", `canvas ${canvasId} is gone for good, so it cannot be put back with its own id and content`);
  return { id: canvasId, title: liveCanvas(store, canvasId)?.title ?? "" };
}

function restorePayload(store: Store, entry: TrashEntry): unknown {
  const payload = entry.payload as Record<string, unknown> | null;
  if (entry.entityType === "item" || entry.entityType === "stash_item") {
    const direct = StashItemSchema.safeParse(payload);
    const wrapped = !direct.success && payload && typeof payload === "object" && "item" in payload
      ? StashItemSchema.safeParse(payload.item)
      : null;
    const item = direct.success ? direct.data : wrapped?.success ? wrapped.data : null;
    if (!item) throw new Error(`cannot restore ${entry.entityType} ${entry.entityId}: invalid payload`);
    // Never over an item that exists again: the same one is left as it is, a different one is refused.
    const now = readItemRow(store, item.id);
    if (now) {
      const held = StashItemSchema.safeParse(JSON.parse(now.json));
      if (held.success && canonical(held.data) === canonical(item)) return held.data;
      throw refuse("item", item.id, "occupied", `item ${item.id} exists again and differs from the deleted one; restoring it would overwrite it`);
    }
    const put = store.putItem(item);
    const saves = payload && typeof payload === "object" && Array.isArray(payload.saves) ? payload.saves : [];
    for (const s of saves) {
      if (s && typeof s === "object" && typeof (s as Record<string, unknown>).boardId === "string") {
        const boardId = String((s as Record<string, unknown>).boardId);
        const part = typeof (s as Record<string, unknown>).part === "string" ? String((s as Record<string, unknown>).part) : null;
        if (store.getBoard(boardId)) store.addSaves(boardId, [put.id], part);
      }
    }
    const memberships = payload && typeof payload === "object" && Array.isArray(payload.memberships) ? payload.memberships : [];
    for (const m of memberships) {
      if (!m || typeof m !== "object") continue;
      const rec = m as Record<string, unknown>;
      if (typeof rec.kitId !== "string" || typeof rec.itemId !== "string" || typeof rec.role !== "string") continue;
      const part = typeof rec.part === "string" ? rec.part : null;
      try {
        store.addMembership({ kitId: rec.kitId, itemId: rec.itemId, part, role: rec.role });
      } catch {
        // Ignore if the companion kit or member item was also deleted.
      }
    }
    return put;
  }

  if (entry.entityType === "board" && payload && typeof payload === "object") {
    const restoreSingleBoard = (src: Record<string, unknown>, saves: unknown[], fallbackId?: string) => {
      const boardId = typeof src.id === "string" && src.id.trim() ? src.id : fallbackId;
      const title = typeof src.title === "string" && src.title.trim() ? src.title.trim() : null;
      if (!title) throw new Error(`cannot restore ${entry.entityType} ${entry.entityId}: invalid payload`);
      // A board that exists again (restored already) is left exactly as it is: its saves are not added back over
      // whatever was done to it since.
      const existing = boardId ? store.getBoard(boardId) : null;
      if (existing) return existing;
      const parentId = typeof src.parentId === "string" && store.getBoard(src.parentId) ? src.parentId : null;
      const cover = typeof src.cover === "string" ? src.cover : null;
      const ord = typeof src.ord === "number" && Number.isInteger(src.ord) && src.ord >= 0 ? src.ord : undefined;
      const board = store.createBoard({
        ...(boardId ? { id: boardId } : {}),
        title,
        description: typeof src.description === "string" ? src.description : null,
        parentId,
        isPrivate: Boolean(src.isPrivate),
        cover,
        ...(ord !== undefined ? { ord } : {}),
      });
      for (const s of saves) {
        if (s && typeof s === "object" && typeof (s as Record<string, unknown>).itemId === "string") {
          const itemId = String((s as Record<string, unknown>).itemId);
          const part = typeof (s as Record<string, unknown>).part === "string" ? String((s as Record<string, unknown>).part) : null;
          try { store.addSaves(board.id, [itemId], part); } catch {}
        }
      }
      return board;
    };

    if (Array.isArray(payload.tree) && payload.tree.length > 0) {
      const restoredBoards = [];
      for (const node of payload.tree) {
        if (!node || typeof node !== "object") {
          throw new Error(`cannot restore ${entry.entityType} ${entry.entityId}: invalid payload`);
        }
        const rec = node as Record<string, unknown>;
        const b = rec.board && typeof rec.board === "object" ? (rec.board as Record<string, unknown>) : null;
        if (!b) throw new Error(`cannot restore ${entry.entityType} ${entry.entityId}: invalid payload`);
        const saves = Array.isArray(rec.saves) ? rec.saves : [];
        restoredBoards.push(restoreSingleBoard(b, saves));
      }
      return restoredBoards[0];
    }

    const src = ("board" in payload && payload.board && typeof payload.board === "object" ? payload.board : payload) as Record<string, unknown>;
    const saves = Array.isArray(payload.saves) ? payload.saves : [];
    return restoreSingleBoard(src, saves, entry.entityId);
  }

  if (entry.entityType === "canvas") return restoreCanvasExactly(store, entry.entityId);

  if (entry.entityType === "component" && payload && typeof payload === "object") {
    const runtime = ComponentRuntimeSchema.safeParse(payload.runtime);
    if (typeof payload.title === "string" && typeof payload.code === "string" && runtime.success) {
      const components = new ComponentStore(store);
      const existing = components.get(entry.entityId), exact = ComponentArtifactSchema.safeParse({ ...payload, id: entry.entityId });
      // Never over a component that exists again: the same one is left as it is, a different one is refused.
      if (existing) {
        if (exact.success && componentOf(existing) === componentOf(exact.data)) return existing;
        throw refuse("change", `component:${entry.entityId}`, "occupied", `component ${entry.entityId} exists again and differs from the deleted one; restoring it would overwrite it`);
      }
      // The deleted component exactly, version and stamps included, so a record of the run that made or edited it
      // still compares by version after the restore. Only a payload too old to hold them is created afresh.
      if (exact.success) { components.put(exact.data); return components.get(entry.entityId); }
      return components.create({
        id: entry.entityId,
        title: payload.title,
        runtime: runtime.data,
        code: payload.code,
        css: typeof payload.css === "string" ? payload.css : undefined,
        propsSchema: payload.propsSchema && typeof payload.propsSchema === "object" ? (payload.propsSchema as Record<string, unknown>) : undefined,
        defaultProps: payload.defaultProps && typeof payload.defaultProps === "object" ? (payload.defaultProps as Record<string, unknown>) : undefined,
        sourceItemId: typeof payload.sourceItemId === "string" ? payload.sourceItemId : null,
        interactionModel: payload.interactionModel && typeof payload.interactionModel === "object" ? (payload.interactionModel as Record<string, unknown>) : null,
      });
    }
  }

  if (entry.entityType === "chrome" && payload && typeof payload === "object") {
    const scopeKey = typeof payload.scope === "string" ? payload.scope : "default";
    const parsed = CanvasChromeConfigSchema.safeParse("config" in payload ? payload.config : payload);
    if (parsed.success) {
      // Never over a toolbar set since: the same one is left as it is, a different one is refused.
      const chrome = new ChromeStore(store), now = chrome.get(scopeKey);
      if (now !== null) {
        if (toolbarOf(now) === toolbarOf(parsed.data)) return now;
        throw refuse("chrome", scopeKey, "changed", `the toolbar (${scopeKey}) was set again after it was reset; restoring would overwrite it`);
      }
      return chrome.set(parsed.data, scopeKey);
    }
  }

  if (entry.entityType === "pick" && payload && typeof payload === "object") {
    if (typeof payload.canvasId === "string" && typeof payload.itemId === "string") {
      // Never over a pick made again since: the same one is left as it is, one with another role is refused.
      const part = typeof payload.part === "string" ? payload.part : null, role = typeof payload.role === "string" ? payload.role : null;
      const now = readItemPickRows(store, payload.itemId).find((p) => p.canvasId === payload.canvasId && (p.part ?? null) === part);
      if (now) {
        if ((now.role ?? null) === role) return now;
        throw refuse("pick", `${payload.canvasId}/${payload.itemId}/${part ?? ""}`, "changed", `the pick of item ${payload.itemId} on canvas ${payload.canvasId} was made again with another role; restoring would overwrite it`);
      }
      return new PickStore(store).add(payload.canvasId, {
        itemId: payload.itemId,
        part: typeof payload.part === "string" ? payload.part : null,
        role: typeof payload.role === "string" ? payload.role : null,
      });
    }
  }

  throw new Error(`cannot restore ${entry.entityType} ${entry.entityId}: invalid payload`);
}

/**
 * Undoes an agent's canvas create: the canvas goes to the trash (a soft delete, like the person's own delete, so its
 * id, document and makes stay and it can be put back exactly). Only for a canvas that holds nothing the run could
 * not account for: refused, with nothing written, when it was renamed since or holds makes, picks or any node, since
 * the store cannot tell the run's nodes from a person's. Its nodes are counted here, in the caller's store transaction,
 * as the sync server stored them (stored-canvas.ts), so the count holds through the delete: a node a person adds while
 * the route checks another canvas is counted, and one added after the delete commits is refused by the server. The
 * route's earlier read of the live document (createdCanvasCheck in route.ts) only answers sooner. `before` is the
 * stored canvas as the route read it before the transaction: the transaction reads only what was stored since and
 * applies it to the document read then, and decodes the canvas whole only when that cannot be done (stored-canvas.ts).
 */
function undoCanvasCreate(store: Store, receipts: ReceiptStore, canvasId: string, title: string, before?: StoredScan | null): unknown {
  const live = liveCanvas(store, canvasId);
  if (!live) return null;
  if (live.title !== title) throw refuse("change", `canvas:${canvasId}`, "changed", `canvas ${canvasId} was renamed after the run`);
  const picks = readCanvasPickRows(store, canvasId).length;
  if (live.makes + picks > 0) {
    const what = [live.makes && plural(live.makes, "make"), picks && plural(picks, "pick")].filter(Boolean).join(" and ");
    throw refuse("change", `canvas:${canvasId}`, "dependents_added", `canvas ${canvasId} has ${what} added after the run`);
  }
  const nodes = storedCanvasNodeCount(store.scope.workspaceId, canvasId, before);
  if (nodes === null) {
    throw refuse("change", `canvas:${canvasId}`, "changed", `canvas ${canvasId} holds more stored edits than an undo reads (over ${CANVAS_UPDATES_READ_MAX_BYTES / 1024 / 1024} MiB), so it cannot be checked that it is empty, and its creation is not undone`);
  }
  if (nodes > 0) {
    throw refuse("change", `canvas:${canvasId}`, "dependents_added", `canvas ${canvasId} holds ${plural(nodes, "node")}, and the run's own cannot be told from a person's, so its creation is not undone`);
  }
  if (!store.deleteCanvas(canvasId)) return null;
  const trash = receipts.trashEntity("canvas", canvasId, { id: live.id, title: live.title, createdAt: live.createdAt });
  return { deletedCanvas: canvasId, trashId: trash.id };
}

/** `createdScans`: the canvases the change created, as the sync server stored them before the store transaction (undoCanvasCreate). */
export function undoLegacyChange(store: Store, receipts: ReceiptStore, change: Record<string, unknown>, createdScans?: ReadonlyMap<string, StoredScan | null>): unknown {
  if (typeof change.trashId === "string") {
    return restoreTrashEntry(store, receipts, change.trashId);
  }
  const action = typeof change.action === "string" ? change.action : "";
  // Records from before board, save and item writes were typed. None says what the run left: a board or item the run
  // made may have been renamed or edited since, a save moved or annotated, and putting removed saves back would give
  // them new ids. So none can be checked, and each is refused rather than deleting or overwriting a later edit.
  if (action === "create_board" || action === "update_board") throw tooOld(action, idOf(change.boardId));
  if (action === "reorder_boards") throw tooOld(action, typeof change.parentId === "string" ? change.parentId : "root");
  if (action === "add_saves" || action === "remove_saves") throw tooOld(action, idOf(change.boardId ?? (Array.isArray(change.saveIds) ? change.saveIds[0] : undefined)));
  if (action === "create_item" || action === "update_item") throw tooOld(action, idOf(change.itemId));
  if (action === "rename_canvas" && typeof change.canvasId === "string" && typeof change.previousTitle === "string") {
    // `title`: the title the rename stored. Without it (an older record) a later rename cannot be told apart.
    if (typeof change.title !== "string") throw tooOld(action, change.canvasId);
    const live = liveCanvas(store, change.canvasId);
    if (!live) throw refuse("change", `canvas:${change.canvasId}`, "missing", `canvas ${change.canvasId} was deleted after the run`);
    if (live.title !== change.title) throw refuse("change", `canvas:${change.canvasId}`, "changed", `canvas ${change.canvasId} was renamed again after the run`);
    return store.renameCanvas(change.canvasId, change.previousTitle) ? { renamedCanvas: change.canvasId } : null;
  }
  if (action === "delete_canvas" && typeof change.canvasId === "string") return restoreCanvasExactly(store, change.canvasId);
  if (action === "create_canvas" && typeof change.canvasId === "string" && typeof change.title === "string") {
    return undoCanvasCreate(store, receipts, change.canvasId, change.title, createdScans?.get(change.canvasId));
  }
  if (action === "update_chrome" && typeof change.scope === "string") {
    const chrome = new ChromeStore(store);
    // Guarded by `after`: a toolbar edited since the run is refused, never overwritten. A record without it cannot
    // tell, so it is refused too.
    if (!("after" in change)) throw tooOld(action, change.scope);
    if (toolbarOf(chrome.get(change.scope)) !== toolbarOf(change.after ?? null)) {
      throw new UndoConflictError([{ entity: "change", id: `chrome:${change.scope}`.slice(0, 400), code: "changed", message: `the toolbar (${change.scope}) was edited after the run`.slice(0, 500) }]);
    }
    if (change.before === null) return { resetChrome: chrome.reset(change.scope) };
    const parsed = CanvasChromeConfigSchema.safeParse(change.before);
    if (parsed.success) return chrome.set(parsed.data, change.scope);
  }
  // Component records undo only against `after`, the component exactly as the run left it. An older record has none,
  // and its version alone cannot tell an untouched component (a trash restore once reset it to 1), so it is refused.
  if (action === "create_component" && typeof change.artifactId === "string") {
    if (!("after" in change)) throw tooOld(action, change.artifactId);
    sameComponent(action, change.artifactId, change.after);
    const components = new ComponentStore(store);
    const cur = guardComponent(components, change.artifactId, change.after);
    if (!cur) return null;
    return components.delete(cur.id) ? { deletedComponent: cur.id } : null;
  }
  if (action === "update_component" && typeof change.artifactId === "string" && change.before && typeof change.before === "object") {
    if (!("after" in change)) throw tooOld(action, change.artifactId);
    const prev = ComponentArtifactSchema.safeParse(change.before);
    if (!prev.success) throw tooOld(action, change.artifactId);
    // Checked before anything is read or written: `before` is what gets written back, under its own id.
    sameComponent(action, change.artifactId, change.after, prev.data);
    const components = new ComponentStore(store);
    const cur = guardComponent(components, change.artifactId, change.after);
    if (!cur) throw refuse("change", `component:${change.artifactId}`, "missing", `component ${change.artifactId} was deleted after the run`);
    // Written back exactly as it was before the edit: every field, version and stamps included, and a props schema
    // or default props the edit added taken away again.
    components.put(prev.data);
    return components.get(cur.id);
  }
  // Pick writes record typed changes now; an older record cleared the canvas's picks and added the old ones back, which
  // would drop any pick added since.
  if (action === "update_picks") throw tooOld(action, typeof change.canvasId === "string" ? change.canvasId : "?");
  return null;
}
