import { appPath } from "@stash/schema";
/**
 * Browser client for the local API (owner: A). Client components use this, never @stash/data (server-only).
 * Every call takes an AbortSignal so React Query can cancel a superseded request (newest request wins).
 */
import {
  BatchSavesInputSchema,
  BatchSavesResponseSchema,
  DeletePreviewResponseSchema,
  DeleteSavedItemsResponseSchema,
  BoardSchema,
  BoardsResponseSchema,
  ItemResponseSchema,
  ItemsPageSchema,
  SavedItemsResponseSchema,
  SavesResponseSchema,
  type Board,
  type ItemKind,
  type ReferenceType,
  type ItemsPage,
  type Save,
  type SortMethod,
  type StashItem,
} from "@stash/schema";
import { z } from "zod";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : res.statusText;
    throw new ApiError(res.status, msg);
  }
  return schema.parse(body);
}

export interface ItemsQuery {
  board?: string;
  q?: string;
  kind?: ItemKind;
  type?: ReferenceType;
  sort?: SortMethod;
  limit?: number;
  /** Maker-B filters: a pill slug, and comma lists of kinds, sources and colours (hex without #). */
  tab?: string;
  kinds?: string;
  sources?: string;
  colors?: string;
  favorite?: "1";
  /** "More like this" for one item id; the server accepts it only with `limit`. */
  similarTo?: string;
}

export function itemsUrl(query: ItemsQuery, cursor?: string | null): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") p.set(k, String(v));
  if (cursor) p.set("cursor", cursor);
  const s = p.toString();
  return appPath(`/api/items${s ? `?${s}` : ""}`);
}

type SaveBatch = { boardId: string; saveIds: string[] };
function batch<T>(input: SaveBatch & { action: string }, schema: z.ZodType<T>) {
  const body = BatchSavesInputSchema.parse(input);
  return call(appPath("/api/saves/batch"), schema, { method: "POST", body: JSON.stringify(body) });
}

export const api = {
  items: (query: ItemsQuery, cursor?: string | null, signal?: AbortSignal): Promise<ItemsPage> =>
    call(itemsUrl(query, cursor), ItemsPageSchema, { signal }),
  item: (id: string, signal?: AbortSignal): Promise<StashItem> =>
    call(appPath(`/api/items/${encodeURIComponent(id)}`), ItemResponseSchema, { signal }).then((r) => r.item),
  boards: (signal?: AbortSignal): Promise<Board[]> => call(appPath("/api/boards"), BoardsResponseSchema, { signal }).then((r) => r.boards),
  board: (id: string, signal?: AbortSignal) =>
    call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ board: BoardSchema, children: z.array(BoardSchema) }), { signal }),
  createBoard: (input: { title: string; parentId?: string | null; description?: string | null }): Promise<Board> =>
    call(appPath("/api/boards"), z.object({ board: BoardSchema }), { method: "POST", body: JSON.stringify(input) }).then((r) => r.board),
  updateBoard: (id: string, patch: { title?: string; description?: string | null; isPrivate?: boolean; cover?: string | null }) =>
    call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ board: BoardSchema }), { method: "PATCH", body: JSON.stringify(patch) }).then((r) => r.board),
  deleteBoard: (id: string) => call(appPath(`/api/boards/${encodeURIComponent(id)}`), z.object({ deleted: z.string() }), { method: "DELETE" }),
  saves: (boardId: string, signal?: AbortSignal): Promise<Save[]> =>
    call(appPath(`/api/saves?boardId=${encodeURIComponent(boardId)}`), SavesResponseSchema, { signal }).then((r) => r.saves),
  /** Which boards hold each of these items (whole-item saves), for the result cards' Saved state. */
  savedBoards: (itemIds: readonly string[]) =>
    call(appPath(`/api/saves?${itemIds.map((id) => `itemIds=${encodeURIComponent(id)}`).join("&")}`), SavedItemsResponseSchema).then((r) => r.saved),
  save: (boardId: string, itemIds: string[], part: string | null = null): Promise<Save[]> =>
    call(appPath("/api/saves"), SavesResponseSchema, { method: "POST", body: JSON.stringify({ boardId, itemIds, part }) }).then((r) => r.saves),
  changeSaves: (input: SaveBatch & ({ action: "move" | "copy"; destinationId: string } | { action: "remove" })) =>
    batch(input, BatchSavesResponseSchema),
  previewDelete: (input: SaveBatch) => batch({ ...input, action: "previewDelete" }, DeletePreviewResponseSchema),
  deleteEverywhere: (input: SaveBatch & { confirmation: string }) =>
    batch({ ...input, action: "delete" }, DeleteSavedItemsResponseSchema),
  removeSaves: (saveIds: string[]) => call(appPath("/api/saves"), z.object({ removed: z.number() }), { method: "DELETE", body: JSON.stringify({ saveIds }) }),
  moveSave: (saveId: string, before: string | null, after: string | null) =>
    call(appPath(`/api/saves/${encodeURIComponent(saveId)}`), z.object({ save: z.unknown() }), { method: "PATCH", body: JSON.stringify({ before, after }) }),
};

export const keys = {
  items: (q: ItemsQuery) => ["items", q] as const,
  item: (id: string) => ["item", id] as const,
  boards: () => ["boards"] as const,
  board: (id: string) => ["board", id] as const,
  saves: (boardId: string) => ["saves", boardId] as const,
};
