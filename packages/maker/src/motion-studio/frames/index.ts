import { mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { CLIP_LIMITS } from "@stash/schema";
import { resolveFfmpeg } from "../../clip/run";
import { evenSize, startPipedEncode, type PipedEncoder } from "../../motion/encode";
import { openVideo, type VideoBins } from "../measure/decode";
import { lanesFor } from "./boxes";
import { CaptureError, frameCount, frameTimes, withMotionPool, type CaptureOptions, type OpenMotion, type PageSource, type PartRects } from "./page";

export { CAPTURE_ARGS, CaptureError, frameCount, frameTimes, withMotionPage, type CaptureOptions, type CaptureReason, type MotionPage, type PageSource, type PartRects } from "./page";
export { capturePartBoxes, type CapturedBox, type PartBoxes } from "./boxes";
export { readPng, type Pixels } from "./png";

export const CAPTURE_LIMITS = { maxFrames: 5_400, maxFps: 60, maxScratchBytes: 4 * 1024 ** 3 } as const;
/** The rate to draw a piece at: that of its video, as far as one capture reaches. */
export const mp4Fps = (sourceFps: number, durationMs: number): number => Math.min(sourceFps, CAPTURE_LIMITS.maxFps, Math.floor((CAPTURE_LIMITS.maxFrames * 1000) / durationMs));
export interface CaptureInput { width: number; height: number; fps: number; /** Defaults to the page's own length. */ durationMs?: number }
export interface CapturedFrame { index: number; timeMs: number; png: Buffer; rects?: PartRects }
export interface FrameCaptureOptions extends CaptureOptions { /** When set, reads `rects()` on each captured frame in the same browser pass. */ onRects?: (timeMs: number, rects: PartRects) => void }

const checkCount = (count: number) => {
  if (!(count <= CAPTURE_LIMITS.maxFrames)) throw new CaptureError(`the capture is ${count} frames, over the ${CAPTURE_LIMITS.maxFrames} limit`, "bad_input");
};

/** Captures every frame across `pages` (interleaved with a bounded reorder window) and delivers them in strict ascending order. */
async function runCapture(pages: readonly OpenMotion[], durationMs: number, fps: number, onFrame: (f: CapturedFrame) => Promise<void> | void, opts: FrameCaptureOptions, stop: AbortSignal, fail: (e: unknown) => void, callerSignal?: AbortSignal): Promise<{ times: number[]; durationMs: number; blocked: string[] }> {
  const count = frameCount(durationMs, fps);
  // Counted before the list is built, so a page that claims hours costs nothing.
  checkCount(count);
  const times = frameTimes(durationMs, fps);
  const blocked = pages[0]?.blocked ?? [];
  const stopError = () => new CaptureError(callerSignal?.aborted ? "capture cancelled" : "the capture ran out of time", callerSignal?.aborted ? "cancelled" : "timeout");
  let stopped = false, failure: unknown = null, hasFailure = false;
  const waiters = new Set<() => void>();
  const wake = () => { for (const r of [...waiters]) { waiters.delete(r); r(); } };
  const wait = () => new Promise<void>((r) => { if (stop.aborted || stopped) { r(); return; } waiters.add(r); });
  const recordFailure = (e: unknown) => {
    const err = stop.aborted ? stopError() : e;
    if (!hasFailure) { hasFailure = true; failure = err; fail(err); }
    stopped = true;
    wake();
  };
  const deliver = async (frame: CapturedFrame) => {
    if (hasFailure) throw failure;
    if (stop.aborted) throw stopError();
    if (frame.rects) {
      opts.onRects!(frame.timeMs, frame.rects);
      if (hasFailure) throw failure;
      if (stop.aborted) throw stopError();
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(hasFailure ? failure : stopError());
      if (stop.aborted) onAbort();
      else stop.addEventListener("abort", onAbort, { once: true });
    });
    const work = Promise.resolve().then(() => onFrame(frame));
    work.catch(() => undefined);
    try { await Promise.race([work, aborted]); } finally { if (onAbort) stop.removeEventListener("abort", onAbort); }
  };
  stop.addEventListener("abort", wake, { once: true });
  if (pages.length === 1) {
    const m = pages[0]!;
    try {
      for (const [index, timeMs] of times.entries()) {
        if (stop.aborted) throw stopError();
        await m.seek(timeMs);
        if (stop.aborted) throw stopError();
        const rects = opts.onRects ? await m.rects() : undefined;
        if (stop.aborted) throw stopError();
        const png = await m.shot();
        if (stop.aborted) throw stopError();
        await deliver({ index, timeMs, png, ...(rects ? { rects } : {}) });
      }
      return { times, durationMs, blocked };
    } catch (e) { recordFailure(e); throw hasFailure ? failure : e; }
    finally { stop.removeEventListener("abort", wake); }
  }
  const lanes = Math.min(pages.length, count), windowSize = lanes * 2;
  const pending = new Map<number, CapturedFrame>();
  let flushed = 0;
  const workers = pages.slice(0, lanes).map(async (m, lane) => {
    try {
      for (let index = lane; index < count && !stopped && !stop.aborted; index += lanes) {
        while (!stopped && !stop.aborted && index - flushed >= windowSize) await wait();
        if (stopped || stop.aborted) break;
        const timeMs = times[index]!;
        await m.seek(timeMs);
        if (stopped || stop.aborted) break;
        const rects = opts.onRects ? await m.rects() : undefined;
        if (stopped || stop.aborted) break;
        const png = await m.shot();
        if (stopped || stop.aborted) break;
        pending.set(index, { index, timeMs, png, ...(rects ? { rects } : {}) });
        wake();
      }
    } catch (e) { recordFailure(e); }
  });
  try {
    while (flushed < count) {
      if (hasFailure) throw failure;
      if (stop.aborted) throw stopError();
      const frame = pending.get(flushed);
      if (!frame) { await wait(); continue; }
      pending.delete(flushed);
      try { await deliver(frame); } catch (e) { recordFailure(e); throw hasFailure ? failure : e; }
      flushed++;
      wake();
    }
    return { times, durationMs, blocked };
  } finally {
    stopped = true;
    stop.removeEventListener("abort", wake);
    wake();
    await Promise.allSettled(workers);
  }
}

/** Every frame of a page, in order. `onFrame` takes each one as it is made; nothing is kept here. */
export async function captureFrames(source: PageSource, input: CaptureInput, onFrame: (f: CapturedFrame) => Promise<void> | void, opts: FrameCaptureOptions = {}): Promise<{ times: number[]; durationMs: number; blocked: string[] }> {
  if (!(input.fps > 0 && input.fps <= CAPTURE_LIMITS.maxFps)) throw new CaptureError(`fps must be over 0 and at most ${CAPTURE_LIMITS.maxFps}`, "bad_input");
  const failAbort = new AbortController();
  const poolSignal = opts.signal ? AbortSignal.any([opts.signal, failAbort.signal]) : failAbort.signal;
  let hasFirstError = false, firstError: unknown = null;
  const onFail = (e: unknown) => { if (!hasFirstError) { hasFirstError = true; firstError = e; failAbort.abort(); } };
  const poolOpts = { ...opts, signal: poolSignal };
  try {
    if (input.durationMs !== undefined) {
      const count = frameCount(input.durationMs, input.fps);
      checkCount(count);
      return await withMotionPool(source, input, lanesFor(count), poolOpts, (pages, _openMore, stop) => runCapture(pages, input.durationMs!, input.fps, onFrame, opts, stop, onFail, opts.signal));
    }
    return await withMotionPool(source, input, 1, poolOpts, async ([first], openMore, stop) => {
      const count = frameCount(first!.durationMs, input.fps);
      checkCount(count);
      const pages = await openMore(lanesFor(count));
      return runCapture(pages, first!.durationMs, input.fps, onFrame, opts, stop, onFail, opts.signal);
    });
  } catch (e) {
    if (hasFirstError && !opts.signal?.aborted) throw firstError;
    throw e;
  }
}

export interface Mp4Input extends CaptureInput { /** Absolute path of the finished file. */ out: string; maxBytes?: number }
export interface Mp4Result { path: string; bytes: number; frames: number; durationMs: number; width: number; height: number; blocked: string[] }
/** Captures a page in parallel tabs and pipes PNG frames directly into BT.709 H.264 ffmpeg, then decodes the file again to check its frames, length, size and tag. */
export async function exportMp4(source: PageSource, input: Mp4Input, opts: FrameCaptureOptions & { bins?: VideoBins | null; onProgress?: (fraction: number) => void } = {}): Promise<Mp4Result> {
  const bins = opts.bins === undefined ? resolveFfmpeg() : opts.bins, deadline = Date.now() + (opts.timeoutMs ?? 600_000);
  if (!bins) throw new CaptureError("ffmpeg is not installed", "unavailable");
  if (!isAbsolute(input.out)) throw new CaptureError("the output path must be absolute", "bad_input");
  const dir = await mkdtemp(join(dirname(input.out), ".motion-"));
  let encoder: PipedEncoder | undefined;
  try {
    let scratch = 0, expected = input.durationMs === undefined ? 0 : frameCount(input.durationMs, input.fps);
    const cap = input.maxBytes ?? CLIP_LIMITS.maxOutputBytes;
    const { times, blocked } = await captureFrames(source, input, async ({ index, png }) => {
      if ((scratch += png.length) > CAPTURE_LIMITS.maxScratchBytes) throw new CaptureError("the captured frames exceed the 4 GiB size limit; use a smaller frame or a shorter clip", "bad_input");
      if (!encoder) {
        encoder = startPipedEncode({ fps: input.fps, frames: expected || 1, width: input.width, height: input.height, tmpPath: join(dir, "encoded.mp4"), finalPath: join(dir, "checked.mp4"), deadline, signal: opts.signal }, bins, cap, "bt709");
      }
      await encoder.write(png).catch((e: unknown) => { throw opts.signal?.aborted ? new CaptureError("capture cancelled", "cancelled") : e; });
      if (expected) opts.onProgress?.((0.8 * (index + 1)) / expected);
    }, { ...opts, timeoutMs: deadline - Date.now() });
    if (!encoder) throw new CaptureError("no frames were captured", "failed");
    const encoded = await encoder.finish(times.length).catch((e: unknown) => { throw opts.signal?.aborted ? new CaptureError("capture cancelled", "cancelled") : e; });
    encoder = undefined;
    const v = await openVideo(encoded.path, { bins, signal: opts.signal, until: deadline }), wantMs = (times.length * 1000) / input.fps;
    if (v.times.length !== times.length) throw new CaptureError(`the MP4 has ${v.times.length} frames, expected ${times.length}`, "failed");
    if (Math.abs(v.durationMs - wantMs) > 1000 / input.fps) throw new CaptureError(`the MP4 is ${Math.round(v.durationMs)} ms long, expected ${Math.round(wantMs)}`, "failed");
    if (v.width !== evenSize(input.width) || v.height !== evenSize(input.height)) throw new CaptureError(`the MP4 is ${v.width}x${v.height}, expected ${evenSize(input.width)}x${evenSize(input.height)}`, "failed");
    if (v.matrix !== "bt709" || !v.matrixTagged) throw new CaptureError("the MP4 is not tagged as BT.709", "failed");
    if (opts.signal?.aborted) throw new CaptureError("capture cancelled", "cancelled");
    await rename(encoded.path, input.out); opts.onProgress?.(1);
    return { path: input.out, bytes: encoded.bytes, frames: times.length, durationMs: v.durationMs, width: v.width, height: v.height, blocked };
  } finally {
    if (encoder) await encoder.abort();
    await rm(dir, { recursive: true, force: true });
  }
}
