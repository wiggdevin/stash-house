import { randomBytes } from "node:crypto";
import { MakeStore, getBoardPrefs, getLibrary, type Library, listFavoriteIds, USER_SOURCE, pillBySlug, readSmartBoards, seededShuffle, type Store } from "@stash/data";
import { ITEM_KINDS, MADE_BOARD_ID, PAGE_SIZE_DEFAULT, REFERENCE_TYPES, mediaUrl, type Board, type FacetsResponse, type ItemSummary, type ListItemsQuery, type MediaRef, type ReferenceType, type Save, type SavedFilter, type StashItem } from "@stash/schema";
import { bucketOf, type ColorBucket } from "../color-filter";
import type { BoardCard } from "../types";
import type { ImageFeatures } from "@/insights-server/query";
import { BUCKET_SWATCH, canonical, fold, haystack, passes, resolveFilter, usesMakerFilters, type FilterContext } from "./filters";
import { asksForSomething, FONT_SHORTLIST, matchFont } from "./font-search";
import { likeness, LOOK_MIN, queryVector, rankByImage, rankNearColor, semanticMatches, SUBJECT_MIN } from "./insight-search";
import { insightRows, insightView, type InsightView } from "./insights";
import { countTags, features, rankSimilar, type ExtraSignal, type Features } from "./similar";
import { allSmartContents, smartContents, type SmartDeps } from "./smart-boards";

const PLAYABLE_KINDS = new Set(["video", "gif", "motion"]);
const MADE_ROWS_MAX = 100_000;
const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;
const inc = <K>(m: Map<K, number>, k: K) => m.set(k, (m.get(k) ?? 0) + 1);
const parseOffset = (cursor?: string) => (cursor ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0);

export interface Page { items: ItemSummary[]; nextCursor: string | null; total: number; }
export type SearchMatch = "all" | "any";
export interface AgentPage extends Page { match: SearchMatch; terms: { term: string; count: number }[]; boardTitles: Record<string, string[]>; }
export interface SimilarPage extends Page { reasons: Record<string, string[]>; }
export const SIMILAR_LIMIT_DEFAULT = 30;

export function summaryFromItem(item: StashItem): ItemSummary {
  const payload = item.payload as Record<string, unknown>, media = payload.media as MediaRef | undefined;
  const typefaces = Array.isArray(payload.typefaces) ? (payload.typefaces as { name?: unknown }[]).flatMap((t) => (typeof t?.name === "string" ? [t.name] : [])) : [];
  return {
    id: item.id, kind: item.kind, title: item.title, summary: item.summary, tags: item.tags, referenceType: item.referenceType,
    colors: item.colors, boards: item.boards, cover: item.cover,
    playable: PLAYABLE_KINDS.has(item.kind) && media && typeof media === "object" && "root" in media ? media : null,
    source: item.provenance.source, sourceUrl: item.provenance.sourceUrl, packetType: item.provenance.packetType, assetCount: item.assets.length,
    typefaces, hasPrompt: item.kind === "prompt" || (typeof payload.prompt === "string" && payload.prompt.length > 0),
    commercialUse: item.rights.commercialUse, origin: item.provenance.origin,
  };
}

export function findSummary(id: string, store: Store): ItemSummary | null {
  const own = getLibrary().summary(id);
  if (own) return own;
  const item = store.getItem(id);
  return item ? summaryFromItem(item) : null;
}
export const findItem = (id: string, store: Store): StashItem | null => getLibrary().item(id) ?? store.getItem(id);
export const itemExists = (id: string, store: Store): boolean => getLibrary().summary(id) !== null || store.getItem(id) !== null;
export const pillFilter = (tab: string | undefined, store: Store): SavedFilter | null => (!tab || tab === "all" ? null : (pillBySlug(store, tab)?.filter ?? null));
export const libraryGenerated = (): string | null => getLibrary().generated || null;
export const childBoards = (id: string, store: Store): Board[] => userBoards(store).filter((b) => b.parentId === id);
export const findSave = (saveId: string, store: Store): Save | null => store.getSave(saveId);
export const allBoards = (store: Store): Board[] => [madeBoard(store), ...getLibrary().boards(), ...userBoards(store)];
export const findBoard = (id: string, store: Store): Board | null => {
  if (id === MADE_BOARD_ID) return madeBoard(store);
  const b = getLibrary().board(id) ?? store.getBoard(id);
  return b && b.origin === "user" ? asSmart(b, store) : b;
};
/** The workspace's boards with smart boards marked (`kind: "smart"`) and counted by their contents. */
export function userBoards(store: Store): Board[] {
  const smart = readSmartBoards(store), boards = store.listBoards();
  if (smart.size === 0) return boards;
  const deps = smartDeps(store);
  return boards.map((b) => (smart.has(b.id) ? { ...b, kind: "smart" as const, itemCount: smartContents(store, b.id, deps)?.length ?? 0 } : b));
}
function asSmart(b: Board, store: Store): Board {
  const rows = smartContents(store, b.id, smartDeps(store));
  return rows ? { ...b, kind: "smart", itemCount: rows.length } : b;
}
/** What smart-board evaluation reads from the catalogue (smart-boards.ts). */
export function smartDeps(store: Store, view = insightView(store)): SmartDeps {
  let ctx: FilterContext | null = null;
  return {
    view, allRows: () => listAll({ limit: Number.MAX_SAFE_INTEGER }, store, view).items,
    find: (id) => { const s = findSummary(id, store); return s ? view.enrich(s) : null; },
    ctx: () => (ctx ??= filterContext(store, false)),
  };
}

function matches(s: ItemSummary, q: ListItemsQuery): boolean {
  if (q.kind && s.kind !== q.kind) return false;
  if (!q.q) return true;
  const hay = [s.title, s.summary ?? "", s.source, s.kind, s.packetType ?? "", ...s.tags, ...s.typefaces].join(" ").toLowerCase();
  return q.q.toLowerCase().split(/\s+/).filter(Boolean).every((t) => hay.includes(t));
}

/**
 * Ranked results (nearColor, an image query, meaning search) page over the order their first page ranked, not over
 * a fresh ranking: insights published in between would otherwise move items across page edges, repeating or skipping
 * them. The first page keeps that order in memory under a token; `nextCursor` is `r1.<token>.<offset>` and the next
 * pages read it (items deleted since drop out). A cursor whose snapshot is gone (expired, the server restarted, or
 * another query or user) throws RankedCursorExpiredError: the client starts again from the first page.
 */
export const RANKED_TTL_MS = 15 * 60_000, RANKED_MAX = 64;
const RANKED_CURSOR = /^r1\.([0-9a-f]{16})\.(\d{1,9})$/;
export const isRankedCursor = (cursor: string | undefined): boolean => cursor !== undefined && RANKED_CURSOR.test(cursor);
export class RankedCursorExpiredError extends Error {
  readonly code = "cursor_expired";
  readonly status = 410;
  constructor() { super("These results have changed or expired; load them again from the first page."); }
}
interface RankedSnapshot { owner: string; query: string; ids: string[]; at: number; meta: unknown }
// On globalThis, like the worker and model holders: route modules may be instantiated more than once per process.
const rankedSnapshots: Map<string, RankedSnapshot> = ((globalThis as { [k: symbol]: unknown })[Symbol.for("stash.catalog.ranked")] ??= new Map()) as Map<string, RankedSnapshot>;
const rankedOwner = (store: Store) => `${store.scope.workspaceId}\n${store.scope.userId}`;
const rankedQuery = (q: ListItemsQuery, kind: string) => { const { cursor: _c, limit: _l, ...rest } = q; return `${kind}\n${JSON.stringify(Object.entries(rest).filter(([, v]) => v !== undefined).sort())}`; };
/** A later page of ranked results, or null when `query.cursor` is no ranked cursor (a first page). */
function rankedSnapshotPage(query: ListItemsQuery, store: Store, kind: string, view: InsightView): (Page & { meta: unknown }) | null {
  const m = query.cursor ? RANKED_CURSOR.exec(query.cursor) : null;
  if (!m) return null;
  const snap = rankedSnapshots.get(m[1]!);
  if (!snap || snap.owner !== rankedOwner(store) || snap.query !== rankedQuery(query, kind) || Date.now() - snap.at > RANKED_TTL_MS) throw new RankedCursorExpiredError();
  const offset = Number(m[2]), limit = query.limit ?? PAGE_SIZE_DEFAULT;
  const items = snap.ids.slice(offset, offset + limit).flatMap((id) => { const s = findSummary(id, store); return s ? [view.enrich(canonical(s))] : []; });
  return { items, nextCursor: offset + limit < snap.ids.length ? `r1.${m[1]}.${offset + limit}` : null, total: snap.ids.length, meta: snap.meta };
}
/** The first page of ranked `rows`; keeps their order for the pages after it. */
function rankedFirstPage(rows: ItemSummary[], query: ListItemsQuery, store: Store, kind: string, meta: unknown = null): Page {
  const offset = parseOffset(query.cursor), limit = query.limit ?? PAGE_SIZE_DEFAULT, items = rows.slice(offset, offset + limit);
  if (offset + limit >= rows.length) return { items, nextCursor: null, total: rows.length };
  const now = Date.now(), token = randomBytes(8).toString("hex");
  for (const [k, v] of rankedSnapshots) if (now - v.at > RANKED_TTL_MS) rankedSnapshots.delete(k);
  while (rankedSnapshots.size >= RANKED_MAX) rankedSnapshots.delete(rankedSnapshots.keys().next().value!);
  rankedSnapshots.set(token, { owner: rankedOwner(store), query: rankedQuery(query, kind), ids: rows.map((s) => s.id), at: now, meta });
  return { items, nextCursor: `r1.${token}.${offset + limit}`, total: rows.length };
}

function slicePage(rows: ItemSummary[], query: ListItemsQuery): Page {
  const offset = parseOffset(query.cursor), limit = query.limit ?? PAGE_SIZE_DEFAULT;
  return { items: rows.slice(offset, offset + limit), nextCursor: offset + limit < rows.length ? String(offset + limit) : null, total: rows.length };
}

export function boardSaves(boardId: string, sort: ListItemsQuery["sort"] | undefined, store: Store): Save[] {
  const saves = store.listSaves(boardId);
  if (sort === undefined) {
    const prefs = getBoardPrefs(store, boardId);
    if (prefs.sort === "random") return seededShuffle(saves, prefs.seed);
    sort = prefs.sort;
  }
  return sort === "newest" ? [...saves].sort((a, b) => b.savedAt.localeCompare(a.savedAt))
    : sort === "oldest" ? [...saves].sort((a, b) => a.savedAt.localeCompare(b.savedAt)) : saves;
}

/** Options a route resolves before listing: the analysed features of an image query (`imageQueryId`). */
export interface ListOptions { image?: ImageFeatures }

/**
 * Listings are read projections: summaries come back with blank fields filled from insights and an `insight` marker
 * (./insights.ts). `nearColor` and an image query rank instead of keeping the usual order; both still honour every
 * other filter, and they exclude each other (the route refuses both at once).
 */
export function listItems(query: ListItemsQuery, store: Store, opts: ListOptions = {}): Page {
  if (query.nearColor || opts.image) {
    const view = insightView(store), later = rankedSnapshotPage(query, store, "list", view);
    if (later) return { items: later.items, nextCursor: later.nextCursor, total: later.total };
    const f = resolveFilter(query, pillFilter(query.tab, store)), ctx = filterContext(store);
    return rankedFirstPage(ranked(baseRows(query, store, view).filter((s) => passes(s, f, ctx)), query, opts, view), query, store, "list");
  }
  if (query.board === MADE_BOARD_ID) return listMade(query, store);
  const pill = pillFilter(query.tab, store);
  if (usesMakerFilters(query, pill)) {
    const f = resolveFilter(query, pill), ctx = filterContext(store);
    return slicePage(baseRows(query, store).filter((s) => passes(s, f, ctx)), query);
  }
  return query.favorite === "1" ? listFavorites(query, store) : listAll(query, store);
}

/** The rows `nearColor` or an image query keep, in their order (items with no palette or no likeness drop out). */
function ranked(rows: ItemSummary[], query: ListItemsQuery, opts: ListOptions, view: InsightView): ItemSummary[] {
  return opts.image ? rankByImage(rows, opts.image, view).items : query.nearColor ? rankNearColor(rows, query.nearColor, view) : rows;
}

function filterContext(store: Store, withSmart = true): FilterContext {
  let byItem: Map<string, string[]> | null = null;
  const lib = getLibrary();
  // A smart board holds what its rule finds (not the saves that may sit on it); its rule never reads board filters.
  const smart = withSmart ? readSmartBoards(store) : new Map();
  return {
    typesOf: (s) => (lib.summary(s.id) ? lib.referenceTypes(s.id) : s.referenceType ? [s.referenceType] : []),
    favorites: new Set(listFavoriteIds(store)),
    userBoardsOf: (itemId) => {
      if (!byItem) {
        byItem = new Map();
        for (const r of store.saveBoardPairs()) if (!smart.has(r.board_id)) (byItem.get(r.item_id) ?? (byItem.set(r.item_id, []), byItem.get(r.item_id)!)).push(r.board_id);
        if (smart.size) for (const [boardId, rows] of allSmartContents(store, smartDeps(store))) for (const s of rows) (byItem.get(s.id) ?? (byItem.set(s.id, []), byItem.get(s.id)!)).push(boardId);
      }
      return byItem.get(itemId) ?? [];
    },
  };
}

function madeRows(sort: ListItemsQuery["sort"], store: Store, view = insightView(store)): ItemSummary[] {
  const rows = new MakeStore(store).madeItemIds(MADE_ROWS_MAX).flatMap((id) => { const s = findSummary(id, store); return s ? [view.enrich(s)] : []; });
  if (sort === undefined) {
    const prefs = getBoardPrefs(store, MADE_BOARD_ID);
    if (prefs.sort === "random") return seededShuffle(rows, prefs.seed);
    sort = prefs.sort;
  }
  return sort === "oldest" ? rows.reverse() : rows;
}

function listMade(query: ListItemsQuery, store: Store): Page {
  const f = resolveFilter(query, pillFilter(query.tab, store)), ctx = filterContext(store);
  return slicePage(madeRows(query.sort, store).filter((s) => passes(s, f, ctx)), query);
}

const baseRows = (query: ListItemsQuery, store: Store, view = insightView(store)): ItemSummary[] =>
  query.board === MADE_BOARD_ID ? madeRows(query.sort, store, view) : listAll({ board: query.board, sort: query.sort, work: query.work, limit: Number.MAX_SAFE_INTEGER }, store, view).items;

function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = row[0]!, best = (row[0] = i);
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      row[j] = Math.min(above + 1, row[j - 1]! + 1, diag + Number(a[i - 1] !== b[j - 1]));
      diag = above; best = Math.min(best, row[j]!);
    }
    if (best > max) return max + 1;
  }
  return row[b.length]!;
}

export function suggestions(query: ListItemsQuery, store: Store): string[] {
  const term = fold(query.q?.trim() ?? "");
  if (!term || term.length > 80) return [];
  const max = term.length < 6 ? 1 : 2, candidates = new Map<string, string>();
  // Lexical words only: a suggestion must be something `q` can find, so generated titles and tags are not offered.
  for (const row of baseRows(query, store)) { const item = canonical(row); for (const value of [item.title, ...item.tags]) candidates.set(fold(value), value); }
  return [...candidates].map(([k, value]) => ({ value, score: distance(term, k, max) })).filter((e) => e.score > 0 && e.score <= max).sort((a, b) => a.score - b.score).slice(0, 3).map((e) => e.value);
}

/** Counts over the listing's candidates: with `nearColor` or an image query, only the rows that listing would keep. */
export function facets(query: ListItemsQuery, store: Store, opts: ListOptions = {}): FacetsResponse {
  const f = resolveFilter(query, pillFilter(query.tab, store)), ctx = filterContext(store), noFav = { ...f, favorite: false };
  const kinds = new Map<string, number>(), types = new Map<ReferenceType, number>(), sources = new Map<string, number>(), colors = new Map<ColorBucket, number>(), boards = new Map<string, number>();
  let total = 0, favorites = 0;
  const view = insightView(store), base = baseRows(query, store, view);
  for (const s of query.nearColor || opts.image ? ranked(base, query, opts, view) : base) {
    const own = ctx.typesOf(s);
    if (own.length > 0 && passes(s, f, ctx, "types")) for (const t of own) inc(types, t);
    if (passes(s, f, ctx, "kinds")) inc(kinds, s.kind);
    if (passes(s, f, ctx, "sources")) inc(sources, s.source);
    if (passes(s, f, ctx, "colors")) for (const b of new Set(s.colors.flatMap((h) => { const x = bucketOf(h.slice(0, 7)); return x ? [x] : []; }))) inc(colors, b);
    if (passes(s, f, ctx, "boards")) for (const b of new Set([...s.boards, ...ctx.userBoardsOf(s.id)])) inc(boards, b);
    if (passes(s, f, ctx)) total += 1;
    if (ctx.favorites.has(s.id) && passes(s, noFav, ctx)) favorites += 1;
  }
  return {
    total,
    kinds: ITEM_KINDS.filter((k) => kinds.has(k)).map((kind) => ({ kind, count: kinds.get(kind)! })),
    types: REFERENCE_TYPES.filter((type) => types.has(type)).map((type) => ({ type, count: types.get(type)! })),
    sources: [...sources].map(([source, count]) => ({ source, count })).sort(byCount),
    colors: [...colors].map(([b, count]) => ({ hex: BUCKET_SWATCH[b], count })).sort(byCount).slice(0, 24),
    boards: [...boards].flatMap(([boardId, count]) => { const title = findBoard(boardId, store)?.title; return title ? [{ boardId, title, count }] : []; }).sort(byCount),
    made: madeRows(undefined, store).length, favorites,
  };
}

function listFavorites(query: ListItemsQuery, store: Store): Page {
  const favs = new Set(listFavoriteIds(store));
  if (favs.size === 0) return { items: [], nextCursor: null, total: 0 };
  const { favorite: _f, cursor: _c, limit: _l, ...rest } = query;
  return slicePage(listAll({ ...rest, limit: Number.MAX_SAFE_INTEGER }, store).items.filter((s) => favs.has(s.id)), query);
}

function listAll(query: ListItemsQuery, store: Store, view = insightView(store)): Page {
  const smart = query.board ? smartContents(store, query.board, smartDeps(store, view)) : null;
  if (smart) return slicePage(smart.filter((s) => matches(canonical(s), query)), query);
  const page = listCanonical(query, store);
  return { ...page, items: view.enrichAll(page.items) };
}

function listCanonical(query: ListItemsQuery, store: Store): Page {
  if (query.board && store.getBoard(query.board)) {
    const seen = new Set<string>(), rows: ItemSummary[] = [];
    for (const s of boardSaves(query.board, query.sort, store)) {
      if (seen.has(s.itemId)) continue;
      const summary = findSummary(s.itemId, store);
      if (!summary || !matches(summary, query)) continue;
      seen.add(s.itemId); rows.push(summary);
    }
    return slicePage(rows, query);
  }
  const lib = getLibrary();
  if (query.board) {
    const prefs = query.sort === undefined ? getBoardPrefs(store, query.board) : null;
    if (prefs?.sort === "random") return slicePage(seededShuffle(lib.list({ ...query, cursor: "0", limit: Number.MAX_SAFE_INTEGER }).items, prefs.seed), query);
    return prefs && prefs.sort !== "custom" ? lib.list({ ...query, sort: prefs.sort }) : lib.list(query);
  }
  const ownNewest = store.listItems().map(summaryFromItem).filter((s) => matches(s, query) && !(query.work === "hide" && s.source === USER_SOURCE));
  if (ownNewest.length === 0) return lib.list(query);
  // The reference library holds none of our own work, so only the stored items are filtered.
  const offset = parseOffset(query.cursor), limit = query.limit ?? PAGE_SIZE_DEFAULT;
  const own = query.sort === "oldest" ? [...ownNewest].reverse() : ownNewest;
  const ownSlice = (from: number, n: number) => (n > 0 ? own.slice(from, from + n) : []);
  const libSlice = (from: number, n: number) => (n > 0 ? lib.list({ ...query, cursor: String(from), limit: n }).items : []);
  const libTotal = lib.list({ ...query, cursor: "0", limit: 1 }).total;
  const first = query.sort === "oldest" ? libSlice(offset, Math.min(limit, libTotal - offset)) : ownSlice(offset, limit);
  const rest = query.sort === "oldest" ? ownSlice(Math.max(0, offset - libTotal), limit - first.length) : libSlice(Math.max(0, offset - own.length), limit - first.length);
  const total = own.length + libTotal;
  return { items: [...first, ...rest], nextCursor: offset + limit < total ? String(offset + limit) : null, total };
}

export interface SemanticPage extends Page { coverage: { analysed: number; total: number } }

/**
 * The semantic group for a text query: items whose meaning matches `q` that the word search did not find. Every other
 * filter applies. Lexical results, counts and paging are untouched (this runs only on its own endpoint). Asks the
 * local embedding model once per query text (cached); throws ModelUnavailableError when it is down. With nothing
 * analysed in scope it answers empty without asking the model.
 */
export async function semanticSearch(query: ListItemsQuery & { q: string }, store: Store, signal?: AbortSignal): Promise<SemanticPage> {
  const view = insightView(store), later = rankedSnapshotPage(query, store, "semantic", view);
  if (later) return { items: later.items, nextCursor: later.nextCursor, total: later.total, coverage: later.meta as SemanticPage["coverage"] };
  const pill = pillFilter(query.tab, store), ctx = filterContext(store);
  const f = resolveFilter({ ...query, q: undefined }, pill), words = resolveFilter(query, pill).q;
  const rows = baseRows(query, store, view).filter((s) => passes(s, f, ctx));
  const pool: { id: string; embedding: Float32Array }[] = [], byId = new Map<string, ItemSummary>(), lexical = new Set<string>();
  let total = 0;
  for (const s of rows) {
    const p = view.of(s), status = p?.row.status;
    if (status !== "unsupported" && status !== "failed") total++;
    if (words.length > 0) { const hay = haystack(s); if (words.every((w) => hay.includes(w))) lexical.add(s.id); }
    if (p?.row.embedding) { pool.push({ id: s.id, embedding: p.row.embedding }); byId.set(s.id, s); }
  }
  const coverage = { analysed: pool.length, total };
  if (pool.length === 0) return { items: [], nextCursor: null, total: 0, coverage };
  const vector = await queryVector(query.q, signal), all = insightRows(store), baseline: { id: string; embedding: Float32Array }[] = [];
  for (const rows of [all.own, all.library]) for (const [id, r] of rows) if (r.embedding) baseline.push({ id, embedding: r.embedding });
  const found = semanticMatches(vector, pool, baseline).filter((m) => !lexical.has(m.id)).map((m) => byId.get(m.id)!);
  return { ...rankedFirstPage(found, query, store, "semantic", coverage), coverage };
}

export function agentSearch(query: ListItemsQuery, store: Store, match?: SearchMatch): AgentPage {
  const ctx = filterContext(store), f = resolveFilter({ ...query, q: undefined }, pillFilter(query.tab, store)), lib = getLibrary();
  const rows = baseRows(query, store).filter((s) => passes(s, f, ctx));
  // Fonts are chosen for a job, so a search for only fonts puts the best suited first instead of in library order.
  const fontsOnly = !f.impossible && f.kinds.size === 1 && f.kinds.has("font-family");
  // A font is described in a list of words as often as in a phrase ("warm, handmade"), so its commas are no part of them.
  const words = [...new Set(fold(query.q ?? "").split(fontsOnly ? /[^\p{L}\p{N}-]+/u : /\s+/).filter(Boolean))];
  const titlesOf = (s: ItemSummary) => [...new Set([...s.boards, ...ctx.userBoardsOf(s.id)])].flatMap((id) => { const t = lib.board(id)?.title ?? store.getBoard(id)?.title; return t ? [t] : []; });
  const colourNames = (s: ItemSummary) => [...new Set(s.colors.flatMap((h) => { const b = bucketOf(h.slice(0, 7)); return b ? [b === "gray" ? "gray grey" : b] : []; }))];
  const scored = rows.map((s, index) => {
    const more = [...titlesOf(s), ...colourNames(s)].join(" ");
    if (fontsOnly) return { s, index, inTitle: 0, ...matchFont(canonical(s), words, more, fold) };
    const hay = `${haystack(s)} ${fold(more)}`, title = fold(s.title);
    const hits = words.map((w) => hay.includes(w)), matched = hits.filter(Boolean).length;
    return { s, index, hits, matched, inTitle: words.filter((w) => title.includes(w)).length, whole: matched === words.length, fit: 0 };
  });
  const terms = words.map((term, i) => ({ term, count: scored.filter((r) => r.hits[i]).length }));
  const all = scored.filter((r) => r.hits.every(Boolean)), ranked = fontsOnly && !query.sort;
  // One or two fonts are no choice: a font search widens until there is a shortlist, unless it asked for one or the other.
  const used: SearchMatch = match === undefined && words.length >= 2 && (all.length === 0 || (ranked && all.length < FONT_SHORTLIST)) ? "any" : (match ?? "all");
  let picked = used === "all" || words.length === 0 ? all : scored.filter((r) => r.matched > 0 || (fontsOnly && !asksForSomething(words)));
  if (ranked) picked = [...picked].sort((a, b) => Number(b.whole) - Number(a.whole) || b.fit - a.fit || a.index - b.index);
  else if (used === "any") picked = [...picked].sort((a, b) => b.matched - a.matched || b.inTitle - a.inTitle || a.index - b.index);
  const page = slicePage(picked.map((r) => r.s), query);
  return { ...page, match: used, terms, boardTitles: Object.fromEntries(page.items.map((s) => [s.id, titlesOf(s)])) };
}

export const madeBoard = (store: Store): Board => ({
  id: MADE_BOARD_ID, slug: MADE_BOARD_ID, title: "Made", description: "Everything you made in Stash House, with its source references.",
  cover: null, origin: "library", parentId: null, isPrivate: true, itemCount: listMade({ board: MADE_BOARD_ID, limit: 1 }, store).total, createdAt: null, updatedAt: null,
});

export const ownWorkIds = (store: Store): Set<string> => new Set(store.listItems().filter((i) => i.provenance.source === USER_SOURCE).map((i) => i.id));

/** Ids of the workspace's boards that hold nothing but our own work. A board with any reference on it, or on one of its sub-boards, stays. */
export function ownWorkBoardIds(store: Store, own = ownWorkIds(store)): Set<string> {
  const smart = readSmartBoards(store), deps = smart.size ? smartDeps(store) : null;
  const held = new Map<string, string[]>();
  for (const { board_id, item_id } of store.saveBoardPairs()) if (!smart.has(board_id)) (held.get(board_id) ?? held.set(board_id, []).get(board_id)!).push(item_id);
  if (deps) for (const [boardId, rows] of allSmartContents(store, deps)) held.set(boardId, rows.map((s) => s.id));
  const hidden = new Set([...held].filter(([, ids]) => ids.length > 0 && ids.every((id) => own.has(id))).map(([id]) => id));
  // A sub-board is reached through its parent.
  for (const board of userBoards(store)) if (board.parentId && held.get(board.id)?.some((id) => !own.has(id))) hidden.delete(board.parentId);
  return hidden;
}

/** `own` (our own work, when it is hidden) stays off the cover of a user board that also holds references. */
export function boardCard(board: Board, store: Store, { own }: { own?: Set<string> } = {}): BoardCard {
  const hide = board.origin === "user" ? own : undefined;
  const pictured = (id: string) => findSummary(id, store)?.cover;
  let cover = board.cover && !hide?.has(board.cover) ? pictured(board.cover) : null;
  if (!cover && (!board.cover || hide)) {
    const smart = board.origin === "user" ? smartContents(store, board.id, smartDeps(store)) : null;
    const ids = smart ? smart.map((s) => s.id) : board.origin === "user" ? store.listSaves(board.id).map((s) => s.itemId)
      : board.id === MADE_BOARD_ID ? listMade({ board: MADE_BOARD_ID, limit: 1 }, store).items.map((s) => s.id) : getLibrary().list({ board: board.id, limit: 1 }).items.map((s) => s.id);
    // With our work hidden, pass over references that have no picture instead of showing a blank tile.
    const id = hide ? ids.find((i) => !hide.has(i) && pictured(i)) : ids[0];
    cover = id ? pictured(id) : null;
  }
  return { ...board, coverUrl: cover ? mediaUrl(cover.media, store.scope) : null };
}

export function boardsForItem(item: StashItem, store: Store): BoardCard[] {
  const lib = getLibrary();
  const smart = readSmartBoards(store), deps = smart.size ? smartDeps(store) : null;
  const inSmart = deps ? [...allSmartContents(store, deps)].filter(([, rows]) => rows.some((s) => s.id === item.id)).map(([id]) => id) : [];
  const ids = [...new Set([...store.boardsOfItem(item.id).filter((id) => !smart.has(id)), ...inSmart])];
  return [...ids.map((id) => findBoard(id, store)), ...item.boards.map((id) => lib.board(id))].filter((b): b is Board => b !== null).map((b) => boardCard(b, store));
}

// Library features are rebuilt when the library or its insights change (`view.libraryStamp`); enriched tags and
// colours count, so an analysed library picture with no stored tags is still reachable.
const libraryPool = new WeakMap<Library, { stamp: string; rows: Features[]; df: Map<string, number> }>();
function libraryPart(lib: Library, view: InsightView) {
  let part = libraryPool.get(lib);
  if (!part || part.stamp !== view.libraryStamp) {
    const rows = lib.list({ cursor: "0", limit: Number.MAX_SAFE_INTEGER }).items.map((summary) => features({ summary: view.enrich(summary), types: lib.referenceTypes(summary.id) }));
    libraryPool.set(lib, (part = { stamp: view.libraryStamp, rows, df: countTags(rows) }));
  }
  return part;
}

/** Insight signals for `similarTo`: looks alike (palette + layout), near duplicate, same subject (caption embedding). */
function insightSignal(seed: ItemSummary, view: InsightView): ExtraSignal | undefined {
  const sp = view.of(seed), spx = sp?.row.pixels;
  if (!sp || !spx) return undefined;
  return (c) => {
    const p = view.of(c), px = p?.row.pixels;
    if (!p || !px) return null;
    const l = likeness(spx, px, sp.row.embedding, p.row.embedding), reasons: string[] = [];
    let score = 0;
    if (l.duplicate) { score += 5; reasons.push("near duplicate"); }
    else if (l.look >= LOOK_MIN) { score += 3 * l.look; reasons.push("looks alike"); }
    if (l.subject !== null && l.subject >= SUBJECT_MIN) { score += 2 * l.subject; reasons.push("similar subject"); }
    return reasons.length > 0 ? { score, reasons } : null;
  };
}

export function similarItems(seedId: string, limit: number, store: Store, { hideOwnWork = false } = {}): SimilarPage | null {
  const found = findSummary(seedId, store);
  if (!found) return null;
  const view = insightView(store), seed = view.enrich(found);
  const lib = getLibrary(), part = libraryPart(lib, view);
  const own = store.listItems().filter((item) => !(hideOwnWork && item.provenance.source === USER_SOURCE)).map((item) => view.enrich(summaryFromItem(item))).map((summary) => features({ summary, types: summary.referenceType ? [summary.referenceType] : [] }));
  const ownDf = countTags(own), rows = [...own, ...part.rows];
  const seedTypes = lib.summary(seed.id) ? lib.referenceTypes(seed.id) : seed.referenceType ? [seed.referenceType] : [];
  // Ordinary boards only: a smart board's contents follow its rule, and a save left on one is stray.
  const smart = readSmartBoards(store), boardMates = new Set(store.boardsOfItem(seed.id).filter((b) => !smart.has(b)).flatMap((b) => store.listSaves(b).map((s) => s.itemId)));
  const ranked = rankSimilar(features({ summary: seed, types: seedTypes }), { rows, n: rows.length, df: (t) => (part.df.get(t) ?? 0) + (ownDf.get(t) ?? 0) }, { limit, boardMates, extra: insightSignal(seed, view) });
  return { items: ranked.map((r) => r.summary), nextCursor: null, total: ranked.length, reasons: Object.fromEntries(ranked.map((r) => [r.summary.id, r.reasons])) };
}
