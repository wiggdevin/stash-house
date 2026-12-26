import type { MotionStudioSpec } from "@stash/schema";
import { TOLERANCE_MS } from "./energy";

/** The part of a piece that its video can speak for: the video's length, with the piece held at rest from `restMs`, as a visitor who does nothing sees it. */
export interface StatesCut { untilMs: number; restMs: number }
type Interaction = MotionStudioSpec["interactions"][number];
/** Everything set off by the visitor or the page. `plays` is a part of what plays by itself: a stretch from the very start is the piece itself, whatever sets it off, and so is the view that begins a piece with no load or loop. */
const timed = (spec: MotionStudioSpec) => {
  const at = new Map(spec.markers.map((m) => [m.id, m.t])), has = (...t: string[]) => spec.interactions.find((i) => t.includes(i.trigger)), begins = has("load", "loop") ?? has("inview");
  return spec.interactions.map((i: Interaction) => { const from = at.get(i.from)!, to = at.get(i.to)!; return { i, from, to, end: Math.max(from, to), plays: ["load", "loop", "scroll"].includes(i.trigger) || i === begins || (!i.owns && from === 0) }; });
};

/** Set when a piece outlasts its video, past the tolerance, and interaction states are the only reason: they start where the video has ended at the latest and fill the timeline to its end, and what plays by itself has ended by then too. A loop that ends sooner would go on in the video, so nothing is held at rest there. */
export function statesCut(spec: MotionStudioSpec, videoMs: number): StatesCut | null {
  const all = timed(spec), own = all.filter((x) => x.plays), states = all.filter((x) => !x.plays), late = videoMs + TOLERANCE_MS, first = (v: typeof all) => Math.min(...v.map((x) => x.from)), last = Math.max(...states.map((x) => x.end));
  if (spec.durationMs <= late || !states.length || last <= late || last < spec.durationMs - TOLERANCE_MS || own.some((x) => x.i.trigger === "loop" && x.end < videoMs - TOLERANCE_MS)) return null;
  const shared = states.filter((x) => !x.i.owns), restMs = own.length ? Math.max(...own.map((x) => x.end)) : first(shared.length ? shared : states);
  return restMs > late || first(states.filter((x) => x.end > restMs)) > late ? null : { untilMs: videoMs, restMs };
}

/** The spec without the moves that start once it is at rest, so that no part is said to move where only a state moves it. */
export const beforeStates = (spec: MotionStudioSpec, { restMs }: StatesCut): MotionStudioSpec => ({ ...spec, tracks: spec.tracks.flatMap((t) => {
  const keys = t.keys.filter((k, i) => !i || (t.keys[i - 1]!.t < restMs && ((k.ease !== "hold" && t.prop !== "text" && t.prop !== "order") || k.t < restMs))), first = JSON.stringify(keys[0]!.v);
  return keys.length === t.keys.length ? [t] : keys.some((k) => JSON.stringify(k.v) !== first) ? [{ ...t, keys } as typeof t] : [];
}) });

const MOST = 6;
/** What the score then says nothing about. States with parts of their own are named with what no frame shows (`uncheckedOf`). */
export function statesNote(spec: MotionStudioSpec, { untilMs, restMs }: StatesCut): string {
  const states = timed(spec).filter((x) => !x.plays && !x.i.owns), named = states.slice(0, MOST).map((x) => `${x.i.id} (${x.i.trigger}, ${Math.round(x.from)} to ${Math.round(x.to)} ms)`);
  return `Only the video's length was measured, 0 to ${Math.round(untilMs)} ms${restMs < untilMs ? `, with the piece at rest from ${Math.round(restMs)} ms` : ""}.${named.length ? ` The interaction states were not measured: ${named.join(", ")}${states.length > MOST ? ` and ${states.length - MOST} more` : ""}. Look at each of them.` : ""}`;
}
