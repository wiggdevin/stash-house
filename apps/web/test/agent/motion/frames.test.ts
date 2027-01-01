// @vitest-environment node
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveFfmpeg } from "@stash/maker/clip";
import { frameReader, readFrame, readFrames } from "@/agent-server/motion/frames";
import { withMotionJob } from "@/agent-server/motion/jobs";
import { motionGlobals } from "@/agent-server/motion/state";
import { openVideo, streamFrames } from "../../../../../packages/maker/src/motion-studio/measure/decode";
import { removeTemps, temp, tempStores } from "./kit";

tempStores("motion-frames");
afterEach(() => { removeTemps(); const { jobs } = motionGlobals(); jobs.heavy.active = 0; jobs.heavy.waiting.clear(); jobs.interactive.active = 0; jobs.interactive.waiting.clear(); });
const COLOUR = [253, 46, 0], W = 160, H = 90, unnamed = "setparams=colorspace=unknown:color_primaries=unknown:color_trc=unknown";
/** A clip of one flat colour, encoded with `matrix`, which its file names or not. */
function flat(matrix: "bt709" | "bt601", named: boolean): string {
  const file = join(temp(), "flat.mp4"), rgb = Buffer.concat(Array.from({ length: W * H }, () => Buffer.from(COLOUR)));
  execFileSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", "10", "-i", "pipe:0", "-vf", `scale=out_color_matrix=${matrix}:out_range=tv,format=yuv420p${named ? "" : `,${unnamed}`}`,
    "-c:v", "libx264", "-crf", "4", ...(named ? ["-colorspace", matrix === "bt709" ? "bt709" : "smpte170m"] : []), file], { input: Buffer.concat([rgb, rgb]) });
  return file;
}
it.skipIf(!resolveFfmpeg()).each([["bt709", false], ["bt709", true], ["bt601", true]] as const)("reads the colours of a %s clip as they are (named in the file: %s), as the measuring code does", async (matrix, named) => {
  const file = flat(matrix, named), source = { file, width: W, height: H, durationMs: 200, fps: 10 }, middle = (W * (H / 2) + W / 2) * 3;
  const seen = [...(await readFrame(await frameReader(file), file, source, 0, W, H, AbortSignal.timeout(10_000))).pixels.subarray(middle, middle + 3)];
  const video = await openVideo(file); let measured: number[] = [];
  for await (const f of streamFrames(video, { width: W, height: H, pix: "rgb24" })) { measured = [...f.data.subarray(middle, middle + 3)]; break; }
  expect(video.matrixTagged).toBe(named);
  for (const got of [seen, measured]) got.forEach((v, i) => expect(Math.abs(v - COLOUR[i]!), String(got)).toBeLessThanOrEqual(4));
});

it.skipIf(!resolveFfmpeg())("batches readFrames in parallel, preserves order, deduplicates shared target frames, and supports onFrame transform", async () => {
  const file = flat("bt709", true), source = { file, width: W, height: H, durationMs: 200, fps: 10 };
  const got = await readFrames(await frameReader(file), file, source, [0, 10, 100, 110, 0], W, H, AbortSignal.timeout(10_000));
  expect(got.map((f) => f.frame)).toEqual([0, 0, 1, 1, 0]);
  expect(Buffer.compare(got[0]!.pixels, got[1]!.pixels)).toBe(0);
  expect(Buffer.compare(got[2]!.pixels, got[3]!.pixels)).toBe(0);
  let calls = 0;
  const mapped = await readFrames(await frameReader(file), file, source, [0, 10, 100, 0], W, H, AbortSignal.timeout(10_000), (f) => { calls++; return { frame: f.frame, first: f.pixels[0]! }; });
  expect(calls).toBe(2);
  expect(mapped.map((m) => m.frame)).toEqual([0, 0, 1, 0]);
});

it("drops a waiter cancelled during prepare() without leaking it in the queue, and upgrades a legacy jobs singleton", async () => {
  const KEY = Symbol.for("stash.motion-layer"), g = globalThis as Record<symbol, { jobs: Record<string, unknown> }>;
  const saved = g[KEY]!.jobs, oldWaiting = new Set<() => void>();
  g[KEY]!.jobs = { busy: true, waiting: oldWaiting, live: new Set(), kill: new Set() };
  try {
    const upgraded = motionGlobals().jobs;
    expect([upgraded.heavy.active, upgraded.interactive.active, upgraded.waiting === oldWaiting]).toEqual([1, 0, true]);
  } finally {
    g[KEY]!.jobs = saved;
  }
  const { jobs } = motionGlobals();
  jobs.heavy.active = 1;
  const ac = new AbortController();
  await expect(withMotionJob(ac.signal, () => {}, () => { ac.abort(); }, async () => 1)).rejects.toMatchObject({ reason: "cancelled" });
  expect(jobs.heavy.waiting.size).toBe(0);
});

it("runs interactive jobs independently when heavy is busy and full, with concurrency 2", async () => {
  const { jobs } = motionGlobals();
  jobs.busy = true;
  for (let i = 0; i < 6; i++) jobs.waiting.add(() => {});
  let peak = 0, inside = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const runOne = () => withMotionJob(new AbortController().signal, () => {}, () => {}, async () => {
    inside++; peak = Math.max(peak, inside);
    if (inside < 2) await gate; else release();
    return inside;
  }, "interactive");
  const both = await Promise.all([runOne(), runOne()]);
  expect(peak).toBe(2);
  expect(both).toHaveLength(2);
  expect([jobs.interactive.active, jobs.heavy.active, jobs.heavy.waiting.size]).toEqual([0, 1, 6]);
});
