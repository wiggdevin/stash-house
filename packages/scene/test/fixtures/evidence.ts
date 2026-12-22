// Render evidence for tests: one observation per member per shot, at the middle of the shot, from the front.
import type { CheckEvidence, Observation, Rgb } from "../../src/check.ts";
import type { Snapshot } from "../../src/types.ts";

export function evidence(input: Snapshot, seen: { colors?: Record<string, Rgb>; text?: Record<string, string>; visible?: Record<string, number> }, view = "the front"): CheckEvidence {
  const observations: Observation[] = [];
  let start = 0;
  for (const shot of input.shots) {
    const at = { shotId: shot.id, timeS: start + shot.durationS / 2, view };
    for (const [memberId, value] of Object.entries(seen.colors ?? {})) observations.push({ ...at, memberId, kind: "color", value });
    for (const [memberId, value] of Object.entries(seen.text ?? {})) observations.push({ ...at, memberId, kind: "text", value });
    for (const [memberId, value] of Object.entries(seen.visible ?? {})) observations.push({ ...at, memberId, kind: "visibleFraction", value });
    start += shot.durationS;
  }
  return { revision: input.revision, observations };
}
