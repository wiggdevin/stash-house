// Interpolation: positions by monotone cubic (Fritsch-Carlson) with zero velocity at both ends of a run, so a move
// never overshoots its keys; rotations by slerp. A run is an ordered list of keyed poses with strictly increasing times.
import { slerp } from "./math.ts";
import type { Pose, Vec3 } from "./types.ts";

export type Run = readonly { at: number; pose: Pose }[];

function tangents(xs: readonly number[], ys: readonly number[]): number[] {
  const n = xs.length;
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1]! - ys[i]!) / (xs[i + 1]! - xs[i]!));
  const m = new Array<number>(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const a = d[i - 1]!, b = d[i]!;
    if (a * b <= 0) { m[i] = 0; continue; }
    // Fritsch-Butland harmonic weighting keeps each segment monotone.
    const h0 = xs[i]! - xs[i - 1]!, h1 = xs[i + 1]! - xs[i]!;
    const w1 = 2 * h1 + h0, w2 = h1 + 2 * h0;
    m[i] = (w1 + w2) / (w1 / a + w2 / b);
  }
  return m; // ends stay 0: zero velocity at the start and end of a run
}

export function sampleRun(run: Run, u: number): Pose {
  const n = run.length;
  if (n === 0) throw new Error("empty run");
  if (n === 1 || u <= run[0]!.at) return run[0]!.pose;
  if (u >= run[n - 1]!.at) return run[n - 1]!.pose;
  let i = 0;
  while (i < n - 2 && u >= run[i + 1]!.at) i++;
  const a = run[i]!, b = run[i + 1]!;
  const h = b.at - a.at, s = (u - a.at) / h;
  const xs = run.map((k) => k.at);
  const pos = [0, 1, 2].map((c) => {
    const ys = run.map((k) => k.pose.positionM[c]!);
    const m = tangents(xs, ys);
    const s2 = s * s, s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * ys[i]! + (s3 - 2 * s2 + s) * h * m[i]! + (-2 * s3 + 3 * s2) * ys[i + 1]! + (s3 - s2) * h * m[i + 1]!;
  }) as unknown as Vec3;
  return { positionM: pos, rotation: slerp(a.pose.rotation, b.pose.rotation, s) };
}
