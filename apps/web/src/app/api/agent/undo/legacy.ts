// Undo for receipt changes recorded before typed changes existed (untyped `action` rows and trash entries).
// Moved unchanged from route.ts so stored receipts keep undoing exactly as they did; new change kinds go through
// typed inverses instead.
import {
  ChromeStore, ComponentStore, PickStore, UndoConflictError, readItemMembershipRows, readItemPickRows, readItemRow, readItemSaveRows,
  type ReceiptStore, type Store, type TrashEntry,
} from "@stash/data";
import { CanvasChromeConfigSchema, ComponentArtifactSchema, ComponentRuntimeSchema, StashItemSchema } from "@stash/schema";

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
/** JSON with object keys sorted, so two equal configs compare equal whatever their key order. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (isRecord(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

/** A toolbar config for comparison: every write stamps a new updatedAt, so it is left out. */
const toolbarOf = (config: unknown): string => canonical(isRecord(config) ? { ...config, updatedAt: undefined } : config);

export type RestoredResult = {
  trashId: string;
  entityType: string;
  entityId: string;
  restored?: unknown;
  alreadyRestored?: boolean;
};

/** How long after an item row's creation a save still counts as written with it (one write puts both). */
const SAVED_WITH_ITEM_MS = 5_000;

/**
 * Undoing a legacy create_item deletes the item, and deleting an item removes everything that points at it. Refuses
 * the whole undo (nothing written) when anything but what the run's own write made points at it now: a save the
 * change does not name, a kit membership, a canvas pick or a board cover. A change that names its saves (`saveIds`)
 * is checked exactly. An older one names none: the one write that made the item made at most one save, at the same
 * moment, so only a single save written within a few seconds of the item counts as the run's.
 */
function refuseItemDependentsAdded(store: Store, change: Record<string, unknown>, itemId: string): void {
  const item = readItemRow(store, itemId)!, saves = readItemSaveRows(store, itemId);
  const named = Array.isArray(change.saveIds) ? new Set(change.saveIds.filter((x): x is string => typeof x === "string")) : null;
  const created = Date.parse(item.createdAt);
  const withItem = saves.filter((s) => (named ? named.has(s.id) : Math.abs(Date.parse(s.savedAt) - created) <= SAVED_WITH_ITEM_MS));
  const extraSaves = saves.length - (named || withItem.length <= 1 ? withItem.length : 0);
  const memberships = readItemMembershipRows(store, itemId).length, picks = readItemPickRows(store, itemId).length;
  const covers = store.listBoards().filter((b) => b.cover === itemId).length;
  if (extraSaves + memberships + picks + covers === 0) return;
  const what = [
    extraSaves && `${extraSaves} save${extraSaves === 1 ? "" : "s"}`, memberships && `${memberships} kit membership${memberships === 1 ? "" : "s"}`,
    picks && `${picks} canvas pick${picks === 1 ? "" : "s"}`, covers && `${covers} board cover${covers === 1 ? "" : "s"}`,
  ].filter(Boolean).join(", ");
  throw new UndoConflictError([{ entity: "item", id: itemId.slice(0, 400), code: "dependents_added", message: `item ${itemId} gained ${what} after it was created; deleting it would remove them`.slice(0, 500) }]);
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

function restoreCanvasMetadata(store: Store, canvasId: string, rawTitle: unknown): { id: string; title: string; previousId?: string } {
  const title = typeof rawTitle === "string" && rawTitle.trim() ? rawTitle.trim().slice(0, 200) : "Restored canvas";
  const maybeRestore = (store as { restoreCanvas?: (id: string, title?: string) => boolean }).restoreCanvas;
  if (typeof maybeRestore === "function" && maybeRestore.call(store, canvasId, title)) {
    return { id: canvasId, title };
  }
  try {
    store.registerCanvas(canvasId, title);
    return { id: canvasId, title };
  } catch {
    const id = crypto.randomUUID();
    store.registerCanvas(id, title);
    return { id, previousId: canvasId, title };
  }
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

  if (entry.entityType === "canvas" && payload && typeof payload === "object" && typeof payload.title === "string") {
    return restoreCanvasMetadata(store, entry.entityId, payload.title);
  }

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

export function undoLegacyChange(store: Store, receipts: ReceiptStore, change: Record<string, unknown>): unknown {
  if (typeof change.trashId === "string") {
    return restoreTrashEntry(store, receipts, change.trashId);
  }
  const action = typeof change.action === "string" ? change.action : "";
  if (action === "create_board" && typeof change.boardId === "string") {
    return store.deleteBoard(change.boardId) ? { deletedBoard: change.boardId } : null;
  }
  if (action === "update_board" && typeof change.boardId === "string" && change.before && typeof change.before === "object") {
    const before = change.before as Record<string, unknown>;
    return store.updateBoard(change.boardId, {
      ...(typeof before.title === "string" ? { title: before.title } : {}),
      ...(before.description === null || typeof before.description === "string" ? { description: before.description } : {}),
      ...(typeof before.isPrivate === "boolean" ? { isPrivate: before.isPrivate } : {}),
      ...(before.cover === null || typeof before.cover === "string" ? { cover: before.cover } : {}),
      ...(before.parentId === null || typeof before.parentId === "string" ? { parentId: before.parentId } : {}),
      ...(typeof before.ord === "number" ? { ord: before.ord } : {}),
    });
  }
  if (action === "reorder_boards") {
    if (Array.isArray(change.before)) {
      const entries = change.before.filter(
        (e): e is Record<string, unknown> => e !== null && typeof e === "object" && typeof (e as Record<string, unknown>).id === "string",
      );
      if (entries.length > 0) {
        const existing = entries.filter((e) => store.getBoard(String(e.id)) !== null);
        // Restore root boards (parentId === null) first to avoid transient parent cycles.
        const ordered = [
          ...existing.filter((e) => e.parentId === null || e.parentId === undefined),
          ...existing.filter((e) => typeof e.parentId === "string"),
        ];
        let restoredCount = 0;
        for (const e of ordered) {
          const id = String(e.id);
          const parentId = typeof e.parentId === "string"
            ? (store.getBoard(e.parentId) ? e.parentId : null)
            : e.parentId === null
              ? null
              : undefined;
          const ord = typeof e.ord === "number" && Number.isInteger(e.ord) && e.ord >= 0 ? e.ord : undefined;
          if (parentId === undefined && ord === undefined) continue;
          const updated = store.updateBoard(id, {
            ...(parentId !== undefined ? { parentId } : {}),
            ...(ord !== undefined ? { ord } : {}),
          });
          if (updated) restoredCount += 1;
        }
        return restoredCount > 0 ? { restoredBoards: restoredCount } : null;
      }
      const ids = change.before.filter((x): x is string => typeof x === "string" && store.getBoard(x) !== null);
      if (ids.length > 0) {
        const parentId = change.parentId === null || typeof change.parentId === "string" ? change.parentId : undefined;
        store.reorderBoards(ids, parentId);
        return { restoredBoards: ids.length };
      }
    }
    if (Array.isArray(change.boardIds)) {
      const ids = change.boardIds.filter((x): x is string => typeof x === "string" && store.getBoard(x) !== null);
      if (ids.length > 0) {
        const parentId = change.parentId === null || typeof change.parentId === "string" ? change.parentId : undefined;
        store.reorderBoards(ids, parentId);
        return { restoredBoards: ids.length };
      }
    }
    return null;
  }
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
  if (action === "update_item" && change.before) {
    const parsed = StashItemSchema.safeParse(change.before);
    if (parsed.success) return store.putItem(parsed.data);
  }
  if (action === "rename_canvas" && typeof change.canvasId === "string" && typeof change.previousTitle === "string") {
    return store.renameCanvas(change.canvasId, change.previousTitle) ? { renamedCanvas: change.canvasId } : null;
  }
  if (action === "delete_canvas" && typeof change.canvasId === "string") {
    const beforeTitle =
      typeof change.title === "string"
        ? change.title
        : change.before && typeof change.before === "object"
          ? (change.before as Record<string, unknown>).title
          : undefined;
    return restoreCanvasMetadata(store, change.canvasId, beforeTitle);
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
    return new ComponentStore(store).delete(change.artifactId) ? { deletedComponent: change.artifactId } : null;
  }
  if (action === "update_component" && typeof change.artifactId === "string" && change.before && typeof change.before === "object") {
    const components = new ComponentStore(store);
    const full = ComponentArtifactSchema.safeParse(change.before);
    if (full.success) {
      const prev = full.data;
      return components.update(change.artifactId, {
        title: prev.title,
        runtime: prev.runtime,
        code: prev.code,
        css: prev.css ?? "",
        ...(prev.propsSchema !== undefined ? { propsSchema: prev.propsSchema } : {}),
        ...(prev.defaultProps !== undefined ? { defaultProps: prev.defaultProps } : {}),
        sourceItemId: prev.sourceItemId ?? null,
        interactionModel: prev.interactionModel ?? null,
      });
    }
    const before = change.before as Record<string, unknown>;
    const runtime = before.runtime !== undefined ? ComponentRuntimeSchema.safeParse(before.runtime) : null;
    return components.update(change.artifactId, {
      ...(typeof before.title === "string" ? { title: before.title } : {}),
      ...(runtime?.success ? { runtime: runtime.data } : {}),
      ...(typeof before.code === "string" ? { code: before.code } : {}),
      ...(typeof before.css === "string" ? { css: before.css } : {}),
      ...(before.propsSchema && typeof before.propsSchema === "object" ? { propsSchema: before.propsSchema as Record<string, unknown> } : {}),
      ...(before.defaultProps && typeof before.defaultProps === "object" ? { defaultProps: before.defaultProps as Record<string, unknown> } : {}),
      ...(before.sourceItemId === null || typeof before.sourceItemId === "string" ? { sourceItemId: before.sourceItemId } : {}),
      ...(before.interactionModel === null || (before.interactionModel && typeof before.interactionModel === "object")
        ? { interactionModel: before.interactionModel as Record<string, unknown> | null }
        : {}),
    });
  }
  if (action === "update_picks" && typeof change.canvasId === "string" && Array.isArray(change.before)) {
    const picks = new PickStore(store);
    picks.clear(change.canvasId);
    const restoredPicks: unknown[] = [];
    for (const raw of change.before) {
      if (!raw || typeof raw !== "object") continue;
      const p = raw as Record<string, unknown>;
      if (typeof p.itemId !== "string") continue;
      restoredPicks.push(
        picks.add(change.canvasId, {
          itemId: p.itemId,
          part: typeof p.part === "string" ? p.part : null,
          role: typeof p.role === "string" ? p.role : null,
        }),
      );
    }
    return { canvasId: change.canvasId, picks: restoredPicks };
  }
  return null;
}
