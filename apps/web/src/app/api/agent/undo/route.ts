import { ChromeStore, ComponentStore, PickStore, ReceiptStore, type Store, type TrashEntry } from "@stash/data";
import { CanvasChromeConfigSchema, ComponentRuntimeSchema, StashItemSchema } from "@stash/schema";
import { z } from "zod";
import { apiRoute, jsonRoute, notFound, parseQuery, scopedOptions, storeOf } from "@/lib/api-kit";

export const dynamic = "force-dynamic";
const path = "/api/agent/undo";

const ListQuerySchema = z.object({
  scope: z.string().trim().min(1).max(120).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const UndoBodySchema = z.strictObject({
  receiptId: z.string().trim().min(1).max(120).optional(),
  trashId: z.string().trim().min(1).max(120).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
}).refine((v) => v.receiptId !== undefined || v.trashId !== undefined || v.runId !== undefined, {
  message: "give receiptId, trashId, or runId",
});

type RestoredResult = {
  trashId: string;
  entityType: string;
  entityId: string;
  restored?: unknown;
  alreadyRestored?: boolean;
};

function restoreTrashEntry(store: Store, receipts: ReceiptStore, trashId: string): RestoredResult | null {
  const entry = receipts.getTrash(trashId);
  if (!entry) return null;
  if (entry.restoredAt !== null) {
    return { trashId: entry.id, entityType: entry.entityType, entityId: entry.entityId, alreadyRestored: true };
  }
  const restored = restorePayload(store, entry);
  receipts.restoreTrash(trashId);
  return { trashId: entry.id, entityType: entry.entityType, entityId: entry.entityId, restored };
}

function restorePayload(store: Store, entry: TrashEntry): unknown {
  const payload = entry.payload as Record<string, unknown> | null;
  if (entry.entityType === "item" || entry.entityType === "stash_item") {
    const direct = StashItemSchema.safeParse(payload);
    const wrapped = !direct.success && payload && typeof payload === "object" && "item" in payload
      ? StashItemSchema.safeParse(payload.item)
      : null;
    const item = direct.success ? direct.data : wrapped?.success ? wrapped.data : null;
    if (!item) return payload;
    const put = store.putItem(item);
    const saves = payload && typeof payload === "object" && Array.isArray(payload.saves) ? payload.saves : [];
    for (const s of saves) {
      if (s && typeof s === "object" && typeof (s as Record<string, unknown>).boardId === "string") {
        const boardId = String((s as Record<string, unknown>).boardId);
        const part = typeof (s as Record<string, unknown>).part === "string" ? String((s as Record<string, unknown>).part) : null;
        if (store.getBoard(boardId)) store.addSaves(boardId, [put.id], part);
      }
    }
    return put;
  }

  if (entry.entityType === "board" && payload && typeof payload === "object") {
    const src = ("board" in payload && payload.board && typeof payload.board === "object" ? payload.board : payload) as Record<string, unknown>;
    const existing = store.getBoard(entry.entityId);
    const parentId = typeof src.parentId === "string" && store.getBoard(src.parentId) ? src.parentId : null;
    const board = existing ?? store.createBoard({
      title: typeof src.title === "string" && src.title.trim() ? src.title.trim() : "Restored board",
      description: typeof src.description === "string" ? src.description : null,
      parentId,
      isPrivate: Boolean(src.isPrivate),
    });
    const saves = Array.isArray(payload.saves) ? payload.saves : [];
    for (const s of saves) {
      if (s && typeof s === "object" && typeof (s as Record<string, unknown>).itemId === "string") {
        const itemId = String((s as Record<string, unknown>).itemId);
        const part = typeof (s as Record<string, unknown>).part === "string" ? String((s as Record<string, unknown>).part) : null;
        try { store.addSaves(board.id, [itemId], part); } catch {}
      }
    }
    return board;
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

  return payload;
}

function undoChange(store: Store, receipts: ReceiptStore, change: Record<string, unknown>): unknown {
  if (typeof change.trashId === "string") {
    return restoreTrashEntry(store, receipts, change.trashId);
  }
  const action = typeof change.action === "string" ? change.action : "";
  if (action === "create_board" && typeof change.boardId === "string") {
    return { deletedBoard: store.deleteBoard(change.boardId) ? change.boardId : null };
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
  if (action === "create_item" && typeof change.itemId === "string") {
    return { deletedItem: store.deleteItem(change.itemId) !== null ? change.itemId : null };
  }
  if (action === "update_item" && change.before) {
    const parsed = StashItemSchema.safeParse(change.before);
    if (parsed.success) return store.putItem(parsed.data);
  }
  if (action === "rename_canvas" && typeof change.canvasId === "string" && typeof change.previousTitle === "string") {
    return { renamedCanvas: store.renameCanvas(change.canvasId, change.previousTitle) ? change.canvasId : null };
  }
  if (action === "update_chrome" && typeof change.scope === "string") {
    const chrome = new ChromeStore(store);
    if (change.before === null) return { resetChrome: chrome.reset(change.scope) };
    const parsed = CanvasChromeConfigSchema.safeParse(change.before);
    if (parsed.success) return chrome.set(parsed.data, change.scope);
  }
  if (action === "create_component" && typeof change.artifactId === "string") {
    return { deletedComponent: new ComponentStore(store).delete(change.artifactId) ? change.artifactId : null };
  }
  return null;
}

export const GET = apiRoute(path, "GET", (req) => {
  const query = parseQuery(req, ListQuerySchema);
  if (!query.ok) return query.res;
  const store = new ReceiptStore(storeOf(req));
  const limit = query.data.limit ?? 50;
  let list = query.data.runId ? store.listByRun(query.data.runId) : store.list(query.data.scope, limit);
  if (query.data.runId) {
    if (query.data.scope !== undefined) list = list.filter((r) => r.scope === query.data.scope);
    list = list.slice(0, limit);
  }
  return Response.json({ receipts: list }, { headers: { "cache-control": "no-store" } });
});

export const POST = jsonRoute(path, "POST", UndoBodySchema, (data, req) => {
  const store = storeOf(req);
  const receipts = new ReceiptStore(store);

  if (data.trashId && !data.receiptId && !data.runId) {
    const result = store.transaction(() => restoreTrashEntry(store, receipts, data.trashId!));
    if (!result) return notFound("unknown trash entry");
    if (result.alreadyRestored) {
      return Response.json({ undone: false, summary: `Trash entry ${result.trashId} was already restored`, restored: result });
    }
    return Response.json({ undone: true, summary: `Restored ${result.entityType} ${result.entityId}`, restored: result.restored ?? result });
  }

  const receipt = data.receiptId
    ? receipts.get(data.receiptId)
    : data.runId
      ? receipts.listByRun(data.runId).find((r) => r.undoneAt === null) ?? null
      : null;
  if (!receipt) return notFound("unknown receipt");
  if (receipt.undoneAt !== null) {
    return Response.json({ undone: false, summary: `Receipt ${receipt.id} was already undone`, restored: [] });
  }

  const restored = store.transaction(() => {
    const out: unknown[] = [];
    if (data.trashId) {
      const r = restoreTrashEntry(store, receipts, data.trashId);
      if (r) out.push(r);
    }
    for (const change of [...receipt.changes].reverse()) {
      const r = undoChange(store, receipts, change);
      if (r !== null && r !== undefined) out.push(r);
    }
    receipts.markUndone(receipt.id);
    return out;
  });

  return Response.json(
    { undone: true, summary: `Undid: ${receipt.summary}`, restored },
    { headers: { "cache-control": "no-store" } },
  );
});

export const OPTIONS = scopedOptions(path);
