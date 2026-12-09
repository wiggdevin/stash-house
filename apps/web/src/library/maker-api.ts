import { appPath } from "@stash/schema";
/**
 * Browser client for the Maker-B library routes: pills, facets, recent searches, board prefs and board tools.
 * Every response is parsed with its @stash/schema contract (zod at the boundary). Owner: Maker-B.
 */
import {
  BoardPrefsSchema,
  BoardSchema,
  DuplicateImpactSchema,
  FacetsResponseSchema,
  MergeImpactSchema,
  PillSchema,
  PillsResponseSchema,
  RecentSearchesResponseSchema,
  type CreatePillInput,
  type FacetsResponse,
  type UpdatePillInput,
} from "@stash/schema";
import { z } from "zod";
import { ApiError, type ItemsQuery } from "./api-client";

async function call<T>(url: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { "content-type": "application/json", ...init?.headers } });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : res.statusText;
    throw new ApiError(res.status, msg);
  }
  return schema.parse(body);
}

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
const enc = encodeURIComponent;

export function queryString(query: ItemsQuery): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "" && k !== "limit" && k !== "cursor") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const makerApi = {
  facets: (query: ItemsQuery, signal?: AbortSignal): Promise<FacetsResponse> => call(appPath(`/api/facets${queryString(query)}`), FacetsResponseSchema, { signal }),
  pills: (signal?: AbortSignal) => call(appPath("/api/pills"), PillsResponseSchema, { signal }).then((r) => r.pills),
  createPill: (input: CreatePillInput) => call(appPath("/api/pills"), z.object({ pill: PillSchema }), json("POST", input)).then((r) => r.pill),
  updatePill: (id: string, patch: UpdatePillInput) => call(appPath(`/api/pills/${enc(id)}`), z.object({ pill: PillSchema }), json("PATCH", patch)).then((r) => r.pill),
  deletePill: (id: string) => call(appPath(`/api/pills/${enc(id)}`), z.object({ deleted: z.string() }), { method: "DELETE" }),
  recentSearches: (signal?: AbortSignal) => call(appPath("/api/searches/recent"), RecentSearchesResponseSchema, { signal }).then((r) => r.searches),
  addRecentSearch: (q: string) => call(appPath("/api/searches/recent"), RecentSearchesResponseSchema, json("POST", { q })).then((r) => r.searches),
  clearRecentSearches: (q?: string) =>
    call(appPath(`/api/searches/recent${q ? `?q=${enc(q)}` : ""}`), RecentSearchesResponseSchema, { method: "DELETE" }).then((r) => r.searches),
  boardPrefs: (boardId: string, signal?: AbortSignal) => call(appPath(`/api/boards/${enc(boardId)}/prefs`), z.object({ prefs: BoardPrefsSchema }), { signal }).then((r) => r.prefs),
  setBoardPrefs: (boardId: string, sort: z.infer<typeof BoardPrefsSchema>["sort"], seed?: number) =>
    call(appPath(`/api/boards/${enc(boardId)}/prefs`), z.object({ prefs: BoardPrefsSchema }), json("PUT", seed === undefined ? { sort } : { sort, seed })).then((r) => r.prefs),
  mergeBoards: (targetId: string, sourceIds: string[], preview: boolean, deleteSources = true) =>
    call(appPath(`/api/boards/${enc(targetId)}/merge${preview ? "?preview=1" : ""}`), z.object({ preview: z.boolean(), impact: MergeImpactSchema }), json("POST", { sourceIds, deleteSources })),
  duplicateBoard: (boardId: string, preview: boolean, title?: string) =>
    call(
      appPath(`/api/boards/${enc(boardId)}/duplicate${preview ? "?preview=1" : ""}`),
      z.object({ preview: z.boolean(), impact: DuplicateImpactSchema, board: BoardSchema.nullable().optional() }),
      json("POST", title ? { title } : {}),
    ),
};

export const makerKeys = {
  facets: (q: ItemsQuery) => ["facets", q] as const,
  pills: () => ["pills"] as const,
  recent: () => ["recent-searches"] as const,
  prefs: (boardId: string) => ["board-prefs", boardId] as const,
};
