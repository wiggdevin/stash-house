import type { ItemSummary, ReferenceType } from "@stash/schema";
import { fold } from "./filters";

const W = { tag: 1, color: 3, typeface: 2, type: 1.5, board: 1, kind: 0.75, source: 0.5 } as const;
export const COLOR_CLOSE = 40;
type Rgb = readonly [number, number, number];
export interface Features { summary: ItemSummary; tags: ReadonlyMap<string, string>; rgb: readonly Rgb[]; types: readonly ReferenceType[]; typefaces: ReadonlyMap<string, string>; source: string; }

const rgbOf = (hex: string): Rgb | null => { const m = /^#?([0-9a-f]{6})/i.exec(hex.trim()); return m ? [parseInt(m[1]!.slice(0, 2), 16), parseInt(m[1]!.slice(2, 4), 16), parseInt(m[1]!.slice(4, 6), 16)] : null; };
const foldedMap = (values: readonly string[]) => { const out = new Map<string, string>(); for (const v of values) { const k = fold(v).trim(); if (k && !out.has(k)) out.set(k, v.trim()); } return out; };
export const features = (row: { summary: ItemSummary; types: readonly ReferenceType[] }): Features => ({
  summary: row.summary, tags: foldedMap(row.summary.tags), rgb: row.summary.colors.map(rgbOf).filter((c): c is Rgb => c !== null), types: row.types, typefaces: foldedMap(row.summary.typefaces), source: fold(row.summary.source),
});
export function countTags(rows: readonly Features[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const r of rows) for (const t of r.tags.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  return df;
}
const dist = (a: Rgb, b: Rgb) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const nearestMean = (from: readonly Rgb[], to: readonly Rgb[]) => from.reduce((s, a) => s + Math.min(...to.map((b) => dist(a, b))), 0) / from.length;
export const paletteDistance = (a: readonly Rgb[], b: readonly Rgb[]) => (a.length && b.length ? (nearestMean(a, b) + nearestMean(b, a)) / 2 : Infinity);

/** An extra signal for a candidate (insights: looks alike, same subject). Its score is added; a non-null result alone admits the candidate. */
export type ExtraSignal = (candidate: ItemSummary) => { score: number; reasons: string[] } | null;

export function rankSimilar(seed: Features, pool: { rows: readonly Features[]; n: number; df: (tag: string) => number }, opts: { limit: number; boardMates?: ReadonlySet<string>; extra?: ExtraSignal }) {
  const seedBoards = new Set(seed.summary.boards), out: { summary: ItemSummary; score: number; reasons: string[] }[] = [];
  for (const c of pool.rows) {
    if (c.summary.id === seed.summary.id) continue;
    const shared = [...seed.tags].flatMap(([k, tag]) => (c.tags.has(k) ? [{ tag, weight: Math.log(1 + pool.n / Math.max(1, pool.df(k))) }] : []));
    const d = paletteDistance(seed.rgb, c.rgb), close = d < COLOR_CLOSE, extra = opts.extra?.(c.summary) ?? null;
    if (shared.length === 0 && !close && !extra) continue;
    let score = 0; const reasons: string[] = [];
    if (extra) { score += extra.score; reasons.push(...extra.reasons); }
    if (shared.length > 0) {
      shared.sort((a, b) => b.weight - a.weight || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
      for (const s of shared) score += W.tag * s.weight;
      reasons.push(`tags: ${shared.slice(0, 3).map((s) => s.tag).join(", ")}`);
    }
    if (close) { score += W.color * (1 - d / COLOR_CLOSE); reasons.push("colours close"); }
    const face = [...seed.typefaces].find(([k]) => c.typefaces.has(k));
    if (face) { score += W.typeface; reasons.push(`typeface: ${face[1]}`); }
    const type = seed.types.find((t) => c.types.includes(t));
    if (type) { score += W.type; reasons.push(`same type: ${type}`); }
    if (c.summary.boards.some((b) => seedBoards.has(b)) || opts.boardMates?.has(c.summary.id)) { score += W.board; reasons.push("same board"); }
    if (c.summary.kind === seed.summary.kind) { score += W.kind; reasons.push("same kind"); }
    if (c.source && c.source === seed.source) { score += W.source; reasons.push("same source"); }
    out.push({ summary: c.summary, score, reasons });
  }
  return out.sort((a, b) => b.score - a.score || (a.summary.id < b.summary.id ? -1 : a.summary.id > b.summary.id ? 1 : 0)).slice(0, opts.limit);
}
