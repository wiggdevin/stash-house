import { spawn } from "node:child_process";
import { rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CLIP_LIMITS } from "@stash/schema";
import { durationTolerance } from "../clip/render";
import { lastLines, progressStdout, runTool, timeLeft, ToolRunError } from "../clip/run";
import { MotionRenderError } from "./sequence";

export const evenSize = (n: number) => n + (n % 2);
/** Without this ffmpeg converts RGB with BT.601 and leaves the file untagged, so players shift its colours. What a frame says about itself wins over the encoder's own options, so the frames say it too. */
const BT709 = { filter: "scale=out_color_matrix=bt709:out_range=tv,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv,", tags: ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"] };
const videoOutArgs = (o: { fps: number; out: string; maxBytes: number; color?: "bt709" }): string[] => [
  "-vf", `pad=ceil(iw/2)*2:ceil(ih/2)*2,${o.color ? BT709.filter : ""}format=yuv420p`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", ...(o.color ? BT709.tags : []), "-r", String(o.fps),
  "-an", "-movflags", "+faststart", "-fs", String(o.maxBytes), "-progress", "pipe:1", o.out,
];
export const encodeArgs = (o: { dir: string; fps: number; out: string; maxBytes: number; color?: "bt709" }): string[] => [
  "-nostdin", "-nostats", "-loglevel", "error", "-y", "-framerate", String(o.fps), "-start_number", "1", "-i", join(o.dir.replaceAll("%", "%%"), "%05d.png"),
  ...videoOutArgs(o),
];
export const pipedEncodeArgs = (o: { fps: number; out: string; maxBytes: number; color?: "bt709" }): string[] => [
  "-nostats", "-loglevel", "error", "-y", "-f", "image2pipe", "-c:v", "png", "-framerate", String(o.fps), "-i", "pipe:0",
  ...videoOutArgs(o),
];
export interface CountedProbe { codec: string | null; width: number | null; height: number | null; frames: number | null; durationS: number | null; }
export function parseCounted(json: unknown): CountedProbe {
  const j = (json ?? {}) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> }, s = j.streams?.[0] ?? {};
  const num = (v: unknown) => (v === undefined || v === null || v === "N/A" || !Number.isFinite(Number(v)) ? null : Number(v));
  return { codec: typeof s.codec_name === "string" ? s.codec_name : null, width: num(s.width), height: num(s.height), frames: num(s.nb_read_frames), durationS: num(j.format?.duration) };
}
export function checkMotionOutput(p: CountedProbe, bytes: number, want: { width: number; height: number; fps: number; frames: number; maxBytes: number }): string | null {
  if (p.codec !== "h264") return "the render has no H.264 video stream";
  if (p.width !== evenSize(want.width) || p.height !== evenSize(want.height)) return `the render is ${p.width}x${p.height}, expected ${evenSize(want.width)}x${evenSize(want.height)}`;
  if (p.frames !== want.frames) return `the render has ${p.frames ?? "?"} frames, expected ${want.frames}`;
  const expectedS = want.frames / want.fps;
  if (p.durationS === null || Math.abs(p.durationS - expectedS) > durationTolerance(want.fps)) return `the render is ${p.durationS?.toFixed(2) ?? "?"} s long, expected ${expectedS.toFixed(2)} s`;
  return bytes <= 0 || bytes >= want.maxBytes ? `the render is ${bytes} bytes, over the ${want.maxBytes} byte limit` : null;
}
export interface EncodeResult { path: string; bytes: number; durationS: number; width: number; height: number; frames: number }
interface EncodeBase { fps: number; frames: number; width: number; height: number; tmpPath: string; finalPath: string; deadline: number; signal?: AbortSignal; onProgress?: (fraction: number) => void }
interface EncodeInput extends EncodeBase { dir: string }
async function verifyAndMove(input: EncodeBase, bins: { ffprobe: string }, cap: number, left: () => number): Promise<EncodeResult> {
  const { stdout } = await runTool(bins.ffprobe, ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,nb_read_frames:format=duration", "-of", "json", input.tmpPath], { timeoutMs: Math.min(30_000, left()), signal: input.signal });
  const probe = parseCounted(JSON.parse(stdout)), { size } = await stat(input.tmpPath);
  const problem = checkMotionOutput(probe, size, { width: input.width, height: input.height, fps: input.fps, frames: input.frames, maxBytes: cap });
  if (problem) throw new MotionRenderError(problem);
  if (input.signal?.aborted) throw new ToolRunError("render cancelled", "aborted", "");
  if (left() <= 0) throw new ToolRunError("the render ran out of time", "timeout", "");
  await rename(input.tmpPath, input.finalPath);
  input.onProgress?.(1);
  return { path: input.finalPath, bytes: size, durationS: probe.durationS!, width: probe.width!, height: probe.height!, frames: probe.frames! };
}
export async function encodeSequence(input: EncodeInput, bins: { ffmpeg: string; ffprobe: string }, maxBytes = CLIP_LIMITS.maxOutputBytes, color?: "bt709"): Promise<EncodeResult> {
  if (dirname(input.tmpPath) !== dirname(input.finalPath)) throw new MotionRenderError("temp and final output must share a folder");
  const cap = Math.min(maxBytes, CLIP_LIMITS.maxOutputBytes), left = timeLeft(input.deadline);
  try {
    await runTool(bins.ffmpeg, encodeArgs({ dir: input.dir, fps: input.fps, out: input.tmpPath, maxBytes: cap, color }), { timeoutMs: left(), signal: input.signal, maxBuffer: 32 * 1024 * 1024, onStdout: progressStdout(input.frames / input.fps, input.onProgress) });
    return await verifyAndMove(input, bins, cap, left);
  } catch (e) { await rm(input.tmpPath, { force: true }).catch(() => undefined); throw e; }
}

export interface PipedEncoder { write(png: Buffer): Promise<void>; finish(frames?: number): Promise<EncodeResult>; abort(): Promise<void> }
type InternalPipedEncoder = PipedEncoder & { readonly stop: AbortSignal; readonly exited: () => boolean; readonly stopReason: () => ToolRunError | null; readonly waitClosed: (fn: (end: { code: number | null; error?: Error }) => void) => () => void };
function openPipedEncode(input: EncodeBase, bins: { ffmpeg: string; ffprobe: string }, maxBytes = CLIP_LIMITS.maxOutputBytes, color?: "bt709"): InternalPipedEncoder {
  if (dirname(input.tmpPath) !== dirname(input.finalPath)) throw new MotionRenderError("temp and final output must share a folder");
  const cap = Math.min(maxBytes, CLIP_LIMITS.maxOutputBytes), left = timeLeft(input.deadline);
  if (input.signal?.aborted) throw new ToolRunError("render cancelled", "aborted", "");
  const remaining = left();
  if (remaining <= 0) throw new ToolRunError("the render ran out of time", "timeout", "");
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(remaining))), stop = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const child = spawn(bins.ffmpeg, pipedEncodeArgs({ fps: input.fps, out: input.tmpPath, maxBytes: cap, color }), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: { LANG: "C" } as unknown as NodeJS.ProcessEnv });
  const onProgress = input.onProgress ? progressStdout(input.frames / input.fps, input.onProgress) : null;
  let err = "", exited = false, cleaned = false, spawnErr: Error | undefined, endResult: { code: number | null; error?: Error } | null = null;
  const closeWaiters = new Set<(end: { code: number | null; error?: Error }) => void>();
  let resolveClosed!: (end: { code: number | null; error?: Error }) => void;
  const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => { resolveClosed = resolve; });
  const settleClosed = (code: number | null, error?: Error) => {
    if (endResult) return;
    endResult = error ? { code, error } : { code };
    exited = true;
    for (const fn of [...closeWaiters]) { closeWaiters.delete(fn); fn(endResult); }
    resolveClosed(endResult);
  };
  // Early exit (e.g. -fs cap or bad frame) closes stdin with EPIPE; suppress unhandled error events and report via close status.
  child.stdin.on("error", () => undefined);
  child.stdout.on("data", (c: Buffer) => onProgress?.(String(c)));
  child.stderr.on("data", (c: Buffer) => { err = (err + String(c)).slice(-4000); });
  // Track error separately from close: only treat error as exit when spawn failed without creating a PID.
  child.on("error", (error) => { spawnErr = error; if (!child.pid) settleClosed(null, error); });
  child.once("close", (code) => settleClosed(code, spawnErr));
  const kill = () => { if (!exited) child.kill("SIGKILL"); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); };
  const stopError = () => input.signal?.aborted ? new ToolRunError("render cancelled", "aborted", lastLines(err)) : timeout.aborted ? new ToolRunError("the render ran out of time", "timeout", lastLines(err)) : null;
  stop.addEventListener("abort", kill, { once: true });
  if (stop.aborted) kill();
  const waitClosed = (fn: (end: { code: number | null; error?: Error }) => void) => {
    if (endResult) { fn(endResult); return () => undefined; }
    closeWaiters.add(fn);
    return () => { closeWaiters.delete(fn); };
  };
  const exitMessage = (end: { code: number | null; error?: Error }) => lastLines(err) || end.error?.message || (end.code === 0 ? "ffmpeg stopped early (output may have hit the size limit)" : `ffmpeg stopped with code ${end.code}`);
  const clean = async () => { if (cleaned) return; cleaned = true; stop.removeEventListener("abort", kill); kill(); await closed; await rm(input.tmpPath, { force: true }).catch(() => undefined); };
  const write = async (png: Buffer): Promise<void> => {
    const why = stopError(); if (why) throw why;
    if (exited || child.stdin.destroyed) { const end = await closed; throw new ToolRunError(exitMessage(end), "failed", lastLines(err)); }
    if (child.stdin.write(png)) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false, offClose: () => void = () => undefined;
      const done = () => { if (settled) return false; settled = true; child.stdin.off("drain", onDrain); stop.removeEventListener("abort", onStop); offClose(); return true; };
      const onDrain = () => { if (done()) resolve(); };
      const onStop = () => { if (done()) reject(stopError() ?? new ToolRunError("render cancelled", "aborted", lastLines(err))); };
      child.stdin.once("drain", onDrain); stop.addEventListener("abort", onStop, { once: true });
      offClose = waitClosed((end) => { if (done()) reject(stop.aborted ? stopError() : new ToolRunError(exitMessage(end), "failed", lastLines(err))); });
      if (stop.aborted) onStop();
    });
  };
  const finish = async (frames?: number): Promise<EncodeResult> => {
    try {
      const why = stopError(); if (why) throw why;
      child.stdin.end();
      const end = await closed;
      const late = stopError(); if (late) throw late;
      if (end.code !== 0) throw new ToolRunError(lastLines(err) || end.error?.message || `ffmpeg stopped with code ${end.code}`, "failed", lastLines(err));
      stop.removeEventListener("abort", kill);
      return await verifyAndMove(frames === undefined ? input : { ...input, frames }, bins, cap, left);
    } catch (e) { await clean(); throw e; }
  };
  return { write, finish, abort: clean, stop, exited: () => exited, stopReason: stopError, waitClosed };
}
/** Starts ffmpeg reading raw PNG frames from stdin (`image2pipe`) and writing H.264 MP4 straight to `tmpPath`. */
export function startPipedEncode(input: EncodeBase, bins: { ffmpeg: string; ffprobe: string }, maxBytes = CLIP_LIMITS.maxOutputBytes, color?: "bt709"): PipedEncoder {
  const { write, finish, abort } = openPipedEncode(input, bins, maxBytes, color);
  return { write, finish, abort };
}
/** Streams PNG frames from `produce` straight into ffmpeg `image2pipe` without writing intermediate `%05d.png` files. */
export async function encodePipedSequence<T>(input: EncodeBase, produce: (write: (png: Buffer) => Promise<void>, signal: AbortSignal) => Promise<T>, bins: { ffmpeg: string; ffprobe: string }, maxBytes = CLIP_LIMITS.maxOutputBytes, color?: "bt709"): Promise<{ encoded: EncodeResult; result: T }> {
  const enc = openPipedEncode(input, bins, maxBytes, color), failAbort = new AbortController(), combined = AbortSignal.any([enc.stop, failAbort.signal]);
  let finished = false, offClose: () => void = () => undefined, onStop: (() => void) | undefined;
  try {
    const interrupted = new Promise<never>((_, reject) => {
      const bail = (e: unknown) => { failAbort.abort(); reject(e); };
      onStop = () => bail(enc.stopReason() ?? new ToolRunError("render cancelled", "aborted", ""));
      if (enc.stop.aborted) { onStop(); return; }
      enc.stop.addEventListener("abort", onStop, { once: true });
      offClose = enc.waitClosed((end) => { if (!finished) bail(enc.stopReason() ?? new ToolRunError(end.error?.message || (end.code === 0 ? "ffmpeg stopped early (output may have hit the size limit)" : `ffmpeg stopped with code ${end.code}`), "failed", "")); });
    });
    const producing = Promise.resolve().then(() => produce(enc.write, combined));
    producing.catch(() => undefined);
    const result = await Promise.race([producing, interrupted]);
    finished = true;
    return { encoded: await enc.finish(), result };
  } finally {
    if (onStop) enc.stop.removeEventListener("abort", onStop);
    offClose();
    if (!finished) await enc.abort();
  }
}
