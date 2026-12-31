import { inboxAfter, isDraft, listUnfiledItems, readSmartBoards, type InboxKey, type Store } from "@stash/data";
import { INBOX_SUGGESTIONS_MAX, PAGE_SIZE_DEFAULT, type InboxPage, type ItemSummary } from "@stash/schema";
import { paletteSimilarity } from "@/insights-server/vision";
import { canonical, fold } from "./filters";
import { findSummary } from "./catalog";
import { paletteOf } from "./insight-search";
import { insightRows, insightView, type InsightView } from "./insights";

/**
 * The inbox (F7): items on no user board (derived in @stash/data), each with up to three boards it may belong on.
 * A suggestion comes from what a board already holds: the mean of its pictures' caption embeddings (subject), their
 * pooled palette (colours) and their common tags. Meaning decides, and relative to the item itself: the item must be
 * closer to the board than to the catalogue at large, by a margin, as semantic search judges a query (the item's median
 * likeness to the analysed pictures (an even sample of at most BASELINE_SAMPLE) plus SUGGEST_MARGIN, never below SUGGEST_FLOOR). Colours and tags only add
 * reasons and break ties. An item with no analysis, or a board with fewer than SUGGEST_MIN_ANALYSED analysed
 * pictures, gets no suggestion: none is better than a bad one. Suggestions never file anything.
 */
export const SUGGEST_FLOOR = 0.5;
export const SUGGEST_MARGIN = 0.1;
export const SUGGEST_MIN_ANALYSED = 3;
const BASELINE_MIN = 12;
/** The median likeness is estimated on an even sample of the analysed pictures: cheap per entry, and stable. */
export const BASELINE_SAMPLE = 512;
const COLOUR_REASON_MIN = 0.6;

interface Profile { id: string; title: string; mean: Float32Array; palette: { hex: string; weight: number }[]; tags: Map<string, string> }

const unit = (v: ArrayLike<number>): Float32Array => {
  let n = 0; for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  const out = new Float32Array(v.length), k = n > 0 ? 1 / Math.sqrt(n) : 0;
  for (let i = 0; i < v.length; i++) out[i] = v[i]! * k;
  return out;
};
const dot = (a: Float32Array, b: Float32Array) => { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i]! * b[i]!; return s; };
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

/** One profile per ordinary user board with enough analysed pictures. Smart boards fill themselves and are never suggested. */
function boardProfiles(store: Store, view: InsightView): Profile[] {
  const smart = readSmartBoards(store), out: Profile[] = [];
  for (const b of store.listBoards()) {
    if (smart.has(b.id)) continue;
    const vectors: Float32Array[] = [], colours = new Map<string, number>(), tagCount = new Map<string, { label: string; n: number }>();
    let members = 0;
    for (const id of new Set(store.listSaves(b.id).map((s) => s.itemId))) {
      const s = findSummary(id, store);
      if (!s) continue;
      members++;
      const p = view.of(s), e = p?.row.embedding;
      if (e) vectors.push(unit(e));
      for (const c of paletteOf(s, p)) colours.set(c.hex, (colours.get(c.hex) ?? 0) + c.weight);
      for (const t of new Set(view.enrich(s).tags)) { const k = fold(t), hit = tagCount.get(k); tagCount.set(k, { label: hit?.label ?? t, n: (hit?.n ?? 0) + 1 }); }
    }
    if (vectors.length < SUGGEST_MIN_ANALYSED) continue;
    const mean = new Float32Array(vectors[0]!.length);
    for (const v of vectors) for (let i = 0; i < mean.length; i++) mean[i]! += v[i]! / vectors.length;
    const total = [...colours.values()].reduce((a, b) => a + b, 0) || 1;
    const palette = [...colours].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([hex, w]) => ({ hex, weight: w / total }));
    const common = new Map([...tagCount].filter(([, t]) => t.n >= 2 && t.n / members >= 0.3).map(([k, t]) => [k, t.label]));
    out.push({ id: b.id, title: b.title, mean, palette, tags: common });
  }
  return out;
}

/** `baseline`: analysed pictures' embeddings (`raw`, as cached) and unit vectors, an even sample of at most BASELINE_SAMPLE. */
export function suggestBoards(s: ItemSummary, profiles: readonly Profile[], baseline: readonly { raw: Float32Array; u: Float32Array }[], view: InsightView): InboxPage["entries"][number]["suggestions"] {
  const p = view.of(s), e = p?.row.embedding;
  if (!e || profiles.length === 0) return [];
  const v = unit(e), others = baseline.filter((b) => b.u.length === v.length && b.raw !== e).map((b) => dot(v, b.u));
  const cutoff = others.length >= BASELINE_MIN ? Math.max(SUGGEST_FLOOR, median(others) + SUGGEST_MARGIN) : SUGGEST_FLOOR;
  const palette = paletteOf(s, p), tags = new Set(view.enrich(s).tags.map(fold));
  return profiles.flatMap((b) => {
    if (b.mean.length !== v.length) return [];
    const subject = dot(v, b.mean);
    if (subject < cutoff) return [];
    const colour = palette.length ? paletteSimilarity(palette, b.palette) : 0, shared = [...b.tags].filter(([k]) => tags.has(k)).map(([, label]) => label);
    const reasons = ["similar subject", ...(colour >= COLOUR_REASON_MIN ? ["similar colours"] : []), ...(shared.length ? [`shared tags: ${shared.slice(0, 3).join(", ")}`] : [])];
    return [{ boardId: b.id, title: b.title, score: Math.round((subject + 0.1 * colour + 0.05 * Math.min(shared.length, 3)) * 1000) / 1000, reasons }];
  }).sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, INBOX_SUGGESTIONS_MAX);
}

type Baseline = { raw: Float32Array; u: Float32Array }[];
const BASELINES = new WeakMap<Store, { key: string; rows: Baseline }>();
/** Analysed embeddings (own and library), sampled and unit-scaled once per insight generation. */
function baselineOf(store: Store, view: InsightView): Baseline {
  const key = `${view.ownStamp}|${view.libraryStamp}`, hit = BASELINES.get(store);
  if (hit?.key === key) return hit.rows;
  const all = insightRows(store), raw: Float32Array[] = [];
  for (const part of [all.own, all.library]) for (const r of part.values()) if (r.embedding) raw.push(r.embedding);
  const m = Math.min(raw.length, BASELINE_SAMPLE), rows: Baseline = [];
  for (let k = 0; k < m; k++) { const e = raw[Math.floor((k * raw.length) / m)]!; rows.push({ raw: e, u: unit(e) }); }
  BASELINES.set(store, { key, rows });
  return rows;
}

/**
 * The inbox cursor names the last entry a page showed (its added time and row), not an offset: dismissing or filing
 * entries already seen never makes the next page skip one, and entries added since never repeat one.
 */
export const inboxCursor = (k: InboxKey): string => `${k.createdAt}~${k.rowid}`;
export function parseInboxCursor(cursor: string): InboxKey | null {
  const m = /^([^~]{1,40})~(\d{1,15})$/.exec(cursor);
  return m ? { createdAt: m[1]!, rowid: Number(m[2]) } : null;
}

/** Null when `cursor` is not one this endpoint gave out. */
export function inboxPage(store: Store, query: { cursor?: string; limit?: number; dismissed?: "1"; count?: "1" }): InboxPage | null {
  const after = query.cursor === undefined ? null : parseInboxCursor(query.cursor);
  if (query.cursor !== undefined && !after) return null;
  const all = listUnfiledItems(store, { dismissed: query.dismissed === "1" });
  const dismissed = query.dismissed === "1" ? all.length : listUnfiledItems(store, { dismissed: true }).length;
  // The nav asks for this on every page: the totals alone, without loading insights or profiling boards.
  if (query.count) return { entries: [], pageInfo: { nextCursor: null, total: all.length }, dismissed };
  const view = insightView(store), limit = query.limit ?? PAGE_SIZE_DEFAULT;
  const rest = after ? all.filter((k) => inboxAfter(k, after)) : all, page = rest.slice(0, limit);
  const profiles = page.length ? boardProfiles(store, view) : [], baseline = profiles.length ? baselineOf(store, view) : [];
  const entries = page.flatMap(({ id }) => {
    const found = findSummary(id, store);
    if (!found) return [];
    const item = view.enrich(canonical(found));
    const unsaved = isDraft(store, id);
    return [{ item, suggestions: query.dismissed === "1" ? [] : suggestBoards(item, profiles, baseline, view), ...(unsaved ? { unsaved } : {}) }];
  });
  return { entries, pageInfo: { nextCursor: rest.length > limit ? inboxCursor(page[page.length - 1]!) : null, total: all.length }, dismissed };
}
