// A compact fingerprint of baked motion that survives floating-point noise: per member and field, the count, sum,
// position-weighted sum (a weight rising steadily over the whole list, so it never repeats and two swapped values
// always count), sum of squares, minimum and maximum of every number, and run lengths for flags and labels.
// Compared with a relative tolerance (closeSums), unlike an exact hash of rounded numbers.
import type { Baked } from "../../src/evaluate.ts";

export type Sums = [count: number, sum: number, weighted: number, squares: number, min: number, max: number];

export function sums(v: readonly number[]): Sums {
  let s = 0, w = 0, q = 0, lo = Infinity, hi = -Infinity;
  v.forEach((x, i) => { s += x; w += x * (1 + i / v.length); q += x * x; lo = Math.min(lo, x); hi = Math.max(hi, x); });
  return [v.length, s, w, q, v.length ? lo : 0, v.length ? hi : 0];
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
      position: sums(m.world.flatMap((p) => p.positionM)), rotation: sums(m.world.flatMap((p) => p.rotation)),
      ...(m.jointLocal ? { jointPosition: sums(m.jointLocal.flat().flatMap((p) => p.positionM)), jointRotation: sums(m.jointLocal.flat().flatMap((p) => p.rotation)) } : {}),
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
