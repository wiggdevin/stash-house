import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { CLIP_LIMITS } from "@stash/schema";
import { resolveFfmpeg } from "../../clip/run";
import { encodeSequence, evenSize } from "../../motion/encode";
import { frameFile } from "../../motion/sequence";
import { openVideo, type VideoBins } from "../measure/decode";
import { CaptureError, frameCount, frameTimes, withMotionPage, type CaptureOptions, type PageSource } from "./page";

export { CAPTURE_ARGS, CaptureError, frameCount, frameTimes, withMotionPage, type CaptureOptions, type CaptureReason, type MotionPage, type PageSource } from "./page";
export { capturePartBoxes, type CapturedBox, type PartBoxes } from "./boxes";
export { readPng, type Pixels } from "./png";

export const CAPTURE_LIMITS = { maxFrames: 5_400, maxFps: 60, maxScratchBytes: 4 * 1024 ** 3 } as const;
/** The rate to draw a piece at: that of its video, as far as one capture reaches. */
export const mp4Fps = (sourceFps: number, durationMs: number): number => Math.min(sourceFps, CAPTURE_LIMITS.maxFps, Math.floor((CAPTURE_LIMITS.maxFrames * 1000) / durationMs));
export interface CaptureInput { width: number; height: number; fps: number; /** Defaults to the page's own length. */ durationMs?: number }
export interface CapturedFrame { index: number; timeMs: number; png: Buffer }

/** Every frame of a page, in order. `onFrame` takes each one as it is made; nothing is kept here. */
export async function captureFrames(source: PageSource, input: CaptureInput, onFrame: (f: CapturedFrame) => Promise<void> | void, opts: CaptureOptions = {}): Promise<{ times: number[]; durationMs: number; blocked: string[] }> {
  if (!(input.fps > 0 && input.fps <= CAPTURE_LIMITS.maxFps)) throw new CaptureError(`fps must be over 0 and at most ${CAPTURE_LIMITS.maxFps}`, "bad_input");
  return withMotionPage(source, input, opts, async (m) => {
    const durationMs = input.durationMs ?? m.durationMs, count = frameCount(durationMs, input.fps);
    // Counted before the list is built, so a page that claims hours costs nothing.
    if (!(count <= CAPTURE_LIMITS.maxFrames)) throw new CaptureError(`the capture is ${count} frames, over the ${CAPTURE_LIMITS.maxFrames} limit`, "bad_input");
    const times = frameTimes(durationMs, input.fps);
    for (const [index, timeMs] of times.entries()) { await m.seek(timeMs); await onFrame({ index, timeMs, png: await m.shot() }); }
    return { times, durationMs, blocked: m.blocked };
  });
}

export interface Mp4Input extends CaptureInput { /** Absolute path of the finished file. */ out: string; maxBytes?: number }
export interface Mp4Result { path: string; bytes: number; frames: number; durationMs: number; width: number; height: number; blocked: string[] }
/** Captures a page and encodes it as BT.709 H.264, then decodes the file again to check its frames, length, size and tag. */
export async function exportMp4(source: PageSource, input: Mp4Input, opts: CaptureOptions & { bins?: VideoBins | null; onProgress?: (fraction: number) => void } = {}): Promise<Mp4Result> {
  const bins = opts.bins === undefined ? resolveFfmpeg() : opts.bins, deadline = Date.now() + (opts.timeoutMs ?? 600_000);
  if (!bins) throw new CaptureError("ffmpeg is not installed", "unavailable");
  if (!isAbsolute(input.out)) throw new CaptureError("the output path must be absolute", "bad_input");
  const dir = await mkdtemp(join(dirname(input.out), ".motion-"));
  try {
    let scratch = 0; const expected = input.durationMs === undefined ? null : frameCount(input.durationMs, input.fps);
    const { times, blocked } = await captureFrames(source, input, async ({ index, png }) => {
      if ((scratch += png.length) > CAPTURE_LIMITS.maxScratchBytes) throw new CaptureError("the frame images take too much disk space; use a smaller frame or a shorter clip", "bad_input");
      await writeFile(join(dir, frameFile(index)), png); if (expected) opts.onProgress?.((0.8 * (index + 1)) / expected);
    }, { ...opts, timeoutMs: deadline - Date.now() });
    // Written beside the frames first: a file that fails the decode below never reaches the caller's path.
    const encoded = await encodeSequence({ dir, fps: input.fps, frames: times.length, width: input.width, height: input.height, tmpPath: join(dir, "encoded.mp4"), finalPath: join(dir, "checked.mp4"), deadline, signal: opts.signal }, bins, input.maxBytes ?? CLIP_LIMITS.maxOutputBytes, "bt709").catch((e: unknown) => { throw opts.signal?.aborted ? new CaptureError("capture cancelled", "cancelled") : e; });
    const v = await openVideo(encoded.path, { bins, signal: opts.signal, until: deadline }), wantMs = (times.length * 1000) / input.fps;
    if (v.times.length !== times.length) throw new CaptureError(`the MP4 has ${v.times.length} frames, expected ${times.length}`, "failed");
    if (Math.abs(v.durationMs - wantMs) > 1000 / input.fps) throw new CaptureError(`the MP4 is ${Math.round(v.durationMs)} ms long, expected ${Math.round(wantMs)}`, "failed");
    if (v.width !== evenSize(input.width) || v.height !== evenSize(input.height)) throw new CaptureError(`the MP4 is ${v.width}x${v.height}, expected ${evenSize(input.width)}x${evenSize(input.height)}`, "failed");
    if (v.matrix !== "bt709" || !v.matrixTagged) throw new CaptureError("the MP4 is not tagged as BT.709", "failed");
    if (opts.signal?.aborted) throw new CaptureError("capture cancelled", "cancelled");
    await rename(encoded.path, input.out); opts.onProgress?.(1);
    return { path: input.out, bytes: encoded.bytes, frames: times.length, durationMs: v.durationMs, width: v.width, height: v.height, blocked };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
