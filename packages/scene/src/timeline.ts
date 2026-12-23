// One clock: the timeline is derived from the ordered shot snapshot. Beats are consecutive and never overlap; every beat
// owns [start, end) except the last, which also owns its end. A storyboard fade stays film metadata and plays as a cut.
import { quantizeUnit } from "./hash.ts";
import { EXTERNAL_IDS, LIMITS } from "./schema.ts";
import type { Beat, Id, SceneV1, ShotInput } from "./types.ts";

export const FPS = 24;

/**
 * The one tolerance of the show's clock, in seconds. An instant this close to a whole frame is that frame, and two
 * instants this close are one. Every part that asks whether a jump (a cut, a key, a span's edge, a STEP key, a loop's
 * end) has happened yet asks it here: the evaluator, the export plan that writes each jump's two sides, clip intake and
 * the read-back. Authored instants sit on a 1e-6 grid of a shot's local time, up to 7.5e-6 s off in the longest shot,
 * and a file's key times are 32-bit floats, a few microseconds off over a show: well inside it. A tenth of a
 * millisecond is a 400th of a frame.
 */
export const INSTANT_S = 1e-4;

/** The canonical time of an instant: the whole frame it is within INSTANT_S of, else itself. */
export function instantOf(t: number): number {
  const f = Math.round(t * FPS);
  return Math.abs(t - f / FPS) <= INSTANT_S ? f / FPS : t;
}

/** Whether two instants are one: their canonical times are within INSTANT_S. */
export const sameInstant = (a: number, b: number): boolean => Math.abs(instantOf(a) - instantOf(b)) <= INSTANT_S;

/**
 * Whether the instant `a` has happened by show time `t`. "in" is the instant itself, so an instant is reached at its
 * own time; "out" is the limit from just before, so it is reached only after.
 */
export const reached = (a: number, t: number, side: "in" | "out"): boolean =>
  sameInstant(a, t) ? side === "in" : instantOf(a) < instantOf(t);

/** The whole frame an instant is (see instantOf), or null when it falls between frames. */
export function frameOfInstant(t: number): number | null {
  const f = Math.round(t * FPS);
  return Math.abs(t - f / FPS) <= INSTANT_S ? f : null;
}

export type TimelineBeat = {
  index: number;
  shotId: Id;
  title: string;
  startS: number;
  endS: number;
  durationS: number;
  /** null for a blank shot: it inherits the previous end pose and is flagged for missing intent. */
  beat: Beat | null;
};

export type Timeline = {
  beats: readonly TimelineBeat[];
  totalS: number;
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
    const b: TimelineBeat = { index, shotId: s.id, title: s.title.trim() || `Shot ${index + 1}`, startS: t, endS: t + s.durationS, durationS: s.durationS, beat: Object.prototype.hasOwnProperty.call(scene.beats, s.id) ? scene.beats[s.id]! : null };
    t += s.durationS;
    return b;
  });
  const orphans = Object.keys(scene.beats).filter((id) => !seen.has(id)).sort();
  return { ok: true, timeline: { beats, totalS: t, orphans, fades: shots.filter((s) => s.transition === "fade").map((s) => s.id) } };
}

/** Which beat owns time t, and the local time inside it. Times outside the show clamp to its ends. */
export function locate(tl: Timeline, t: number): { index: number; u: number } {
  const n = tl.beats.length;
  if (n === 0) throw new Error("the timeline has no shots");
  const tc = Math.min(Math.max(t, 0), tl.totalS);
  // A shot starts at the instant of its start (see reached): a time that is one instant with a cut is after it.
  let lo = 0, hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (reached(tl.beats[mid]!.startS, tc, "in")) lo = mid; else hi = mid - 1;
  }
  const b = tl.beats[lo]!;
  if (sameInstant(b.startS, tc)) return { index: lo, u: 0 };
  if (sameInstant(b.endS, tc)) return { index: lo, u: 1 };
  // Snap to the authored 1e-6 grid so a time computed as start + u * duration lands on the authored key, not beside it.
  const u = quantizeUnit((tc - b.startS) / b.durationS);
  if (u >= 1 && lo < n - 1) return { index: lo + 1, u: 0 };
  return { index: lo, u: Math.min(1, Math.max(0, u)) };
}

/**
 * Whether a span of a shot's local time owns the instant u: half-open, [from, to), so its end belongs to whatever comes
 * next. The last instant of a shot is closed; `locate` gives u = 1 only at the end of the show, which nothing follows.
 * The evaluator and every check use this one rule, on local times from `locate`.
 */
export const spanOwns = (s: { from: number; to: number }, u: number): boolean => (s.from <= u && u < s.to) || (u === 1 && s.to === 1);

/** Bake sample times: k/24 for every whole frame before the end, then the end itself as an explicit final sample. */
export function sampleTimes(totalS: number): number[] {
  const k = Math.ceil(totalS * FPS - 1e-6);
  const times: number[] = [];
  for (let i = 0; i < k; i++) times.push(i / FPS);
  times.push(totalS);
  return times;
}
