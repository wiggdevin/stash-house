import type { MotionStudioSpec } from "@stash/schema";
import { TOLERANCE_MS } from "./energy";

/** The part of a piece that its video can speak for: the video's length, with the piece held at rest from `restMs`, as a visitor who does nothing sees it. */
export interface StatesCut { untilMs: number; restMs: number }
type Interaction = MotionStudioSpec["interactions"][number];
/** A part of what plays by itself. A stretch from the very start is the piece itself, whatever sets it off. */
const plays = (i: Interaction, from: number) => ["load", "loop", "scroll"].includes(i.trigger) || (!i.owns && from === 0);
const timed = (spec: MotionStudioSpec) => { const at = new Map(spec.markers.map((m) => [m.id, m.t])); return spec.interactions.map((i) => ({ i, from: at.get(i.from)!, to: at.get(i.to)! })); };

/** Set when a piece outlasts its video, past the tolerance, and interaction states are the only reason: they start where the video has ended at the latest, and what plays by itself has ended by then too. */
export function statesCut(spec: MotionStudioSpec, videoMs: number): StatesCut | null {
  const all = timed(spec), own = all.filter((x) => plays(x.i, x.from)), states = all.filter((x) => !own.includes(x)), first = (v: typeof all) => Math.min(...v.map((x) => x.from));
  if (spec.durationMs <= videoMs + TOLERANCE_MS || !states.length || first(states) > videoMs + TOLERANCE_MS) return null;
  const shared = states.filter((x) => !x.i.owns), restMs = own.length ? Math.max(...own.map((x) => x.to)) : first(shared.length ? shared : states);
  return restMs > videoMs + TOLERANCE_MS ? null : { untilMs: videoMs, restMs };
}

/** The spec without the moves that start once it is at rest, so that no part is said to move where only a state moves it. */
export const beforeStates = (spec: MotionStudioSpec, { restMs }: StatesCut): MotionStudioSpec => ({ ...spec, tracks: spec.tracks.flatMap((t) => {
  const keys = t.keys.filter((k, i) => !i || (t.keys[i - 1]!.t < restMs && (k.ease !== "hold" || k.t < restMs))), first = JSON.stringify(keys[0]!.v);
  return keys.length === t.keys.length ? [t] : keys.some((k) => JSON.stringify(k.v) !== first) ? [{ ...t, keys } as typeof t] : [];
}) });

const MOST = 6;
/** What the score then says nothing about. */
export function statesNote(spec: MotionStudioSpec, { untilMs, restMs }: StatesCut): string {
  const states = timed(spec).filter((x) => !plays(x.i, x.from)), named = states.slice(0, MOST).map((x) => `${x.i.id} (${x.i.trigger}, ${Math.round(x.from)} to ${Math.round(x.to)} ms)`);
  return `Only the video's length was measured, 0 to ${Math.round(untilMs)} ms${restMs < untilMs ? `, with the piece at rest from ${Math.round(restMs)} ms` : ""}. The interaction states were not measured: ${named.join(", ")}${states.length > MOST ? ` and ${states.length - MOST} more` : ""}. Look at each of them.`;
}
