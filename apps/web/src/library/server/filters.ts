import { ITEM_KINDS, type ItemKind, type ItemSummary, type ListItemsQuery, type ReferenceType, type SavedFilter } from "@stash/schema";
import { COLOR_BUCKETS, bucketOf, type ColorBucket } from "../color-filter";

export interface ItemFilter { q: string[]; kinds: Set<ItemKind>; referenceType?: ReferenceType; sources: Set<string>; colors: Set<ColorBucket>; boardIds: Set<string>; favorite: boolean; impossible: boolean; }
export interface FilterContext { favorites: ReadonlySet<string>; userBoardsOf: (itemId: string) => readonly string[]; typesOf: (s: ItemSummary) => readonly ReferenceType[]; }
type FilterDimension = "kinds" | "types" | "sources" | "colors" | "boards";

const KIND_SET = new Set<string>(ITEM_KINDS);
const splitList = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
export const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const terms = (q: string | undefined) => fold(q ?? "").split(/\s+/).filter(Boolean);
const intersect = <T>(a: Set<T>, b: Set<T>, sentinel?: T): Set<T> => {
  if (b.size === 0) return a; if (a.size === 0) return b;
  const out = new Set([...a].filter((x) => b.has(x)));
  if (out.size === 0 && sentinel !== undefined) out.add(sentinel);
  return out;
};
const bucketsOf = (hexes: string[]) => new Set(hexes.flatMap((h) => { const b = bucketOf(h.slice(0, 7)); return b ? [b] : []; }));

export const usesMakerFilters = (query: ListItemsQuery, pill: SavedFilter | null): boolean =>
  !!(query.q || query.type || query.kinds || query.sources || query.colors || (pill && Object.keys(pill).length > 0));

export function resolveFilter(query: ListItemsQuery, pill: SavedFilter | null): ItemFilter {
  const kinds = new Set([...splitList(query.kinds), ...(query.kind ? [query.kind] : [])].filter((k): k is ItemKind => KIND_SET.has(k)));
  const pillKinds = new Set(pill?.kinds ?? []), mergedKinds = intersect(kinds, pillKinds);
  return {
    q: [...terms(query.q), ...terms(pill?.q)], kinds: mergedKinds, referenceType: query.type,
    sources: intersect(new Set(splitList(query.sources).map((x) => x.toLowerCase())), new Set((pill?.sources ?? []).map((x) => x.toLowerCase())), "\0none"),
    colors: intersect(bucketsOf(splitList(query.colors).map((h) => `#${h}`)), bucketsOf(pill?.colors ?? []), "\0none" as ColorBucket),
    boardIds: new Set(pill?.boardIds ?? []), favorite: query.favorite === "1" || pill?.favorite === true,
    impossible: pillKinds.size > 0 && kinds.size > 0 && mergedKinds.size === 0,
  };
}

// Folded search text per summary. passes() runs up to seven times per row in facets(), and library summaries are
// long-lived shared objects, so each is folded once per process instead of once per check. Summaries are not
// mutated after they are built; a rebuilt user item is a new object and gets a new entry.
// Lexical search reads only what the owner (or the source) stored: an enriched read projection points back to the
// canonical summary it was made from, and its haystack is that summary's. Generated words are found by the separate
// semantic group, never by `q`.
const hays = new WeakMap<ItemSummary, string>(), canonicalOf = new WeakMap<ItemSummary, ItemSummary>();
export const registerProjection = (projected: ItemSummary, canonical: ItemSummary) => { canonicalOf.set(projected, canonical); };
export const canonical = (s: ItemSummary): ItemSummary => canonicalOf.get(s) ?? s;
export const haystack = (projected: ItemSummary) => {
  const s = canonical(projected);
  let hay = hays.get(s);
  if (hay === undefined) { hay = fold([s.title, s.summary ?? "", s.source, s.kind, s.packetType ?? "", ...s.tags, ...s.typefaces].join(" ")); hays.set(s, hay); }
  return hay;
};

export function passes(s: ItemSummary, f: ItemFilter, ctx: FilterContext, skip?: FilterDimension): boolean {
  if (f.impossible && skip !== "kinds") return false;
  if (skip !== "types" && f.referenceType && !ctx.typesOf(s).includes(f.referenceType)) return false;
  if (skip !== "kinds" && f.kinds.size > 0 && !f.kinds.has(s.kind)) return false;
  if (skip !== "sources" && f.sources.size > 0 && !f.sources.has(s.source.toLowerCase())) return false;
  if (skip !== "colors" && f.colors.size > 0 && !s.colors.some((hex) => f.colors.has(bucketOf(hex.slice(0, 7)) as ColorBucket))) return false;
  if (f.favorite && !ctx.favorites.has(s.id)) return false;
  if (skip !== "boards" && f.boardIds.size > 0 && !s.boards.some((b) => f.boardIds.has(b)) && !ctx.userBoardsOf(s.id).some((b) => f.boardIds.has(b))) return false;
  if (f.q.length > 0) { const hay = haystack(s); if (!f.q.every((t) => hay.includes(t))) return false; }
  return true;
}

export const BUCKET_SWATCH = Object.fromEntries(COLOR_BUCKETS.map((b) => [b.id, b.swatch])) as Record<ColorBucket, string>;
