import { appPath, BatchSavesInputSchema, BatchSavesResponseSchema, BoardSchema, BoardsResponseSchema, DeletePreviewResponseSchema, DeleteSavedItemsResponseSchema, ItemResponseSchema, ItemsPageSchema, SavedItemsResponseSchema, SavesResponseSchema, type Board, type ItemKind, type ItemsPage, type ReferenceType, type Save, type SortMethod, type StashItem } from "@stash/schema";
import { z } from "zod";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function call<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const body: unknown = await res.json().catch(() => null);
  if (res.status === 202 && body && typeof body === "object" && "code" in body && body.code === "pending") throw new ApiError(202, "Still looking at this picture");
  if (!res.ok) throw new ApiError(res.status, body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : res.statusText);
  return schema.parse(body);
}

export interface ItemsQuery {
  board?: string; q?: string; kind?: ItemKind; type?: ReferenceType; sort?: SortMethod; limit?: number;
  nearColor?: string; imageQueryId?: string; tab?: string; kinds?: string; sources?: string; colors?: string; favorite?: "1"; similarTo?: string;
}

export function itemsUrl(query: ItemsQuery, cursor?: string | null, related = false): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") p.set(k, String(v));
  if (cursor) p.set("cursor", cursor);
  const s = p.toString();
  const suffix = s ? `?${s}` : "";
  return related ? appPath(`/api/search/semantic${suffix}`) : appPath(`/api/items${suffix}`);
}

type SaveBatch = { boardId: string; saveIds: string[] };
const batch = <T,>(input: SaveBatch & { action: string }, schema: z.ZodType<T>) =>
  call(appPath("/api/saves/batch"), schema, { method: "POST", body: JSON.stringify(BatchSavesInputSchema.parse(input)) });

const saveItems = (boardId: string, itemIds: string[], part: string | null = null) =>
  call(appPath("/api/saves"), SavesResponseSchema.extend({ createdIds: z.array(z.string()).default([]) }), { method: "POST", body: JSON.stringify({ boardId, itemIds, part }) });

export const api = {
  saveItems,
  items: (query: ItemsQuery, cursor?: string | null, signal?: AbortSignal): Promise<ItemsPage> => call(itemsUrl(query, cursor), ItemsPageSchema, { signal }),
  item: (id: string, signal?: AbortSignal): Promise<StashItem> => call(appPath(`/api/items/${encodeURIComponent(id)}`), ItemResponseSchema, { signal }).then((r) => r.item),
  boards: (signal?: AbortSignal): Promise<Board[]> => call(appPath("/api/boards"), BoardsResponseSchema, { signal }).then((r) => r.boards),
  board: (id: string, signal?: AbortSignal) => call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ board: BoardSchema, children: z.array(BoardSchema) }), { signal }),
  createBoard: (input: { title: string; parentId?: string | null; description?: string | null }): Promise<Board> =>
    call(appPath("/api/boards"), z.object({ board: BoardSchema }), { method: "POST", body: JSON.stringify(input) }).then((r) => r.board),
  updateBoard: (id: string, patch: { title?: string; description?: string | null; isPrivate?: boolean; cover?: string | null }) =>
    call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ board: BoardSchema }), { method: "PATCH", body: JSON.stringify(patch) }).then((r) => r.board),
  deleteBoard: (id: string) => call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ deleted: z.string(), undoId: z.string().nullish() }), { method: "DELETE" }),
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
