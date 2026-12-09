/**
 * Server-only view over library + user store (owner: A). Merges read-only library items with user-store
 * items and resolves user-board saves into summaries. Never writes to the data home.
 */
import { MakeStore, getBoardPrefs, getLibrary, listFavoriteIds, pillBySlug, seededShuffle, type Store } from "@stash/data";
import {
  ITEM_KINDS,
  REFERENCE_TYPES,
  type ReferenceType,
  MADE_BOARD_ID,
  PAGE_SIZE_DEFAULT,
  type FacetsResponse,
  type SavedFilter,
  type Board,
  type ItemSummary,
  type ListItemsQuery,
  type MediaRef,
  type Save,
  type StashItem,
  mediaUrl,
} from "@stash/schema";
import type { BoardCard } from "../types";
import { BUCKET_SWATCH, passes, resolveFilter, usesMakerFilters, type FilterContext, type ItemFilter } from "./filters";
import { bucketOf, type ColorBucket } from "../color-filter";

const PLAYABLE_KINDS = new Set(["video", "gif", "motion"]);

/** ItemSummary for a user-store item (library items already have one from library.json). */
export function summaryFromItem(item: StashItem): ItemSummary {
  const payload = item.payload as Record<string, unknown>;
  const media = payload.media as MediaRef | undefined;
  const typefaces = Array.isArray(payload.typefaces)
    ? (payload.typefaces as { family?: unknown }[]).map((t) => (typeof t?.family === "string" ? t.family : null)).filter((f): f is string => !!f)
    : [];
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    summary: item.summary,
    tags: item.tags,
    referenceType: item.referenceType,
    colors: item.colors,
    boards: item.boards,
    cover: item.cover,
    playable: PLAYABLE_KINDS.has(item.kind) && media && typeof media === "object" && "root" in media ? media : null,
    source: item.provenance.source,
    sourceUrl: item.provenance.sourceUrl,
    packetType: item.provenance.packetType,
    assetCount: item.assets.length,
    typefaces,
    hasPrompt: item.kind === "prompt" || (typeof payload.prompt === "string" && payload.prompt.length > 0),
    commercialUse: item.rights.commercialUse,
    origin: item.provenance.origin,
  };
}

export function findSummary(id: string, store: Store): ItemSummary | null {
  const lib = getLibrary().summary(id);
  if (lib) return lib;
  const own = store.getItem(id);
  return own ? summaryFromItem(own) : null;
}

export function findItem(id: string, store: Store): StashItem | null {
  return getLibrary().item(id) ?? store.getItem(id);
}

export function itemExists(id: string, store: Store): boolean {
  return getLibrary().summary(id) !== null || store.getItem(id) !== null;
}

/** Same matching rule as Library.list (all terms, case-insensitive). */
function matches(s: ItemSummary, q: ListItemsQuery): boolean {
  if (q.kind && s.kind !== q.kind) return false;
  if (!q.q) return true;
  const terms = q.q.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = [s.title, s.summary ?? "", s.source, s.kind, s.packetType ?? "", ...s.tags, ...s.typefaces].join(" ").toLowerCase();
  return terms.every((t) => hay.includes(t));
}

export interface Page {
  items: ItemSummary[];
  nextCursor: string | null;
  total: number;
}

function slicePage(rows: ItemSummary[], query: ListItemsQuery): Page {
  const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
  const limit = query.limit ?? PAGE_SIZE_DEFAULT;
  const items = rows.slice(offset, offset + limit);
  return { items, nextCursor: offset + limit < rows.length ? String(offset + limit) : null, total: rows.length };
}

export function isUserBoardId(id: string, store: Store): boolean {
  return store.getBoard(id) !== null;
}

/**
 * Saves on a user board in board order (custom = fractional order). Without an explicit sort the board's own prefs
 * apply (Maker-B board sort): custom, newest, oldest, or random with the board's seed.
 */
export function boardSaves(boardId: string, sort: ListItemsQuery["sort"] | undefined, store: Store): Save[] {
  const saves = store.listSaves(boardId);
  if (sort === undefined) {
    const prefs = getBoardPrefs(store, boardId);
    if (prefs.sort === "random") return seededShuffle(saves, prefs.seed);
    sort = prefs.sort;
  }
  if (sort === "newest") return [...saves].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  if (sort === "oldest") return [...saves].sort((a, b) => a.savedAt.localeCompare(b.savedAt));
  return saves;
}

/**
 * GET /api/items. Library boards page through the library adapter; user boards resolve their saves.
 * With no board, user-store items come first, then the library (curated order).
 */
export function listItems(query: ListItemsQuery, store: Store): Page {
  if (query.board === MADE_BOARD_ID) return listMade(query, store);
  const pill = pillFilter(query.tab, store);
  if (usesMakerFilters(query, pill)) {
    const f = resolveFilter(query, pill);
    const ctx = filterContext(store);
    return slicePage(baseRows(query, store).filter((s) => passes(s, f, ctx)), query);
  }
  if (query.favorite === "1") return listFavorites(query, store);
  return listAll(query, store);
}

// ---------- Maker-B: pill tabs, multi-filters, the Made board, facets ----------

/** The saved filter a `tab` names; "all", no tab or an unknown slug mean no filter (the row falls back to All). */
export function pillFilter(tab: string | undefined, store: Store): SavedFilter | null {
  if (!tab || tab === "all") return null;
  return pillBySlug(store, tab)?.filter ?? null;
}

function filterContext(store: Store): FilterContext {
  let byItem: Map<string, string[]> | null = null;
  return {
    favorites: new Set(listFavoriteIds(store)),
    userBoardsOf: (itemId) => {
      if (!byItem) {
        byItem = new Map();
        for (const r of store.saveBoardPairs()) {
          const list = byItem.get(r.item_id) ?? [];
          list.push(r.board_id);
          byItem.set(r.item_id, list);
        }
      }
      return byItem.get(itemId) ?? [];
    },
  };
}

/** Rows of the Made board; far above any real count, so totals and paging never silently cut it (audit #102). */
const MADE_ROWS_MAX = 100_000;

/** Saved makes' items, newest first; ids that no longer resolve are skipped. */
function madeRows(sort: ListItemsQuery["sort"], store: Store): ItemSummary[] {
  const rows = new MakeStore(store)
    .madeItemIds(MADE_ROWS_MAX)
    .map((id) => findSummary(id, store))
    .filter((s): s is ItemSummary => s !== null);
  // The board's saved sort applies when the request names none, like every other board (audit 2026-12-09 #103).
  if (sort === undefined) {
    const prefs = getBoardPrefs(store, MADE_BOARD_ID);
    if (prefs.sort === "random") return seededShuffle(rows, prefs.seed);
    sort = prefs.sort;
  }
  return sort === "oldest" ? rows.reverse() : rows;
}

/** board=made: the virtual Made board, with every filter key applied. */
function listMade(query: ListItemsQuery, store: Store): Page {
  const f = resolveFilter(query, pillFilter(query.tab, store));
  const ctx = filterContext(store);
  return slicePage(madeRows(query.sort, store).filter((s) => passes(s, f, ctx)), query);
}

/** Every row of the board (or the whole catalog) in display order, before q/kind/Maker-B filters. */
function baseRows(query: ListItemsQuery, store: Store): ItemSummary[] {
  if (query.board === MADE_BOARD_ID) return madeRows(query.sort, store);
  return listAll({ board: query.board, sort: query.sort, limit: Number.MAX_SAFE_INTEGER }, store).items;
}

const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;

/**
 * GET /api/facets: counts for the pill row, the filters and the tray's Kinds tab. Each dimension is counted with the
 * other dimensions applied and its own left out (so the kind pills show what each kind would add); `total` applies
 * everything and equals the listing's total for the same query.
 */
export function facets(query: ListItemsQuery, store: Store): FacetsResponse {
  const f: ItemFilter = resolveFilter(query, pillFilter(query.tab, store));
  const ctx = filterContext(store);
  const rows = baseRows(query, store);
  const kinds = new Map<string, number>();
  const types = new Map<ReferenceType, number>();
  const sources = new Map<string, number>();
  const colors = new Map<ColorBucket, number>();
  const boards = new Map<string, number>();
  let total = 0;
  let favorites = 0;
  const noFavorite = { ...f, favorite: false };
  for (const s of rows) {
    if (s.referenceType && passes(s, f, ctx, "types")) types.set(s.referenceType, (types.get(s.referenceType) ?? 0) + 1);
    if (passes(s, f, ctx, "kinds")) kinds.set(s.kind, (kinds.get(s.kind) ?? 0) + 1);
    if (passes(s, f, ctx, "sources")) sources.set(s.source, (sources.get(s.source) ?? 0) + 1);
    if (passes(s, f, ctx, "colors")) {
      const seen = new Set<ColorBucket>();
      for (const hex of s.colors) {
        const b = bucketOf(hex.slice(0, 7));
        if (b) seen.add(b);
      }
      for (const b of seen) colors.set(b, (colors.get(b) ?? 0) + 1);
    }
    if (passes(s, f, ctx, "boards")) for (const b of new Set([...s.boards, ...ctx.userBoardsOf(s.id)])) boards.set(b, (boards.get(b) ?? 0) + 1);
    if (passes(s, f, ctx)) total += 1;
    if (ctx.favorites.has(s.id) && passes(s, noFavorite, ctx)) favorites += 1;
  }
  const boardList = [...boards]
    .map(([boardId, count]) => ({ boardId, title: findBoard(boardId, store)?.title ?? null, count }))
    .filter((b): b is { boardId: string; title: string; count: number } => b.title !== null)
    .sort(byCount);
  return {
    total,
    kinds: ITEM_KINDS.filter((k) => kinds.has(k)).map((kind) => ({ kind, count: kinds.get(kind)! })),
    types: REFERENCE_TYPES.filter((type) => types.has(type)).map((type) => ({ type, count: types.get(type)! })),
    sources: [...sources].map(([source, count]) => ({ source, count })).sort(byCount),
    colors: [...colors].map(([b, count]) => ({ hex: BUCKET_SWATCH[b], count })).sort(byCount).slice(0, 24),
    boards: boardList,
    made: madeRows(undefined, store).length,
    favorites,
  };
}

/**
 * favorite=1: the same rows, order and filters (board, q, kind, sort) as without it, kept to the local user's
 * favourites and then paged. Ids that no longer resolve drop out because they are not in the unfiltered rows.
 */
function listFavorites(query: ListItemsQuery, store: Store): Page {
  const favorites = new Set(listFavoriteIds(store));
  if (favorites.size === 0) return { items: [], nextCursor: null, total: 0 };
  const { favorite: _favorite, cursor: _cursor, limit: _limit, ...rest } = query;
  const rows = listAll({ ...rest, limit: Number.MAX_SAFE_INTEGER }, store).items.filter((s) => favorites.has(s.id));
  return slicePage(rows, query);
}

function listAll(query: ListItemsQuery, store: Store): Page {
  if (query.board && store.getBoard(query.board)) {
    const seen = new Set<string>();
    const rows: ItemSummary[] = [];
    for (const s of boardSaves(query.board, query.sort, store)) {
      if (seen.has(s.itemId)) continue; // one tile per item; parts of the same item share the tile
      const summary = findSummary(s.itemId, store);
      if (!summary || !matches(summary, query)) continue;
      seen.add(s.itemId);
      rows.push(summary);
    }
    return slicePage(rows, query);
  }
  const lib = getLibrary();
  if (query.board) {
    // A library board keeps the viewer's sort for it (board_prefs) when the request names none.
    const prefs = query.sort === undefined ? getBoardPrefs(store, query.board) : null;
    if (prefs?.sort === "random") return slicePage(seededShuffle(lib.list({ ...query, cursor: "0", limit: Number.MAX_SAFE_INTEGER }).items, prefs.seed), query);
    if (prefs && prefs.sort !== "custom") return lib.list({ ...query, sort: prefs.sort });
    return lib.list(query);
  }
  // User items are newest-first (created_at DESC). They lead every order except "oldest", where they are the newest
  // things in the catalog and so come last, oldest first.
  const ownNewest = store.listItems().map(summaryFromItem).filter((s) => matches(s, query));
  if (ownNewest.length === 0) return lib.list(query);
  const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
  const limit = query.limit ?? PAGE_SIZE_DEFAULT;
  const own = query.sort === "oldest" ? [...ownNewest].reverse() : ownNewest;
  const ownSlice = (from: number, count: number) => (count > 0 ? own.slice(from, from + count) : []);
  const libSlice = (from: number, count: number) => (count > 0 ? lib.list({ ...query, cursor: String(from), limit: count }).items : []);
  const libTotal = lib.list({ ...query, cursor: "0", limit: 1 }).total;
  let items: ItemSummary[];
  if (query.sort === "oldest") {
    const fromLib = libSlice(offset, Math.min(limit, libTotal - offset));
    items = [...fromLib, ...ownSlice(Math.max(0, offset - libTotal), limit - fromLib.length)];
  } else {
    const fromOwn = ownSlice(offset, limit);
    items = [...fromOwn, ...libSlice(Math.max(0, offset - own.length), limit - fromOwn.length)];
  }
  const total = own.length + libTotal;
  return { items, nextCursor: offset + limit < total ? String(offset + limit) : null, total };
}

/** All boards: the virtual Made board, library (read-only), then user boards (audit 2026-12-09 #101: docs/CONTRACT.md lists Made here). */
export function allBoards(store: Store): Board[] {
  return [madeBoard(store), ...getLibrary().boards(), ...store.listBoards()];
}

/** When library.json was generated: the only time library boards have (their own dates are null). */
export function libraryGenerated(): string | null {
  return getLibrary().generated || null;
}

/** The virtual Made board: every saved make, newest first. Not a stored board; read only. */
export function madeBoard(store: Store): Board {
  const total = listMade({ board: MADE_BOARD_ID, limit: 1 }, store).total;
  return {
    id: MADE_BOARD_ID,
    slug: MADE_BOARD_ID,
    title: "Made",
    description: "Everything you made in Stash House, with its source references.",
    cover: null,
    origin: "library",
    parentId: null,
    isPrivate: true,
    itemCount: total,
    createdAt: null,
    updatedAt: null,
  };
}

export function findBoard(id: string, store: Store): Board | null {
  if (id === MADE_BOARD_ID) return madeBoard(store);
  return getLibrary().board(id) ?? store.getBoard(id);
}

export function childBoards(id: string, store: Store): Board[] {
  return store.listBoards().filter((b) => b.parentId === id);
}

/** Save row by id (Store has no getSave yet; integrator follow-up). */
export function findSave(saveId: string, store: Store): Save | null {
  return store.getSave(saveId);
}

/** Board plus a cover URL: the board's cover item, else its first item. */
export function boardCard(board: Board, store: Store): BoardCard {
  let coverId = board.cover;
  if (!coverId) {
    if (board.origin === "user") coverId = store.listSaves(board.id)[0]?.itemId ?? null;
    else coverId = getLibrary().list({ board: board.id, limit: 1 }).items[0]?.id ?? null;
  }
  const cover = coverId ? findSummary(coverId, store)?.cover : null;
  return { ...board, coverUrl: cover ? mediaUrl(cover.media,store.scope) : null };
}

/** Library boards an item is on, plus user boards that saved it. */
export function boardsForItem(item: StashItem, store: Store): BoardCard[] {
  const lib = getLibrary();
  const libBoards = item.boards.map((id) => lib.board(id)).filter((b): b is Board => b !== null);
  const userBoards = store.boardsOfItem(item.id).map(id => store.getBoard(id)).filter((b): b is Board => b !== null);
  return [...userBoards, ...libBoards].map(b=>boardCard(b,store));
}
