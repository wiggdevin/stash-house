/**
 * Encode a PNG sequence (00001.png…) to an H.264 MP4 with no audio (M2). The clip engine's ffmpeg: absolute path,
 * execFile with a fixed argv, `-progress pipe:1`, the clip caps (CLIP_LIMITS bytes; the caller's deadline). The result
 * is checked with ffprobe `-count_frames` (codec, size, frame count, duration) before it is renamed to its final name.
 */
import { rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CLIP_LIMITS } from "@stash/schema";
import { durationTolerance } from "../clip/render";
import { parseProgress, runTool, ToolRunError } from "../clip/run";
import { MotionRenderError } from "./sequence";

/** libx264 with 4:2:0 needs even sides: odd frame sizes are padded by one pixel. */
export const evenSize = (n: number) => n + (n % 2);

export function encodeArgs(o: { dir: string; fps: number; out: string; maxBytes: number }): string[] {
  return [
    "-nostdin", "-nostats", "-loglevel", "error", "-y",
    "-framerate", String(o.fps),
    "-start_number", "1",
    "-i", join(o.dir, "%05d.png"),
    "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", "-r", String(o.fps),
    "-an",
    "-movflags", "+faststart",
    "-fs", String(o.maxBytes),
    "-progress", "pipe:1",
    o.out,
  ];
}

export interface CountedProbe {
  codec: string | null;
  width: number | null;
  height: number | null;
  frames: number | null;
  durationS: number | null;
}

/** ffprobe JSON of `-count_frames -show_entries stream=codec_name,width,height,nb_read_frames:format=duration`. */
export function parseCounted(json: unknown): CountedProbe {
  const j = (json ?? {}) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown> };
  const s = j.streams?.[0] ?? {};
  const num = (v: unknown) => (v === undefined || v === null || v === "N/A" || !Number.isFinite(Number(v)) ? null : Number(v));
  return { codec: typeof s.codec_name === "string" ? s.codec_name : null, width: num(s.width), height: num(s.height), frames: num(s.nb_read_frames), durationS: num(j.format?.duration) };
}

export async function probeCounted(ffprobe: string, path: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<CountedProbe> {
  const { stdout } = await runTool(
    ffprobe,
    ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,nb_read_frames:format=duration", "-of", "json", path],
    { timeoutMs: opts.timeoutMs, signal: opts.signal },
  );
  return parseCounted(JSON.parse(stdout));
}

/** Null when the MP4 is what was asked for, else why not. */
export function checkMotionOutput(p: CountedProbe, bytes: number, want: { width: number; height: number; fps: number; frames: number; maxBytes: number }): string | null {
  if (p.codec !== "h264") return "the render has no H.264 video stream";
  if (p.width !== evenSize(want.width) || p.height !== evenSize(want.height)) return `the render is ${p.width}x${p.height}, expected ${evenSize(want.width)}x${evenSize(want.height)}`;
  if (p.frames !== want.frames) return `the render has ${p.frames ?? "?"} frames, expected ${want.frames}`;
  const expectedS = want.frames / want.fps;
  if (p.durationS === null || Math.abs(p.durationS - expectedS) > durationTolerance(want.fps)) return `the render is ${p.durationS?.toFixed(2) ?? "?"} s long, expected ${expectedS.toFixed(2)} s`;
  if (bytes <= 0 || bytes >= want.maxBytes) return `the render is ${bytes} bytes, over the ${want.maxBytes} byte limit`;
  return null;
}

export interface EncodeInput {
  dir: string;
  fps: number;
  frames: number;
  width: number;
  height: number;
  /** Temp file next to finalPath; renamed after the checks pass. */
  tmpPath: string;
  finalPath: string;
  deadline: number;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

export async function encodeSequence(input: EncodeInput, bins: { ffmpeg: string; ffprobe: string }, maxBytes = CLIP_LIMITS.maxOutputBytes): Promise<{ path: string; bytes: number; durationS: number; width: number; height: number; frames: number }> {
  if (dirname(input.tmpPath) !== dirname(input.finalPath)) throw new MotionRenderError("temp and final output must share a folder");
  const cap = Math.min(maxBytes, CLIP_LIMITS.maxOutputBytes);
  const left = () => {
    const ms = input.deadline - Date.now();
    if (ms <= 0) throw new ToolRunError("the render ran out of time", "timeout", "");
    return ms;
  };
  const totalS = input.frames / input.fps;
  try {
    let buf = "";
    await runTool(bins.ffmpeg, encodeArgs({ dir: input.dir, fps: input.fps, out: input.tmpPath, maxBytes: cap }), {
      timeoutMs: left(),
      signal: input.signal,
      maxBuffer: 32 * 1024 * 1024,
      onStdout: (chunk) => {
        const r = parseProgress(buf + chunk, totalS);
        buf = r.rest;
        if (r.progress !== null) input.onProgress?.(Math.min(0.99, r.progress));
      },
    });
    const probe = await probeCounted(bins.ffprobe, input.tmpPath, { timeoutMs: Math.min(30_000, left()), signal: input.signal });
    const { size } = await stat(input.tmpPath);
    const problem = checkMotionOutput(probe, size, { width: input.width, height: input.height, fps: input.fps, frames: input.frames, maxBytes: cap });
    if (problem) throw new MotionRenderError(problem);
    await rename(input.tmpPath, input.finalPath);
    input.onProgress?.(1);
    return { path: input.finalPath, bytes: size, durationS: probe.durationS!, width: probe.width!, height: probe.height!, frames: probe.frames! };
  } catch (e) {
    await rm(input.tmpPath, { force: true }).catch(() => undefined);
    throw e;
  }
}
