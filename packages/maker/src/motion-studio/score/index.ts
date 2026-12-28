import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capturePartBoxes, exportMp4, frameTimes, type CaptureOptions, type PageSource } from "../frames";
import { oneDeadline, type DecodeOptions } from "../measure/decode";
import type { Measurement } from "../measure/types";
import { partKey, ScoreManifestSchema } from "./manifest";
import { keepApart, scoreRun, type ScoreGap, type ScoreInput, type ScoreResult } from "./run";

export * from "./manifest";
export * from "./energy";
export * from "./boxes";
export { ssim } from "./ssim";
export { instructionFor } from "./words";
export { checkMotionKept, compareMotion, type Anchor, type KeptInput, type KeptPart, type MotionKept } from "./kept";
export { PLAN_LIMITS, scorePlan, type LeftOut, type ScorePlan } from "./plan";
export { scoreSpec, specPage, type PartPair, type ScoreSpecInput, type ScoreSpecOptions, type SpecScore } from "./spec";
export { specMotionKept, type SpecKept, type SpecKeptInput } from "./kept-spec";
export type { FoundBy } from "./partners";
export type { MotionTally, ScoreSummary, UnreadCheck } from "./summary";
export type { Area, AreaKind } from "./residual";
export type { RowStatus, ScoreArea, ScoreGap, ScoreInput, ScoreResult, ScoreRow, ScoreVerdict } from "./run";

/** Scores a finished render against its reference. Anything wrong anywhere in the frame is a miss, and anything that could not be checked keeps the verdict from passing. */
export const scoreVideos = (input: ScoreInput, opts: DecodeOptions = {}): Promise<ScoreResult> => scoreRun(input, null, oneDeadline(opts));

/** What a measurement left open, in the form the score takes. */
export const gapsOf = (m: Measurement): ScoreGap[] => m.shots.flatMap((s) => s.unmeasured);

export interface ScorePageInput extends Omit<ScoreInput, "render" | "boxes"> {
  render: { page: PageSource; width: number; height: number; fps: number; /** Page part ids by part key, where they differ from the part's name. */ partIds?: Record<string, string> };
  boxes?: Pick<NonNullable<ScoreInput["boxes"]>, "reference">;
  /** Keeps the scored MP4 here. Absolute. */
  out?: string;
}
/** Renders a page and scores that render. Its boxes come from the same page in the same call, so they cannot belong to another render. */
export async function scorePage(input: ScorePageInput, options: DecodeOptions & Omit<CaptureOptions, "signal" | "timeoutMs"> = {}): Promise<ScoreResult> {
  const opts = oneDeadline(options), { page, partIds, ...size } = input.render, manifest = ScoreManifestSchema.parse(input.manifest), left = () => ({ ...opts, timeoutMs: Math.max(1, opts.until - Date.now()) });
  const dir = input.out ? await keepApart(input.reference, input.out) : await mkdtemp(join(tmpdir(), "motion-score-")), out = input.out ?? join(dir!, "render.mp4");
  try {
    const made = await exportMp4(page, { ...size, out }, left()), wanted = input.shots && manifest.shots?.filter((s) => input.shots!.includes(s.id));
    const boxed = manifest.parts.filter((p) => p.method === "box" && p.kind !== "footage" && input.boxes?.reference[partKey(p)]?.length && (!wanted || p.shot === undefined || wanted.some((s) => s.id === p.shot))), ids = boxed.map((p) => partIds?.[partKey(p)] ?? p.name);
    const times = frameTimes(made.durationMs, size.fps).filter((t) => !wanted || wanted.some((s) => t >= s.startMs - 100 && t <= s.endMs + 100)), taken = boxed.length ? await capturePartBoxes(page, { width: size.width, height: size.height, parts: [...new Set(ids)], times }, left()) : null;
    const { out: _, ...rest } = input;
    return await scoreRun({ ...rest, manifest, render: out }, Object.fromEntries(boxed.map((p, i) => [partKey(p), taken!.boxes[ids[i]!]!])), opts);
  } finally { if (dir) await rm(dir, { recursive: true, force: true }); }
}
