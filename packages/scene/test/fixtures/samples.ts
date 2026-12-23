// The package's sample table seen from tests: plan.baked has one entry per sample (frames, the end and both sides of
// every jump), not one per frame, so a test finds a frame's entry by its time code.
import type { ExportPlan } from "../../src/export/index.ts";
import { TICK_RATE } from "../../src/timeline.ts";

/** The index into plan.baked of the sample written at this time code. */
export function sampleAt(plan: ExportPlan, code: number): number {
  const k = plan.samples.findIndex((x) => x.code === code);
  if (k < 0) throw new Error(`the plan has no sample at time code ${code}`);
  return k;
}

/** The show time of the sample written at this time code. */
export const timeAtCode = (plan: ExportPlan, code: number): number => plan.samples[sampleAt(plan, code)]!.tick / TICK_RATE;

/** The last time code of the package (the show's end). */
export const lastCode = (plan: ExportPlan): number => plan.samples.at(-1)!.code;

/**
 * The same plan with only whole frames and the end: what an exporter that ignores jumps would write. Every list of the
 * bake that runs per sample is cut down to those samples.
 */
export function framesOnly(plan: ExportPlan): ExportPlan {
  const n = plan.samples.length, keep = plan.samples.map((x, i) => (x.tick % 1000 === 0 || i === n - 1 ? i : -1)).filter((i) => i >= 0);
  const cut = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.isArray(v) && v.length === n ? keep.map((i) => v[i]) : v]));
  const baked = { ...cut(plan.baked as never), members: Object.fromEntries(Object.entries(plan.baked.members).map(([id, m]) => [id, cut(m as never)])) } as unknown as ExportPlan["baked"];
  const samples = keep.map((i) => plan.samples[i]!);
  return { ...plan, samples, baked, data: { ...plan.data, frames: samples.length, codes: samples.map((x) => x.code) } };
}
