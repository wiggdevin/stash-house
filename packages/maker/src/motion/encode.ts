import { rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CLIP_LIMITS } from "@stash/schema";
import { durationTolerance } from "../clip/render";
import { progressStdout, runTool, timeLeft } from "../clip/run";
import { MotionRenderError } from "./sequence";

export const evenSize = (n: number) => n + (n % 2);
/** Without this ffmpeg converts RGB with BT.601 and leaves the file untagged, so players shift its colours. What a frame says about itself wins over the encoder's own options, so the frames say it too. */
const BT709 = { filter: "scale=out_color_matrix=bt709:out_range=tv,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv,", tags: ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv"] };
export const encodeArgs = (o: { dir: string; fps: number; out: string; maxBytes: number; color?: "bt709" }): string[] => [
  "-nostdin", "-nostats", "-loglevel", "error", "-y", "-framerate", String(o.fps), "-start_number", "1", "-i", join(o.dir.replaceAll("%", "%%"), "%05d.png"),
  "-vf", `pad=ceil(iw/2)*2:ceil(ih/2)*2,${o.color ? BT709.filter : ""}format=yuv420p`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p", ...(o.color ? BT709.tags : []), "-r", String(o.fps),
  "-an", "-movflags", "+faststart", "-fs", String(o.maxBytes), "-progress", "pipe:1", o.out,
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
interface EncodeInput { dir: string; fps: number; frames: number; width: number; height: number; tmpPath: string; finalPath: string; deadline: number; signal?: AbortSignal; onProgress?: (fraction: number) => void; }
export async function encodeSequence(input: EncodeInput, bins: { ffmpeg: string; ffprobe: string }, maxBytes = CLIP_LIMITS.maxOutputBytes, color?: "bt709") {
  if (dirname(input.tmpPath) !== dirname(input.finalPath)) throw new MotionRenderError("temp and final output must share a folder");
  const cap = Math.min(maxBytes, CLIP_LIMITS.maxOutputBytes), left = timeLeft(input.deadline);
  try {
    await runTool(bins.ffmpeg, encodeArgs({ dir: input.dir, fps: input.fps, out: input.tmpPath, maxBytes: cap, color }), { timeoutMs: left(), signal: input.signal, maxBuffer: 32 * 1024 * 1024, onStdout: progressStdout(input.frames / input.fps, input.onProgress) });
    const { stdout } = await runTool(bins.ffprobe, ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,nb_read_frames:format=duration", "-of", "json", input.tmpPath], { timeoutMs: Math.min(30_000, left()), signal: input.signal });
    const probe = parseCounted(JSON.parse(stdout)), { size } = await stat(input.tmpPath);
    const problem = checkMotionOutput(probe, size, { width: input.width, height: input.height, fps: input.fps, frames: input.frames, maxBytes: cap });
    if (problem) throw new MotionRenderError(problem);
    await rename(input.tmpPath, input.finalPath);
    input.onProgress?.(1);
    return { path: input.finalPath, bytes: size, durationS: probe.durationS!, width: probe.width!, height: probe.height!, frames: probe.frames! };
  } catch (e) { await rm(input.tmpPath, { force: true }).catch(() => undefined); throw e; }
}
