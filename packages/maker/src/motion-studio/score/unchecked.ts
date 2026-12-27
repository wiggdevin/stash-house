import type { MotionStudioSpec } from "@stash/schema";
import { compileMotion, memberCounts } from "../compile";
import type { MotionMarkup } from "../markup";
import { planMotion } from "../runtime";
import { TOLERANCE_MS } from "./energy";
import { wholeOf, type SpecTree } from "./names";
import type { ScoreRow } from "./run";

const WORDS = "Wording is not checked by measuring: a wrong word can be missed, and a wrong letter or digit mostly is. Read every word in both videos.";
/** Parts that are named at most, the longest move first. */
const MOST = 6, /** Less than this share of all that a value changes by is an overshoot or a settling, and not a move by itself. */ WOBBLE = 0.1, COLOURS: ReadonlySet<string> = new Set(["color", "background", "borderColor"]);

/** What no measuring says anything about, also when everything that was measured is right. For the eye, and never a reason against a match. */
export function uncheckedOf(spec: MotionStudioSpec, markup: MotionMarkup, tree: SpecTree, rows: readonly ScoreRow[]): string[] {
  const timed = rows.flatMap((r) => { const part = /^[\w.-]+(?=$|: |, piece )/.exec(r.part)?.[0]; return r.what && part !== undefined && (r.status === "pass" || r.status === "miss") ? [{ part: wholeOf(part), from: r.listedMs[0], to: r.listedMs[1] }] : []; });
  const loose = new Map<string, { from: number; to: number }>(), own = new Set(spec.interactions.flatMap((i) => i.owns ?? []));
  for (const [id, props] of Object.entries(planMotion(compileMotion(spec, markup), memberCounts(spec, markup)))) {
    if (own.has(id) || own.has(wholeOf(id))) continue;
    const part = wholeOf(id), near = timed.filter((r) => r.part === part || tree.holders(r.part).includes(part));
    for (const [prop, lists] of Object.entries(props)) if (!COLOURS.has(prop)) for (const { keys, delay } of lists) {
      const v = keys.map((k) => k.v), range = Math.max(...v.map(Number)) - Math.min(...v.map(Number)), steps: { from: number; to: number; by: number; small: boolean }[] = [], spans: { from: number; to: number }[] = [];
      // Small steps that follow each other one way are one move.
      keys.forEach((k, i) => { const was = keys[i - 1]; if (!was || was.v === k.v) return; const by = Number(k.v) - Number(was.v), small = Math.abs(by) < WOBBLE * range, to = k.t + delay, from = k.ease === "hold" || typeof k.v === "string" ? to : was.t + delay, last = steps.at(-1); if (small && last?.small && by * last.by > 0) { last.to = to; last.by += by; } else steps.push({ from, to, by, small }); });
      for (const { from, to, by } of steps) { if (Math.abs(by) < WOBBLE * range) continue; const last = spans.at(-1); if (last && from <= last.to) last.to = to; else spans.push({ from, to }); }
      // A move that was timed speaks for what else changes there for most of that time.
      for (const { from, to } of spans) if (!near.some((r) => Math.min(to, r.to + TOLERANCE_MS) - Math.max(from, r.from - TOLERANCE_MS) >= (to - from) / 2)) { const own = loose.get(part); if (own) { own.from = Math.min(own.from, from); own.to = Math.max(own.to, to); } else loose.set(part, { from, to }); }
    }
  }
  const all = [...loose].sort(([, a], [, b]) => b.to - b.from - a.to + a.from), named = all.slice(0, MOST).map(([part, s]) => `${part} (${Math.round(s.from)} to ${Math.round(s.to)} ms)`);
  // Writing may also be inside a picture.
  const states = own.size ? [`Interactive states are not checked by measuring, and no frame of the timeline shows them: ${[...own].slice(0, MOST).join(", ")}${own.size > MOST ? ` and ${own.size - MOST} more parts` : ""}. They are shown at rest.`] : [];
  return [...states, ...(tree.parts.some(tree.text) || spec.slots.some((s) => s.kind === "image" || s.kind === "video") ? [WORDS] : []), ...(all.length ? [`Not timed, as they are too small or too short: moves of ${named.join(", ")}${all.length > MOST ? ` and ${all.length - MOST} more parts` : ""}. They can come early or late without being told. Compare them frame by frame.`] : [])];
}
