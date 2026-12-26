import { appPath, BatchSavesInputSchema, BoardDeletionDigestSchema, BatchSavesResponseSchema, BoardSchema, BoardsResponseSchema, DeletePreviewResponseSchema, DeleteSavedItemsResponseSchema, ItemResponseSchema, ItemsPageSchema, SavedItemsResponseSchema, SavesResponseSchema, type Board, type ItemKind, type ItemsPage, type ReferenceType, type Save, type SortMethod, type StashItem } from "@stash/schema";
import { z } from "zod";
import { markKept } from "@/agent-ui/drafts";

/** A refused request: `code` and the whole `body` (e.g. a board delete's 409 `changed` or 413 `too_large` impact). */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null = null, readonly body: unknown = null) { super(message); }
}
/** 202: the server is still working (an image query being analysed). Ask again after `retryAfterMs`. */
export class ApiPendingError extends ApiError {
  constructor(message: string, readonly retryAfterMs: number, body: unknown) { super(202, message, "pending", body); }
}

export async function call<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const body: unknown = await res.json().catch(() => null);
  const field = (k: string) => (body && typeof body === "object" && k in body ? String((body as Record<string, unknown>)[k]) : null);
  if (res.status === 202 && field("code") === "pending") throw new ApiPendingError(field("error") ?? "still working", Math.max(250, Number(res.headers.get("retry-after") ?? 1) * 1000 || 1000), body);
  if (!res.ok) throw new ApiError(res.status, field("error") ?? res.statusText, field("code"), body);
  return schema.parse(body);
}

export interface ItemsQuery {
  board?: string; q?: string; kind?: ItemKind; type?: ReferenceType; sort?: SortMethod; limit?: number;
  tab?: string; kinds?: string; sources?: string; colors?: string; favorite?: "1"; similarTo?: string;
  /** Rank by closeness to a colour (bare lowercase hex) or to an uploaded image query; later pages take `r1.` cursors. */
  nearColor?: string; imageQueryId?: string;
}

export function itemsUrl(query: ItemsQuery, cursor?: string | null, related = false): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") p.set(k, String(v));
  if (cursor) p.set("cursor", cursor);
  const s = p.toString();
  const suffix = s ? `?${s}` : "";
  return related ? appPath(`/api/search/semantic${suffix}`) : appPath(`/api/items${suffix}`);
}

const BoardListSchema = BoardsResponseSchema.extend({ boards: z.array(BoardSchema.extend({ writable: z.boolean().optional() })) });
const BoardImpactSchema = z.object({ boardIds: z.array(z.string()), removedSaves: z.number(), digest: BoardDeletionDigestSchema.optional() });
/** `undoId` puts the boards and saves back (POST /api/boards/deletions/{undoId}/undo); absent only for an assistant run's delete. */
const BoardDeletedSchema = z.object({ deleted: z.string(), boardIds: z.array(z.string()), removedSaves: z.number(), undoId: z.string().optional() });

type SaveBatch = { boardId: string; saveIds: string[] };
const batch = <T,>(input: SaveBatch & { action: string }, schema: z.ZodType<T>) =>
  call(appPath("/api/saves/batch"), schema, { method: "POST", body: JSON.stringify(BatchSavesInputSchema.parse(input)) });

const saveItems = (boardId: string, itemIds: string[], part: string | null = null) =>
  call(appPath("/api/saves"), SavesResponseSchema.extend({ createdIds: z.array(z.string()).default([]) }), { method: "POST", body: JSON.stringify({ boardId, itemIds, part }) }).then((r) => { markKept(itemIds); return r; });

export const api = {
  saveItems,
  items: (query: ItemsQuery, cursor?: string | null, signal?: AbortSignal): Promise<ItemsPage> => call(itemsUrl(query, cursor), ItemsPageSchema, { signal }),
  item: (id: string, signal?: AbortSignal): Promise<StashItem> => call(appPath(`/api/items/${encodeURIComponent(id)}`), ItemResponseSchema, { signal }).then((r) => r.item),
  /** Saves a picture that was made but not saved yet. */
  keepItem: (id: string): Promise<StashItem> => call(appPath(`/api/items/${encodeURIComponent(id)}/keep`), ItemResponseSchema, { method: "POST" }).then((r) => r.item),
  /** Deletes one of the workspace's own items and its file, for good. */
  deleteItem: (id: string) => call(appPath(`/api/items/${encodeURIComponent(id)}`), z.object({ deleted: z.string() }), { method: "DELETE" }),
  boards: (signal?: AbortSignal) => call(appPath("/api/boards"), BoardListSchema, { signal }).then((r) => r.boards),
  board: (id: string, signal?: AbortSignal) => call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ board: BoardSchema, children: z.array(BoardSchema) }), { signal }),
  createBoard: (input: { title: string; parentId?: string | null; description?: string | null }): Promise<Board> =>
    call(appPath("/api/boards"), z.object({ board: BoardSchema }), { method: "POST", body: JSON.stringify(input) }).then((r) => r.board),
  updateBoard: (id: string, patch: { title?: string; description?: string | null; isPrivate?: boolean; cover?: string | null }) =>
    call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ board: BoardSchema }), { method: "PATCH", body: JSON.stringify(patch) }).then((r) => r.board),
  /** What deleting a board (and its sub-boards) removes, and the `digest` to confirm that delete with. */
  previewDeleteBoard: (id: string) => call(appPath(`/api/boards/${encodeURIComponent(id)}?preview=1`), z.object({ impact: BoardImpactSchema }), { method: "DELETE" }).then((r) => r.impact),
  /** With the preview's `digest`, a 409 `changed` (body.impact: the new impact) means confirm again; 413 `too_large` cannot be undone. */
  deleteBoard: (id: string, digest?: string) =>
    call(appPath(`/api/boards/${encodeURIComponent(id)}${digest ? `?digest=${encodeURIComponent(digest)}` : ""}`), BoardDeletedSchema, { method: "DELETE" }),
  /** Puts back what a delete removed; 409 `conflict` (body.conflicts) when anything changed since. */
  undoBoardDeletion: (undoId: string) => call(appPath(`/api/boards/deletions/${encodeURIComponent(undoId)}/undo`), z.object({ restored: z.unknown() }), { method: "POST" }),
  saves: (boardId: string, signal?: AbortSignal): Promise<Save[]> => call(appPath(`/api/saves?boardId=${encodeURIComponent(boardId)}`), SavesResponseSchema, { signal }).then((r) => r.saves),
  savedBoards: (itemIds: readonly string[]) => call(appPath(`/api/saves?${itemIds.map((id) => `itemIds=${encodeURIComponent(id)}`).join("&")}`), SavedItemsResponseSchema).then((r) => r.saved),
  save: (boardId: string, itemIds: string[], part: string | null = null): Promise<Save[]> =>
    saveItems(boardId, itemIds, part).then((r) => r.saves),
  changeSaves: (input: SaveBatch & ({ action: "move" | "copy"; destinationId: string } | { action: "remove" })) => batch(input, BatchSavesResponseSchema),
  previewDelete: (input: SaveBatch) => batch({ ...input, action: "previewDelete" }, DeletePreviewResponseSchema),
  deleteEverywhere: (input: SaveBatch & { confirmation: string }) => batch({ ...input, action: "delete" }, DeleteSavedItemsResponseSchema),
  removeSaves: (saveIds: string[]) => call(appPath("/api/saves"), z.object({ removed: z.number() }), { method: "DELETE", body: JSON.stringify({ saveIds }) }),
  moveSave: (saveId: string, before: string | null, after: string | null) => call(appPath(`/api/saves/${encodeURIComponent(saveId)}`), z.object({ save: z.unknown() }), { method: "PATCH", body: JSON.stringify({ before, after }) }),
};

export const keys = {
  items: (q: ItemsQuery) => ["items", q] as const,
  item: (id: string) => ["item", id] as const,
  boards: () => ["boards"] as const,
  board: (id: string) => ["board", id] as const,
  saves: (boardId: string) => ["saves", boardId] as const,
};
