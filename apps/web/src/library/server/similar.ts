/**
 * "More like this" scoring for GET /api/items?similarTo= (owner: A). Pure over the rows it is given: the caller
 * (catalog.ts) gathers the candidates, their reference types and the seed's board mates, and caches the library part.
 * Same input, same order: score first, then id.
 */
import type { ItemSummary, ReferenceType } from "@stash/schema";
import { fold } from "./filters";

/** Score weights. Tags are the main signal; the rest only reorders items that already passed the floor. */
export const SIMILAR_WEIGHTS = {
  /** Per shared tag, times its rarity ln(1 + N/df): a tag on 3 of 2,640 rows adds 6.8, a tag on 900 adds 1.4. */
  tag: 1,
  /** Palette closeness (0..1) times this: a close palette counts like one fairly rare tag. */
  color: 3,
  /** A shared typeface is a specific link between font, kit and template items. */
  typeface: 2,
  /** Same reference type (layout, typography, motion…): the nearest thing the rows have to "same use". */
  type: 1.5,
  /** On a board together: someone already filed them side by side. Counted once. */
  board: 1,
  /** Same kind: mild, so a video can still suggest an image. */
  kind: 0.75,
  /** Same source site: weakest, many unrelated items share one. */
  source: 0.5,
} as const;

/** Mean nearest-colour RGB distance (0..441) under which two palettes count as close. */
export const COLOR_CLOSE = 40;

/** At most this many tags are named in a "tags: …" reason. */
const REASON_TAGS = 3;

type Rgb = readonly [number, number, number];

export interface SimilarRow {
  summary: ItemSummary;
  /** The type chips the row files under (library rows: derived from tags; user items: their own referenceType). */
  types: readonly ReferenceType[];
}

/** What the score reads from one row, prepared once. */
export interface Features {
  summary: ItemSummary;
  /** Folded tag -> the tag as written. */
  tags: ReadonlyMap<string, string>;
  rgb: readonly Rgb[];
  types: readonly ReferenceType[];
  /** Folded family -> the family as written. */
  typefaces: ReadonlyMap<string, string>;
  source: string;
}

export interface Pool {
  rows: readonly Features[];
  /** Candidate count, for tag rarity. */
  n: number;
  /** How many candidates carry a folded tag. */
  df: (tag: string) => number;
}

export interface SimilarResult {
  summary: ItemSummary;
  score: number;
  reasons: string[];
}

function rgbOf(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{6})/i.exec(hex.trim());
  if (!m) return null;
  const v = m[1]!;
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

function foldedMap(values: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const v of values) {
    const key = fold(v).trim();
    if (key && !out.has(key)) out.set(key, v.trim());
  }
  return out;
}

export function features(row: SimilarRow): Features {
  const s = row.summary;
  return {
    summary: s,
    tags: foldedMap(s.tags),
    rgb: s.colors.map(rgbOf).filter((c): c is Rgb => c !== null),
    types: row.types,
    typefaces: foldedMap(s.typefaces),
    source: fold(s.source),
  };
}

/** Folded tag -> number of rows carrying it. */
export function countTags(rows: readonly Features[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const r of rows) for (const t of r.tags.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  return df;
}

const dist = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function nearestMean(from: readonly Rgb[], to: readonly Rgb[]): number {
  let sum = 0;
  for (const a of from) {
    let best = Infinity;
    for (const b of to) best = Math.min(best, dist(a, b));
    sum += best;
  }
  return sum / from.length;
}

/**
 * Palette distance: the mean nearest-colour distance each way, averaged, so one shared black does not make two
 * palettes close. Infinity when either palette is empty (never close).
 */
export function paletteDistance(a: readonly Rgb[], b: readonly Rgb[]): number {
  if (a.length === 0 || b.length === 0) return Infinity;
  return (nearestMean(a, b) + nearestMean(b, a)) / 2;
}

/**
 * Score every candidate against the seed. A candidate needs a shared tag or a close palette (the floor); the seed
 * itself is never returned. `boardMates`: ids that share a user board with the seed (library boards are on the row).
 */
export function rankSimilar(seed: Features, pool: Pool, opts: { limit: number; boardMates?: ReadonlySet<string> }): SimilarResult[] {
  const w = SIMILAR_WEIGHTS;
  const seedBoards = new Set(seed.summary.boards);
  const out: SimilarResult[] = [];
  for (const c of pool.rows) {
    if (c.summary.id === seed.summary.id) continue;
    const shared: { tag: string; weight: number }[] = [];
    for (const [key, tag] of seed.tags) {
      if (!c.tags.has(key)) continue;
      shared.push({ tag, weight: Math.log(1 + pool.n / Math.max(1, pool.df(key))) });
    }
    const d = paletteDistance(seed.rgb, c.rgb);
    const close = d < COLOR_CLOSE;
    if (shared.length === 0 && !close) continue;

    let score = 0;
    const reasons: string[] = [];
    if (shared.length > 0) {
      shared.sort((a, b) => b.weight - a.weight || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
      for (const s of shared) score += w.tag * s.weight;
      reasons.push(`tags: ${shared.slice(0, REASON_TAGS).map((s) => s.tag).join(", ")}`);
    }
    if (close) {
      score += w.color * (1 - d / COLOR_CLOSE);
      reasons.push("colours close");
    }
    const face = [...seed.typefaces].find(([key]) => c.typefaces.has(key));
    if (face) {
      score += w.typeface;
      reasons.push(`typeface: ${face[1]}`);
    }
    const type = seed.types.find((t) => c.types.includes(t));
    if (type) {
      score += w.type;
      reasons.push(`same type: ${type}`);
    }
    if (c.summary.boards.some((b) => seedBoards.has(b)) || opts.boardMates?.has(c.summary.id)) {
      score += w.board;
      reasons.push("same board");
    }
    if (c.summary.kind === seed.summary.kind) {
      score += w.kind;
      reasons.push("same kind");
    }
    if (c.source && c.source === seed.source) {
      score += w.source;
      reasons.push("same source");
    }
    out.push({ summary: c.summary, score, reasons });
  }
  // Raw scores: each score is summed in a fixed order (tags sorted above), so equal inputs give equal floats.
  out.sort((a, b) => b.score - a.score || (a.summary.id < b.summary.id ? -1 : a.summary.id > b.summary.id ? 1 : 0));
  return out.slice(0, opts.limit);
}
