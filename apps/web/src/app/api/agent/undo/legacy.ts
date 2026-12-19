// Undo for receipt changes that are not typed row changes (untyped `action` rows and trash entries): those recorded
// before typed changes existed, and the component and canvas writes, which have no typed rows. Every inverse here
// either checks that what it undoes is still exactly what the run left (and that nothing was added on top of it)
// or refuses with a typed conflict before writing; a record too old to say what the run left is refused as
// unsupported rather than overwriting whatever is there now. Board and pick writes record typed changes now.
import {
  ChromeStore, ComponentStore, PickStore, UndoConflictError, readBoardRow, readBoardSaveRows, readItemMembershipRows, readItemPickRows,
  readItemRow, readItemSaveRows, type ReceiptStore, type Store, type TrashEntry,
} from "@stash/data";
import { readCanvasPickRows } from "../../_store-change-shim";
import { CanvasChromeConfigSchema, ComponentArtifactSchema, ComponentRuntimeSchema, StashItemSchema, type ComponentArtifact, type UndoConflict } from "@stash/schema";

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
  refuse("change", `${action}:${id}`, "unsupported", `this ${action.replaceAll("_", " ")} was recorded without the state it left, so undoing it could overwrite a later edit; undo it by hand`);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** A live canvas's summary, or null (deleted or never registered). */
const liveCanvas = (store: Store, canvasId: string) => store.listCanvasSummaries().find((c) => c.id === canvasId) ?? null;

/**
 * A component as compared for undo: every field but its version and stamps (as typed row changes ignore stamps), key
 * order aside. A component put back from the trash starts again at version 1, so the version cannot tell an edit.
 */
const componentOf = (a: unknown): string =>
  canonical(isRecord(a) ? { ...a, version: undefined, createdAt: undefined, updatedAt: undefined } : a);
/**
 * Refuses (nothing written) unless the component still holds exactly what the run left (`after`). Returns the
 * current artifact, or null when it is gone.
 */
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

/**
 * Undoing a legacy create_item deletes the item, and deleting an item removes everything that points at it. Refuses
 * the whole undo (nothing written) when anything the change does not name points at it now: a save the change does
 * not list in `saveIds`, a kit membership, a canvas pick or a board cover. Only a change that names its saves proves
 * they are the run's; an older record names none, so any save of the item refuses it (time cannot prove who saved).
 */
function refuseItemDependentsAdded(store: Store, change: Record<string, unknown>, itemId: string): void {
  const named = new Set(Array.isArray(change.saveIds) ? change.saveIds.filter((x): x is string => typeof x === "string") : []);
  const extraSaves = readItemSaveRows(store, itemId).filter((s) => !named.has(s.id)).length;
  const memberships = readItemMembershipRows(store, itemId).length, picks = readItemPickRows(store, itemId).length;
  const covers = store.listBoards().filter((b) => b.cover === itemId).length;
  if (extraSaves + memberships + picks + covers === 0) return;
  const what = [
    extraSaves && `${extraSaves} save${extraSaves === 1 ? "" : "s"}`, memberships && `${memberships} kit membership${memberships === 1 ? "" : "s"}`,
    picks && `${picks} canvas pick${picks === 1 ? "" : "s"}`, covers && `${covers} board cover${covers === 1 ? "" : "s"}`,
  ].filter(Boolean).join(", ");
  const by = named.size ? "that this change did not make" : "this record cannot tell from saves people made";
  throw new UndoConflictError([{ entity: "item", id: itemId.slice(0, 400), code: "dependents_added", message: `item ${itemId} has ${what} ${by}; deleting it would remove them`.slice(0, 500) }]);
}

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
      const existing = boardId ? store.getBoard(boardId) : null;
      const parentId = typeof src.parentId === "string" && store.getBoard(src.parentId) ? src.parentId : null;
      const cover = typeof src.cover === "string" ? src.cover : null;
      const ord = typeof src.ord === "number" && Number.isInteger(src.ord) && src.ord >= 0 ? src.ord : undefined;
      const board = existing ?? store.createBoard({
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
      const existing = components.get(entry.entityId);
      if (existing) return existing;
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
    if (parsed.success) return new ChromeStore(store).set(parsed.data, scopeKey);
  }

  if (entry.entityType === "pick" && payload && typeof payload === "object") {
    if (typeof payload.canvasId === "string" && typeof payload.itemId === "string") {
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
 * id, document and makes stay and it can be put back exactly). Refused, with nothing written, when the canvas was
 * renamed since, or holds makes or picks, which a later person or run added on top of it. The document's content lives
 * on the sync server and cannot be read here; the soft delete keeps it, so nothing on it is lost.
 */
function undoCanvasCreate(store: Store, receipts: ReceiptStore, canvasId: string, title: string): unknown {
  const live = liveCanvas(store, canvasId);
  if (!live) return null;
  if (live.title !== title) throw refuse("change", `canvas:${canvasId}`, "changed", `canvas ${canvasId} was renamed after the run`);
  const picks = readCanvasPickRows(store, canvasId).length;
  if (live.makes + picks > 0) {
    const what = [live.makes && plural(live.makes, "make"), picks && plural(picks, "pick")].filter(Boolean).join(" and ");
    throw refuse("change", `canvas:${canvasId}`, "dependents_added", `canvas ${canvasId} has ${what} added after the run`);
  }
  if (!store.deleteCanvas(canvasId)) return null;
  const trash = receipts.trashEntity("canvas", canvasId, { id: live.id, title: live.title, createdAt: live.createdAt });
  return { deletedCanvas: canvasId, trashId: trash.id };
}

export function undoLegacyChange(store: Store, receipts: ReceiptStore, change: Record<string, unknown>): unknown {
  if (typeof change.trashId === "string") {
    return restoreTrashEntry(store, receipts, change.trashId);
  }
  const action = typeof change.action === "string" ? change.action : "";
  if (action === "create_board" && typeof change.boardId === "string") {
    // A record from before board writes were typed. It cannot say what the run left, so it checks what deleting the
    // board would take with it: a sub-board or save on it now was added after the run (the run's own later saves in the
    // same receipt are undone first, newest first), and deleting the board would remove them.
    const board = readBoardRow(store, change.boardId);
    if (!board) return null;
    const children = store.listBoards().filter((b) => b.parentId === board.id).length, saves = readBoardSaveRows(store, board.id).length;
    if (children + saves > 0) {
      const what = [children && plural(children, "sub-board"), saves && plural(saves, "save")].filter(Boolean).join(" and ");
      throw refuse("board", board.id, "dependents_added", `board ${board.id} has ${what} added after the run; deleting it would remove them`);
    }
    return store.deleteBoard(board.id) ? { deletedBoard: board.id } : null;
  }
  // Records from before board writes were typed hold only the state before: a board edited or moved since would be
  // overwritten, so they are refused. Board writes record typed changes now, whose undo checks the rows they left.
  if (action === "update_board") throw tooOld(action, typeof change.boardId === "string" ? change.boardId : "?");
  if (action === "reorder_boards") throw tooOld(action, typeof change.parentId === "string" ? change.parentId : "root");
  if (action === "add_saves") {
    if (Array.isArray(change.saveIds)) {
      const existingIds = change.saveIds.filter((x): x is string => typeof x === "string" && store.getSave(x) !== null);
      if (existingIds.length === 0) return null;
      const removed = store.removeSaves(existingIds);
      return removed > 0 ? { removedSaves: removed, saveIds: existingIds } : null;
    }
    if (typeof change.boardId === "string" && Array.isArray(change.itemIds) && store.getBoard(change.boardId)) {
      const wanted = new Set(change.itemIds.filter((x): x is string => typeof x === "string"));
      const part = change.part === null || typeof change.part === "string" ? change.part : undefined;
      const matched = store
        .listSaves(change.boardId)
        .filter((s) => wanted.has(s.itemId) && (part === undefined || s.part === part))
        .map((s) => s.id);
      if (matched.length === 0) return null;
      const removed = store.removeSaves(matched);
      return removed > 0 ? { removedSaves: removed, saveIds: matched } : null;
    }
    return null;
  }
  if (action === "remove_saves" && Array.isArray(change.saves)) {
    const restoredSaves: unknown[] = [];
    for (const raw of change.saves) {
      if (!raw || typeof raw !== "object") continue;
      const s = raw as Record<string, unknown>;
      if (typeof s.boardId !== "string" || typeof s.itemId !== "string") continue;
      if (!store.getBoard(s.boardId)) continue;
      const part = typeof s.part === "string" ? s.part : null;
      try {
        const added = store.addSaves(s.boardId, [s.itemId], part);
        restoredSaves.push(...added);
      } catch {}
    }
    return restoredSaves.length > 0 ? { restoredSaves: restoredSaves.length, saves: restoredSaves } : null;
  }
  if (action === "create_item" && typeof change.itemId === "string") {
    if (!readItemRow(store, change.itemId)) return null;
    refuseItemDependentsAdded(store, change, change.itemId);
    return store.deleteItem(change.itemId) !== null ? { deletedItem: change.itemId } : null;
  }
  // Item edits record typed changes now; an older record holds only the item before, so a later edit would be lost.
  if (action === "update_item") throw tooOld(action, typeof change.itemId === "string" ? change.itemId : "?");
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
    return undoCanvasCreate(store, receipts, change.canvasId, change.title);
  }
  if (action === "update_chrome" && typeof change.scope === "string") {
    const chrome = new ChromeStore(store);
    // A change that also recorded `after` is guarded: a toolbar edited since the run is refused, never overwritten.
    // Older receipts without `after` keep the unguarded restore they always had.
    if ("after" in change && toolbarOf(chrome.get(change.scope)) !== toolbarOf(change.after ?? null)) {
      throw new UndoConflictError([{ entity: "change", id: `chrome:${change.scope}`.slice(0, 400), code: "changed", message: `the toolbar (${change.scope}) was edited after the run`.slice(0, 500) }]);
    }
    if (change.before === null) return { resetChrome: chrome.reset(change.scope) };
    const parsed = CanvasChromeConfigSchema.safeParse(change.before);
    if (parsed.success) return chrome.set(parsed.data, change.scope);
  }
  if (action === "create_component" && typeof change.artifactId === "string") {
    const components = new ComponentStore(store);
    // `after`: the component as created. An older record has none, but a created component is at version 1 until
    // its first edit, so that alone tells an untouched one.
    const cur = "after" in change ? guardComponent(components, change.artifactId, change.after) : components.get(change.artifactId);
    if (!cur) return null;
    if (!("after" in change) && cur.version !== 1) throw refuse("change", `component:${cur.id}`, "changed", `component ${cur.id} was edited after the run`);
    return components.delete(cur.id) ? { deletedComponent: cur.id } : null;
  }
  if (action === "update_component" && typeof change.artifactId === "string" && change.before && typeof change.before === "object") {
    const components = new ComponentStore(store);
    const prev = ComponentArtifactSchema.safeParse(change.before);
    if (!prev.success) throw tooOld(action, change.artifactId);
    // `after`: the component as the edit left it. An older record has none, but every edit bumps the version by one,
    // so the run's edit left exactly the version after `before`, and anything else was edited since.
    const cur = "after" in change ? guardComponent(components, change.artifactId, change.after) : components.get(change.artifactId);
    if (!cur) throw refuse("change", `component:${change.artifactId}`, "missing", `component ${change.artifactId} was deleted after the run`);
    if (!("after" in change) && cur.version !== prev.data.version + 1) throw refuse("change", `component:${cur.id}`, "changed", `component ${cur.id} was edited after the run`);
    // The store's update keeps a props schema or default props it is not given, so one the run added (absent before)
    // cannot be taken away yet: refused rather than left in place. (Needs integrator: an exact ComponentStore write.)
    const absent = (["propsSchema", "defaultProps"] as const).filter((k) => prev.data[k] === undefined && cur[k] !== undefined);
    if (absent.length) {
      throw refuse("change", `component:${cur.id}`, "unsupported", `component ${cur.id} had no ${absent.join(" or ")} before the run, and the store cannot remove one yet`);
    }
    const p = prev.data;
    return components.update(cur.id, {
      title: p.title, runtime: p.runtime, code: p.code, css: p.css ?? "",
      ...(p.propsSchema !== undefined ? { propsSchema: p.propsSchema } : {}),
      ...(p.defaultProps !== undefined ? { defaultProps: p.defaultProps } : {}),
      sourceItemId: p.sourceItemId ?? null, interactionModel: p.interactionModel ?? null,
    });
  }
  // Pick writes record typed changes now; an older record cleared the canvas's picks and added the old ones back, which
  // would drop any pick added since.
  if (action === "update_picks") throw tooOld(action, typeof change.canvasId === "string" ? change.canvasId : "?");
  return null;
}
