/** Run from the repo root with pnpm --filter @stash/agent exec tsx ../maker/test/motion-samples.ts */
import { EASES, MOTION_DEFAULTS, MOTION_LIMITS, MOTION_PRESETS, poseAt, presetSteps, type AnimStep, type EaseName } from "@stash/schema";
import { frameCount } from "../src/motion/sequence";

export function measure(steps: readonly AnimStep[], fps: 24 | 30, durationS: number = MOTION_DEFAULTS.durationS) {
  // Match renderSequence: milliseconds, last sample strictly before the end of the frame.
  const poses = Array.from({ length: frameCount(durationS, fps) }, (_, i) => poseAt(steps, Math.round(i / fps * 1000) / 1000));
  return [...new Set(steps.map((s) => s.prop))].map((prop) => {
    const travel = poses.slice(1).map((p, i) => p[prop] - poses[i]![prop]);
    const changes = travel.map((d, i) => Math.abs(d - (travel[i - 1] ?? 0)));
    return {
      prop,
      travel,
      first: travel[0]!,
      peak: Math.max(...changes),
      excludingStart: Math.max(...changes.slice(1)),
      reversal: travel.some((d) => d > 0) && travel.some((d) => d < 0),
      late: steps.filter((s) => s.prop === prop && s.t + s.dur > durationS),
    };
  });
}

if (import.meta.main) {
  console.log("# Motion samples\n\nFive seconds, first layer, export times rounded to milliseconds. Units are pixels or ratios per frame. Peaks measure absolute changes in travel per frame.\n");
  console.log("| Preset | fps | Value | Curve | First | Peak | Peak excluding start | Reversal | Late steps |");
  console.log("|---|---:|---|---|---:|---:|---:|---|---:|");
  for (const fps of MOTION_LIMITS.fps) {
    function report(name: string, steps: AnimStep[]) {
      for (const m of measure(steps, fps)) {
        const curve = steps.find((s) => s.prop === m.prop)!.ease;
        const values = [m.first, m.peak, m.excludingStart].map((v) => v.toFixed(3));
        console.log("|", [name, fps, m.prop, curve, ...values, m.reversal ? "yes" : "no", m.late.length].join(" | "), "|");
      }
    }
    for (const preset of MOTION_PRESETS) report(preset, presetSteps(preset));
    const slide = presetSteps("slide-in-left").find((s) => s.prop === "x")!;
    for (const ease of Object.keys(EASES) as EaseName[]) report("Slide comparison", [{ ...slide, ease }]);
  }
}
