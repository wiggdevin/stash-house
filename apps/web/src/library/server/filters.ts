/**
 * Maker-B filters for GET /api/items and GET /api/facets: pill tabs (saved filters), several kinds, sources,
 * colours and boards. One predicate serves both the listing and the facet counts, so a count on a pill always equals
 * the rows the pill shows. Pure over summaries; the caller supplies board membership and favourites.
 */
import { ITEM_KINDS, type ItemKind, type ItemSummary, type ListItemsQuery, type ReferenceType, type SavedFilter } from "@stash/schema";
import { COLOR_BUCKETS, bucketOf, type ColorBucket } from "../color-filter";

/** Everything a filtered listing narrows by. Empty sets mean "any". */
export interface ItemFilter {
  q: string[];
  kinds: Set<ItemKind>;
  referenceType?: ReferenceType;
  sources: Set<string>;
  colors: Set<ColorBucket>;
  boardIds: Set<string>;
  favorite: boolean;
  /** The query and the pill ask for kinds that do not overlap: nothing can match. */
  impossible: boolean;
}

export type FilterDimension = "kinds" | "types" | "sources" | "colors" | "boards";

const KIND_SET = new Set<string>(ITEM_KINDS);

const splitList = (v: string | undefined) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const terms = (q: string | undefined) => fold(q ?? "").split(/\s+/).filter(Boolean);

/** True when the query uses a Maker-B key; without one the old listing path runs unchanged. */
export function usesMakerFilters(query: ListItemsQuery, pill: SavedFilter | null): boolean {
  return !!(query.q || query.type || query.kinds || query.sources || query.colors || (pill && Object.keys(pill).length > 0));
}

/** Query keys plus an expanded pill filter, combined with AND (each list is OR inside itself). */
export function resolveFilter(query: ListItemsQuery, pill: SavedFilter | null): ItemFilter {
  const kinds = new Set<ItemKind>();
  for (const k of [...splitList(query.kinds), ...(query.kind ? [query.kind] : [])]) if (KIND_SET.has(k)) kinds.add(k as ItemKind);
  const pillKinds = new Set(pill?.kinds ?? []);
  // A pill's kinds and the query's kinds intersect (a "Videos" pill with ?kinds=image shows nothing).
  const mergedKinds = pillKinds.size === 0 ? kinds : kinds.size === 0 ? pillKinds : new Set([...kinds].filter((k) => pillKinds.has(k)));
  const bucketsOf = (hexes: string[]) => {
    const out = new Set<ColorBucket>();
    for (const hex of hexes) {
      const b = bucketOf(hex.slice(0, 7));
      if (b) out.add(b);
    }
    return out;
  };
  const queryColors = bucketsOf(splitList(query.colors).map((h) => `#${h}`));
  const pillColors = bucketsOf(pill?.colors ?? []);
  // Like kinds, a pill's sources and colours and the query's intersect: a filter added to a pill narrows it (audit #104).
  const mergedColors = pillColors.size === 0 ? queryColors : queryColors.size === 0 ? pillColors : new Set([...queryColors].filter((c) => pillColors.has(c)));
  const querySources = new Set(splitList(query.sources).map((x) => x.toLowerCase()));
  const pillSources = new Set((pill?.sources ?? []).map((x) => x.toLowerCase()));
  const mergedSources = pillSources.size === 0 ? querySources : querySources.size === 0 ? pillSources : new Set([...querySources].filter((x) => pillSources.has(x)));
  // An empty meeting of two non-empty lists must match nothing, not everything: a value no item has stands in for it.
  if (pillColors.size > 0 && queryColors.size > 0 && mergedColors.size === 0) mergedColors.add("\0none" as ColorBucket);
  if (pillSources.size > 0 && querySources.size > 0 && mergedSources.size === 0) mergedSources.add("\0none");
  return {
    q: [...terms(query.q), ...terms(pill?.q)],
    kinds: mergedKinds,
    referenceType: query.type,
    sources: mergedSources,
    colors: mergedColors,
    boardIds: new Set(pill?.boardIds ?? []),
    favorite: query.favorite === "1" || pill?.favorite === true,
    impossible: pillKinds.size > 0 && kinds.size > 0 && mergedKinds.size === 0,
  };
}

export interface FilterContext {
  favorites: ReadonlySet<string>;
  /** User boards an item is saved on. */
  userBoardsOf: (itemId: string) => readonly string[];
  /** The type chips an item files under: a library row's types derived from its tags, a user item's own referenceType. */
  typesOf: (s: ItemSummary) => readonly ReferenceType[];
}

export const haystack = (s: ItemSummary) => fold([s.title, s.summary ?? "", s.source, s.kind, s.packetType ?? "", ...s.tags, ...s.typefaces].join(" "));

/** Does the summary pass the filter? `skip` leaves one dimension out (facet counts for that dimension). */
export function passes(s: ItemSummary, f: ItemFilter, ctx: FilterContext, skip?: FilterDimension): boolean {
  if (f.impossible && skip !== "kinds") return false;
  if (skip !== "types" && f.referenceType && !ctx.typesOf(s).includes(f.referenceType)) return false;
  if (skip !== "kinds" && f.kinds.size > 0 && !f.kinds.has(s.kind)) return false;
  if (skip !== "sources" && f.sources.size > 0 && !f.sources.has(s.source.toLowerCase())) return false;
  if (skip !== "colors" && f.colors.size > 0 && !s.colors.some((hex) => f.colors.has(bucketOf(hex.slice(0, 7)) as ColorBucket))) return false;
  if (f.favorite && !ctx.favorites.has(s.id)) return false;
  if (skip !== "boards" && f.boardIds.size > 0) {
    const on = s.boards.some((b) => f.boardIds.has(b)) || ctx.userBoardsOf(s.id).some((b) => f.boardIds.has(b));
    if (!on) return false;
  }
  if (f.q.length > 0) {
    const hay = haystack(s);
    if (!f.q.every((t) => hay.includes(t))) return false;
  }
  return true;
}

/** The swatch hex a facet reports for a colour bucket; `bucketOf(swatch)` maps back to the same bucket. */
export const BUCKET_SWATCH: Record<ColorBucket, string> = Object.fromEntries(COLOR_BUCKETS.map((b) => [b.id, b.swatch])) as Record<
  ColorBucket,
  string
>;
