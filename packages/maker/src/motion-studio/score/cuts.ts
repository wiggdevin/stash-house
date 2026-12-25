import { inTime, likenessAt, reusedDuring, SAME, type RegionTrace } from "./energy";
import type { ScoreMove } from "./manifest";

const LEAST = 0.1, REACH_MS = 201, STAY_MS = 300;
/** Sudden changes: frames that change more than both their neighbours. */
function spikes(v: RegionTrace): number[] { const c = v.change, out: number[] = []; for (let f = 1; f < c.length; f++) if (c[f]! >= LEAST && c[f]! >= (c[f - 1] ?? 0) && c[f]! > (c[f + 1] ?? 0)) out.push(f); return out; }

export type CutOutcome =
  | { status: "unmeasured" | "excluded"; why: string }
  | { status: "miss"; why: "does not change"; refMs: [number, number] }
  | { status: "pass" | "miss"; why: "" | "timing" | "looks" | "does not stay"; refMs: [number, number]; startOffMs: number; endOffMs: number; changeRatio: number; likeness: [number, number, number]; brokenAt?: number };

/** All cuts of one part at once. Each change in the render answers for one listed cut only, in order, so close cuts cannot borrow from each other. */
export function scoreCuts(ref: RegionTrace, got: RegionTrace, moves: readonly ScoreMove[]): CutOutcome[] {
  const mine = spikes(ref), used = new Set<number>(), at = moves.map((m) => { const f = mine.filter((k) => !used.has(k) && ref.times[k]! >= m.startMs - 1 && ref.times[k]! <= m.endMs + 1).sort((x, y) => ref.change[y]! - ref.change[x]!)[0]; if (f !== undefined) used.add(f); return f; });
  const rs = [...used].sort((a, b) => a - b), gs = spikes(got), pair = new Map<number, number>();
  // Cheapest pairing that keeps the order. Leaving a cut without a partner costs as much as the furthest partner allowed.
  const cost = (r: number, g: number) => { const d = Math.abs(got.times[g]! - ref.times[r]!), k = got.change[g]! / ref.change[r]!; return d > REACH_MS ? Infinity : d + (k < 0.25 ? 100 : 0); };
  const best = Array.from({ length: rs.length + 1 }, () => new Float64Array(gs.length + 1)); for (let i = 1; i <= rs.length; i++) best[i]![0] = i * REACH_MS;
  for (let i = 1; i <= rs.length; i++) for (let j = 1; j <= gs.length; j++) best[i]![j] = Math.min(best[i - 1]![j]! + REACH_MS, best[i]![j - 1]!, best[i - 1]![j - 1]! + cost(rs[i - 1]!, gs[j - 1]!));
  for (let i = rs.length, j = gs.length; i > 0 && j > 0; ) { if (best[i]![j] === best[i]![j - 1]) j--; else if (best[i]![j] === best[i - 1]![j]! + REACH_MS) i--; else { pair.set(rs[i - 1]!, gs[j - 1]!); i--; j--; } }
  return moves.map((m, n): CutOutcome => {
    const reused = [ref, got].map((v) => reusedDuring(v, m.startMs, m.endMs)); if (reused.includes("all")) return { status: "excluded", why: "this region is filled with pixels reused from the reference" }; if (reused.includes("some")) return { status: "unmeasured", why: "pixels reused from the reference cover this region for part of the move" };
    const r = at[n];
    if (r === undefined) { const near = [...mine].sort((x, y) => Math.abs(ref.times[x]! - m.startMs) - Math.abs(ref.times[y]! - m.startMs))[0]; return { status: "unmeasured", why: `the reference does not change here between ${Math.round(m.startMs)} and ${Math.round(m.endMs)} ms, so the manifest is wrong for this cut${near === undefined ? "" : `; the nearest change is at ${Math.round(ref.times[near]!)} ms`}` }; }
    const t = ref.times[r]!, g = pair.get(r), refMs: [number, number] = [t, t]; if (g === undefined) return { status: "miss", why: "does not change", refMs };
    // A cut has to stay cut: the new picture is checked until the reference changes again.
    let stay = 1, brokenAt: number | undefined; for (let f = r + 1; f < ref.times.length && ref.times[f]! <= t + STAY_MS && ref.change[f]! < LEAST; f++) { const v = likenessAt(ref, got, ref.times[f]!); if (v < stay) stay = v; if (v < SAME) { brokenAt = ref.times[f]!; break; } }
    const off = got.times[g]! - t, likeness: [number, number, number] = [likenessAt(ref, got, ref.times[r - 1]!), likenessAt(ref, got, t), stay], looks = Math.min(likeness[0], likeness[1]) >= SAME, why = !inTime(off) ? "timing" : !looks ? "looks" : stay < SAME ? "does not stay" : "";
    return { status: why ? "miss" : "pass", why, refMs, startOffMs: off, endOffMs: off, changeRatio: got.change[g]! / ref.change[r]!, likeness, ...(brokenAt === undefined ? {} : { brokenAt }) };
  });
}
