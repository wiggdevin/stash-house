/**
 * The maths behind "Closest to your saves". Pure, and imported by relative path with extensions, so the offline check
 * (tools/taste-check.mjs) measures exactly what the route answers with.
 */
import { descriptorSimilarity, labPalette, labPaletteSimilarity, VISUAL_DESCRIPTOR_LENGTH, type LabPalette } from "../../insights-server/vision.ts";

export const NEAREST = 8;
/** The fewest saved pictures an order can rest on. */
export const TASTE_ITEMS_MIN = 12;
/** Below this spread every pair is as alike as the next, and dividing by it would only magnify rounding. */
const FLAT = 1e-6;

export interface Look { palette: LabPalette; descriptor: readonly number[] }
const isColour = (c: unknown): c is { hex: string; weight: number } => {
  const { hex, weight } = (c ?? {}) as { hex?: unknown; weight?: unknown };
  return typeof hex === "string" && /^#?[0-9a-f]{6}$/i.test(hex) && typeof weight === "number" && Number.isFinite(weight) && weight > 0;
};
/** The look of an analysed picture, or null when the stored analysis is not a whole one: such a row counts for nothing. */
export function lookOf(pixels: unknown): Look | null {
  const { palette, descriptor } = (pixels ?? {}) as { palette?: unknown; descriptor?: unknown };
  if (!Array.isArray(palette) || !palette.length || !palette.every(isColour)) return null;
  if (!Array.isArray(descriptor) || descriptor.length !== VISUAL_DESCRIPTOR_LENGTH || !descriptor.every((v) => Number.isFinite(v))) return null;
  return { palette: labPalette(palette), descriptor };
}
/** One find's likeness to each saved item, one signal at a time. */
export interface Likes { palette: Float64Array; layout: Float64Array }
export interface Ranked { find: number; score: number; near: number }

export const likes = (find: Look, taste: readonly Look[]): Likes => ({
  palette: Float64Array.from(taste, (t) => labPaletteSimilarity(find.palette, t.palette)),
  layout: Float64Array.from(taste, (t) => descriptorSimilarity(find.descriptor, t.descriptor)),
});

function scale(rows: readonly Float64Array[], uses: (t: number) => boolean): (v: number) => number {
  let n = 0, sum = 0, squares = 0;
  for (const row of rows) for (let t = 0; t < row.length; t++) if (uses(t)) { n++; sum += row[t]!; }
  const mean = n ? sum / n : 0;
  for (const row of rows) for (let t = 0; t < row.length; t++) if (uses(t)) squares += (row[t]! - mean) ** 2;
  const spread = n ? Math.sqrt(squares / n) : 0;
  return spread < FLAT ? () => 0 : (v) => (v - mean) / spread;
}

/**
 * Finds ordered by the mean of their NEAREST best likenesses, not by distance to an average: taste has several
 * clusters, and the average of them is a look nobody saved. Colour and layout count equally once each is standardised
 * over the pairs being ranked. `find` and `near` are positions in `rows` and in the saved items; ties keep the lower.
 */
export function rankLikes(rows: readonly Likes[], uses: (taste: number) => boolean = () => true): Ranked[] {
  const colour = scale(rows.map((r) => r.palette), uses), layout = scale(rows.map((r) => r.layout), uses);
  return rows.map((row, find) => {
    const best: number[] = [];
    let near = -1, top = -Infinity;
    for (let t = 0; t < row.palette.length; t++) {
      if (!uses(t)) continue;
      const v = colour(row.palette[t]!) + layout(row.layout[t]!);
      if (v > top) { top = v; near = t; }
      if (best.length === NEAREST && v <= best[NEAREST - 1]!) continue;
      let at = best.length;
      while (at > 0 && best[at - 1]! < v) at--;
      best.splice(at, 0, v);
      if (best.length > NEAREST) best.pop();
    }
    return { find, near, score: best.length ? best.reduce((a, b) => a + b, 0) / best.length : 0 };
  }).sort((a, b) => b.score - a.score || a.find - b.find);
}

/** The parts of an item that say whether it can speak for taste. Stored JSON, so every field may be missing. */
export interface Origin {
  provenance?: { madeFrom?: unknown; generation?: unknown; componentArtifactId?: unknown; sourceMeta?: { makeId?: unknown; cropOfItemId?: unknown } | null; derivedFrom?: { itemId?: string } | null } | null;
  rights?: { use?: string } | null;
}
/** Made in the app or marked as the owner's own work: it shows what they do, not what they like. */
const ownOrMade = ({ provenance: p, rights }: Origin): boolean =>
  rights?.use === "owned" || !!p && (p.madeFrom != null || p.generation != null || p.componentArtifactId != null || p.sourceMeta?.makeId != null);
/** The item and everything it was cut from. A crop also names its first original, which holds when a crop in between is deleted. */
export function lineage(id: string, find: (id: string) => Origin | null | undefined): string[] {
  const out = new Set([id]);
  for (const at of out) { // a Set also visits what is added on the way, and nothing twice
    const p = find(at)?.provenance;
    for (const from of [p?.derivedFrom?.itemId, p?.sourceMeta?.cropOfItemId]) if (typeof from === "string") out.add(from);
  }
  return [...out];
}
/** Whether an item speaks for taste. A crop goes with the item it was cut from. */
export const speaksForTaste = (id: string, find: (id: string) => Origin | null | undefined, leftOut: ReadonlySet<string> = new Set()): boolean =>
  lineage(id, find).every((x) => { const o = find(x); return !leftOut.has(x) && !(o && ownOrMade(o)); });
