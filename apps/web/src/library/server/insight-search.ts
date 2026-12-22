import type { ItemSummary } from "@stash/schema";
import { embedModel } from "@/insights-server/env";
import { embedTexts, queryText } from "@/insights-server/ollama";
import type { ImageFeatures } from "@/insights-server/query";
import { cosine, descriptorSimilarity, hamming, nearColorDistance, paletteSimilarity } from "@/insights-server/vision";
import type { InsightView, Projection } from "./insights";

/** A summary's palette: the measured one when analysed, else its stored colours, evenly weighted. */
export function paletteOf(s: ItemSummary, p: Projection | null): { hex: string; weight: number }[] {
  const measured = p?.row.pixels?.palette;
  if (measured && measured.length > 0) return measured;
  const hexes = s.colors.map((h) => h.replace(/^#/, "").slice(0, 6).toLowerCase()).filter((h) => /^[0-9a-f]{6}$/.test(h));
  return hexes.map((hex) => ({ hex, weight: 1 / hexes.length }));
}

/** Exact colour: rows holding a colour within NEAR_COLOR_MAX (OKLab) of `target`, closest (and most dominant) first. */
export function rankNearColor(rows: readonly ItemSummary[], target: string, view: InsightView): ItemSummary[] {
  const scored: { s: ItemSummary; d: number; i: number }[] = [];
  rows.forEach((s, i) => { const d = nearColorDistance(target, paletteOf(s, view.of(s))); if (Number.isFinite(d)) scored.push({ s, d, i }); });
  return scored.sort((a, b) => a.d - b.d || a.i - b.i).map((r) => r.s);
}

// ---- likeness (search by image, similar) ----

/** Below this a candidate is not shown as looking alike. Pixel likeness alone: palette + layout. */
export const LOOK_MIN = 0.5;
/** dHash bits apart at or below which two pictures are near duplicates. */
export const NEAR_DUPLICATE_BITS = 6;
/** Palette closeness a near duplicate must also have. */
export const DUPLICATE_PALETTE_MIN = 0.6;
/** Caption-embedding cosine where image-to-image subjects start to agree (measured: matches 0.63-0.97). */
export const SUBJECT_MIN = 0.6;

export interface Likeness { score: number; look: number; subject: number | null; duplicate: boolean }
type Pixels = { palette: readonly { hex: string; weight: number }[]; descriptor: readonly number[]; dhash: string };

export function likeness(a: Pixels, b: Pixels, ea: ArrayLike<number> | null, eb: ArrayLike<number> | null): Likeness {
  const palette = paletteSimilarity(a.palette, b.palette), look = 0.55 * palette + 0.45 * descriptorSimilarity(a.descriptor, b.descriptor);
  const subject = ea && eb && ea.length === eb.length ? cosine(ea, eb) : null;
  // dHash sees only light structure: a recoloured picture with the same layout has the same hash, so a near
  // duplicate must also share its colours.
  const duplicate = a.dhash.length === 16 && a.dhash.length === b.dhash.length && hamming(a.dhash, b.dhash) <= NEAR_DUPLICATE_BITS && palette >= DUPLICATE_PALETTE_MIN;
  const subjectPart = subject === null ? null : Math.max(0, Math.min(1, (subject - 0.3) / 0.6));
  const score = duplicate ? Math.max(0.95, look) : subjectPart === null ? look : 0.65 * look + 0.35 * subjectPart;
  return { score, look, subject, duplicate };
}

/** Search by image: analysed rows ranked by likeness to the query picture. Rows not analysed yet are left out. */
export function rankByImage(rows: readonly ItemSummary[], q: ImageFeatures, view: InsightView): { items: ItemSummary[]; scores: Map<string, number> } {
  const scored: { s: ItemSummary; score: number; i: number }[] = [];
  rows.forEach((s, i) => {
    const p = view.of(s), px = p?.row.pixels;
    if (!px) return;
    const l = likeness(q, px, q.embedding, p.row.embedding);
    if (l.duplicate || l.score >= LOOK_MIN) scored.push({ s, score: l.score, i });
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return { items: scored.map((r) => r.s), scores: new Map(scored.map((r) => [r.s.id, r.score])) };
}

// ---- semantic text ----

/**
 * A text query's matches by meaning. Absolute cosine is not comparable across queries (a broad query's true matches
 * measured 0.26, a narrow one's 0.38-0.61; unrelated items sit at a median of 0.10-0.20), so a match must clear an
 * absolute floor AND stand SEMANTIC_MARGIN above this query's median over the pool. A small pool has no meaningful
 * median, so only the floor applies there.
 */
export const SEMANTIC_FLOOR = 0.24, SEMANTIC_MARGIN = 0.1, SEMANTIC_MIN_POOL = 12;

export function semanticMatches(query: ArrayLike<number>, pool: readonly { id: string; embedding: ArrayLike<number> }[]): { id: string; score: number }[] {
  const scored = pool.filter((r) => r.embedding.length === query.length).map((r) => ({ id: r.id, score: cosine(query, r.embedding) }));
  if (scored.length === 0) return [];
  const sorted = scored.map((r) => r.score).sort((a, b) => a - b), mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const min = scored.length >= SEMANTIC_MIN_POOL ? Math.max(SEMANTIC_FLOOR, median + SEMANTIC_MARGIN) : SEMANTIC_FLOOR;
  return scored.filter((r) => r.score >= min).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const QUERY_CACHE_MAX = 200, QUERY_CACHE_MS = 10 * 60_000;
const KEY = Symbol.for("stash.insights.query-vectors");
type Cached = { at: number; v: number[] };
const vectors = (): Map<string, Cached> => ((globalThis as { [KEY]?: Map<string, Cached> })[KEY] ??= new Map());

/** The query text's embedding, cached briefly (paging and smart boards re-ask). Throws ModelUnavailableError. */
export async function queryVector(q: string, signal?: AbortSignal): Promise<number[]> {
  const key = `${embedModel()}\n${q.trim().toLowerCase().replace(/\s+/g, " ")}`, m = vectors(), hit = m.get(key), now = Date.now();
  if (hit && now - hit.at < QUERY_CACHE_MS) { m.delete(key); m.set(key, hit); return hit.v; }
  const [v] = await embedTexts([queryText(q)], signal);
  m.set(key, { at: now, v: v! });
  while (m.size > QUERY_CACHE_MAX) m.delete(m.keys().next().value!);
  return v!;
}
export const clearQueryVectors = () => vectors().clear();
