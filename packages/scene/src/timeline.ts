// One clock: the timeline is derived from the ordered shot snapshot. Beats are consecutive and never overlap; every beat
// owns [start, end) except the last, which also owns its end. A storyboard fade stays film metadata and plays as a cut.
import { EXTERNAL_IDS, LIMITS } from "./schema.ts";
import type { Beat, Id, SceneV1, ShotInput } from "./types.ts";

export const FPS = 24;

/** Ticks a second: a thousand to a frame. The show's clock counts in whole ticks, so every instant is one integer. */
export const TICK_RATE = 24_000;
export const TICKS_PER_FRAME = TICK_RATE / FPS;

/**
 * The tick a show time falls in: the one rounding from seconds to the clock. Every instant (a cut, a key, a span's
 * edge, a STEP key, a loop's end, a sample) is a whole tick, worked out once from what was authored, and every part
 * that asks whether a jump has happened yet (the evaluator, the jump list, the export's samples, clip intake and the
 * read-back) compares those integers exactly, with no tolerance. Two instants in one tick are one: an event shorter than
 * a tick (1/24,000 s, a thousandth of a frame) may collapse.
 */
export const tickOf = (t: number): number => Math.round(t * TICK_RATE);
/** The tick of a beat's local time u: its start tick plus u of its ticks, so neighbouring beats share their edge. */
export const tickIn = (b: { startTick: number; endTick: number }, u: number): number => b.startTick + Math.round(u * (b.endTick - b.startTick));
/**
 * Whether the instant at tick `a` has happened at tick `t`. "in" is the instant itself, so an instant is reached at its
 * own tick; "out" is the limit from just before, so it is reached only after.
 */
export const passed = (a: number, t: number, side: "in" | "out"): boolean => a < t || (a === t && side === "in");

export type TimelineBeat = {
  index: number;
  shotId: Id;
  title: string;
  startS: number;
  endS: number;
  /** The beat's edges on the show's clock (see tickOf): a beat owns [startTick, endTick), the last also its end. */
  startTick: number;
  endTick: number;
  durationS: number;
  /** null for a blank shot: it inherits the previous end pose and is flagged for missing intent. */
  beat: Beat | null;
};

export type Timeline = {
  beats: readonly TimelineBeat[];
  totalS: number;
  totalTick: number;
  /** Beats stored in the scene whose shot is not in the snapshot (deleted shots, kept for undo). */
  orphans: readonly Id[];
  /** Shots that use a fade; reported so the page can say AR plays them as cuts. */
  fades: readonly Id[];
};

export type TimelineResult = { ok: true; timeline: Timeline } | { ok: false; errors: string[] };

export function buildTimeline(scene: SceneV1, shots: readonly ShotInput[]): TimelineResult {
  const errors: string[] = [];
  if (shots.length === 0) errors.push("the storyboard has no shots yet, so the stage has nothing to play");
  if (shots.length > LIMITS.shots) errors.push(`${shots.length} shots is over the ${LIMITS.shots} shot limit`);
  const seen = new Set<string>();
  for (const s of shots) {
    if (seen.has(s.id)) errors.push(`shot "${s.id}" appears twice`);
    seen.add(s.id);
    if (!Number.isFinite(s.durationS) || s.durationS < EXTERNAL_IDS.shotMinS || s.durationS > EXTERNAL_IDS.shotMaxS) errors.push(`shot "${s.id}" needs a duration between ${EXTERNAL_IDS.shotMinS} and ${EXTERNAL_IDS.shotMaxS} seconds`);
  }
  const total = shots.reduce((a, s) => a + (Number.isFinite(s.durationS) ? s.durationS : 0), 0);
  if (total > LIMITS.totalSeconds + 1e-9) errors.push(`the shots add up to ${total.toFixed(2)} s, over the ${LIMITS.totalSeconds} s limit`);
  if (errors.length) return { ok: false, errors };
  let t = 0;
  const beats: TimelineBeat[] = shots.map((s, index) => {
    const b: TimelineBeat = { index, shotId: s.id, title: s.title.trim() || `Shot ${index + 1}`, startS: t, endS: t + s.durationS, startTick: tickOf(t), endTick: tickOf(t + s.durationS), durationS: s.durationS, beat: Object.prototype.hasOwnProperty.call(scene.beats, s.id) ? scene.beats[s.id]! : null };
    t += s.durationS;
    return b;
  });
  const orphans = Object.keys(scene.beats).filter((id) => !seen.has(id)).sort();
  return { ok: true, timeline: { beats, totalS: t, totalTick: tickOf(t), orphans, fades: shots.filter((s) => s.transition === "fade").map((s) => s.id) } };
}

/**
 * Which beat owns time t, and the local time inside it, on the show's clock: t is taken to its tick, and u is that
 * tick's place in the beat, so every instant in one tick is the same u. Times outside the show clamp to its ends.
 */
export function locate(tl: Timeline, t: number): { index: number; u: number; tick: number } {
  const n = tl.beats.length;
  if (n === 0) throw new Error("the timeline has no shots");
  const tick = Math.min(Math.max(tickOf(t), 0), tl.totalTick);
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tl.beats[mid]!.startTick <= tick) lo = mid; else hi = mid - 1;
  }
  const b = tl.beats[lo]!;
  return { index: lo, u: Math.min(1, (tick - b.startTick) / (b.endTick - b.startTick)), tick };
}

/**
 * Whether a span of a beat's local time owns the instant at tick t: half-open, [from, to), so its end belongs to
 * whatever comes next. The last instant of a shot is closed; `locate` gives u = 1 only at the end of the show, which
 * nothing follows. A span shorter than one tick collapses onto its first tick and owns that one instant, so a brief
 * requirement is still checked there rather than nowhere. Every check uses this one rule, on ticks.
 */
export function spanOwns(b: { startTick: number; endTick: number }, s: { from: number; to: number }, t: number): boolean {
  const a = tickIn(b, s.from), z = tickIn(b, s.to);
  return (a <= t && t < z) || (a === z && t === a) || (t === b.endTick && s.to === 1);
}

/** The ticks the package samples at with nothing jumping: each whole frame before the end, then the end itself. */
export function frameTicks(totalTick: number): number[] {
  const out: number[] = [];
  for (let k = 0; k * TICKS_PER_FRAME < totalTick; k++) out.push(k * TICKS_PER_FRAME);
  out.push(totalTick);
  return out;
}

/** Bake sample times: k/24 for every whole frame before the end, then the end itself as an explicit final sample. */
export function sampleTimes(totalS: number): number[] {
  return frameTicks(tickOf(totalS)).map((k) => k / TICK_RATE);
}
