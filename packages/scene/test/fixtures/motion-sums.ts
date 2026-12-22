// A compact fingerprint of baked motion that survives floating-point noise: per member and field, the count, sum,
// position-weighted sum (a weight rising steadily over the whole list, so it never repeats and two swapped values
// always count), sum of squares, minimum and maximum of every number, and run lengths for flags and labels.
// Vectors and rotations get one fingerprint per component (x, y, z, w), so a move on one axis cannot cancel a move on
// another. Compared with a relative tolerance (closeSums), unlike an exact hash of rounded numbers.
import type { Baked } from "../../src/evaluate.ts";

export type Sums = [count: number, sum: number, weighted: number, squares: number, min: number, max: number];

export function sums(v: readonly number[]): Sums {
  let s = 0, w = 0, q = 0, lo = Infinity, hi = -Infinity;
  v.forEach((x, i) => { s += x; w += x * (1 + i / v.length); q += x * x; lo = Math.min(lo, x); hi = Math.max(hi, x); });
  return [v.length, s, w, q, v.length ? lo : 0, v.length ? hi : 0];
}

/** One fingerprint per component of a list of fixed-width rows (positions, rotations). */
export function componentSums(rows: readonly (readonly number[])[], width: number): Sums[] {
  return Array.from({ length: width }, (_, c) => sums(rows.map((r) => r[c]!)));
}

/** "a*3,b*2" for [a, a, a, b, b]. */
export function runs(v: readonly unknown[]): string {
  const out: string[] = [];
  let i = 0;
  while (i < v.length) { let k = i; while (k < v.length && v[k] === v[i]) k++; out.push(`${String(v[i])}*${k - i}`); i = k; }
  return out.join(",");
}

export function motionSums(b: Baked) {
  const out: Record<string, unknown> = { times: sums(b.times), shotIds: runs(b.shotIds) };
  for (const id of Object.keys(b.members).sort()) {
    const m = b.members[id]!;
    out[id] = {
      shown: runs(m.shown), heldBy: runs(m.heldBy), scale: m.scale,
      position: componentSums(m.world.map((p) => p.positionM), 3), rotation: componentSums(m.world.map((p) => p.rotation), 4),
      ...(m.jointLocal ? { jointPosition: componentSums(m.jointLocal.flat().map((p) => p.positionM), 3), jointRotation: componentSums(m.jointLocal.flat().map((p) => p.rotation), 4) } : {}),
    };
  }
  return out;
}

/** Paths where two fingerprints differ: strings exactly, numbers beyond `rel` of their size (or 1e-9 absolute, for sums that cancel). */
export function sumsDiffer(got: unknown, want: unknown, rel = 1e-9, at = ""): string[] {
  if (typeof want === "number") return typeof got === "number" && Math.abs(got - want) <= Math.max(1e-9, rel * Math.abs(want)) ? [] : [`${at}: ${String(got)} vs ${want}`];
  if (want && typeof want === "object") {
    const g = (got ?? {}) as Record<string, unknown>, w = want as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(w), ...Object.keys(g)])];
    return keys.flatMap((k) => sumsDiffer(g[k], w[k], rel, `${at}.${k}`));
  }
  return got === want ? [] : [`${at}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`];
}
