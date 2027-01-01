import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { lastLines, resolveFfmpeg, runTool, ToolRunError } from "../../clip/run";

/** Decode limits. A clip over any of them is refused before a frame is read. */
export const DECODE_LIMITS = { maxBytes: UPLOAD_MAX_BYTES, maxDurationMs: 180_000, maxFrames: 10_800, maxPixels: 16_777_216, timeoutMs: 600_000 } as const;
const FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,gif";

export type DecodeReason = "unavailable" | "too_large" | "too_long" | "no_video" | "cancelled" | "timeout" | "failed";
export class DecodeError extends Error { constructor(message: string, readonly reason: DecodeReason) { super(message); } }

export interface VideoBins { ffmpeg: string; ffprobe: string }
export interface DecodeOptions { signal?: AbortSignal; bins?: VideoBins | null; limits?: Partial<Record<keyof typeof DECODE_LIMITS, number>>; /** One end time for a whole job, on Date.now()'s clock. Without it each call has its own `timeoutMs`. */ until?: number }
/** Fixes the end time once, so every pass of a job shares it instead of starting its own. */
export const oneDeadline = <T extends DecodeOptions>(o: T): T & { until: number } => ({ ...o, until: o.until ?? Date.now() + (o.limits?.timeoutMs ?? DECODE_LIMITS.timeoutMs) });
const outOfTime = () => new DecodeError("the decode ran out of time", "timeout");

/** One clip and its single table of presentation times. Every stage reads times from here, never from a frame rate. */
export interface VideoSource {
  file: string;
  /** Size as shown, after any rotation flag is applied. */
  width: number; height: number;
  /** Presentation time of each frame in ms, not rounded, counted from the first frame. */
  times: number[];
  /** Where the first frame sits on the container's own clock, ms. */
  startOffsetMs: number;
  /** Typical gap between frames, ms. */
  frameMs: number;
  durationMs: number;
  matrix: "bt709" | "bt601" | "bt2020" | "rgb";
  /** False when the file did not name its matrix, so BT.709 was assumed. */
  matrixTagged: boolean;
}

const binsOf = (o: DecodeOptions): VideoBins => {
  const bins = o.bins === undefined ? resolveFfmpeg() : o.bins;
  if (!bins) throw new DecodeError("ffmpeg is not installed", "unavailable");
  return bins;
};
const inputArgs = (file: string, maxPixels: number) => ["-max_pixels", String(maxPixels), "-protocol_whitelist", "file", "-format_whitelist", FORMATS, "-i", `file:${file}`];
const medianOf = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1] ?? 0;

function matrixOf(space: unknown, pixFmt: unknown): Pick<VideoSource, "matrix" | "matrixTagged"> {
  if (space === "gbr" || (typeof pixFmt === "string" && /^(rgb|bgr|gbr|pal8|argb|abgr)/.test(pixFmt))) return { matrix: "rgb", matrixTagged: true };
  if (space === "bt709") return { matrix: "bt709", matrixTagged: true };
  if (space === "smpte170m" || space === "bt470bg" || space === "fcc") return { matrix: "bt601", matrixTagged: true };
  if (space === "bt2020nc" || space === "bt2020c") return { matrix: "bt2020", matrixTagged: true };
  return { matrix: "bt709", matrixTagged: false };
}

export async function openVideo(file: string, opts: DecodeOptions = {}): Promise<VideoSource> {
  const bins = binsOf(opts), lim = { ...DECODE_LIMITS, ...opts.limits }, { until } = oneDeadline(opts);
  if (!isAbsolute(file)) throw new DecodeError("the video path must be absolute", "failed");
  if (opts.signal?.aborted) throw new DecodeError("decode cancelled", "cancelled");
  if ((await stat(file)).size > lim.maxBytes) throw new DecodeError(`the video is over ${lim.maxBytes} bytes`, "too_large");
  const probe = async (entries: string[]) => {
    const timeoutMs = until - Date.now(); if (timeoutMs <= 0) throw outOfTime();
    try {
      const { stdout } = await runTool(bins.ffprobe, ["-v", "error", ...inputArgs(file, lim.maxPixels), "-select_streams", "V:0", ...entries, "-of", "json"], { timeoutMs, signal: opts.signal, maxBuffer: 64 * 1024 * 1024 });
      return JSON.parse(stdout) as { streams?: Record<string, unknown>[]; format?: Record<string, unknown>; frames?: Record<string, unknown>[] };
    } catch (e) {
      if (opts.signal?.aborted) throw new DecodeError("decode cancelled", "cancelled");
      if ((e instanceof ToolRunError && e.reason === "timeout") || Date.now() >= until) throw outOfTime();
      const text = e instanceof Error ? e.message : "the video could not be read";
      throw /max pixel count|Picture size/.test(text) ? new DecodeError("the video's frames are over the size limit", "too_large") : new DecodeError(text, "failed");
    }
  };
  const head = await probe(["-show_entries", "stream=width,height,time_base,pix_fmt,color_space,sample_aspect_ratio,nb_frames:stream_side_data=rotation:format=duration"]), s = head.streams?.[0];
  if (!s) throw new DecodeError("the file has no video stream", "no_video");
  const [num, den] = String(s.time_base).split("/").map(Number), tick = (1000 * num!) / den!;
  let width = Number(s.width), height = Number(s.height);
  if (!(width > 0 && height > 0 && tick > 0)) throw new DecodeError("the video has no usable size or clock", "failed");
  // Refused on the container's own length first, so a very long file is not read to its end.
  if (Number(head.format?.duration) * 1000 > lim.maxDurationMs) throw new DecodeError(`the video is longer than ${lim.maxDurationMs / 1000} s`, "too_long");
  if (Number(s.nb_frames) > lim.maxFrames) throw new DecodeError(`the video has ${Number(s.nb_frames)} frames, over the ${lim.maxFrames} limit`, "too_long");
  // Pixels need not be square: the width as shown is what every share of the frame refers to.
  const [sarX, sarY] = String(s.sample_aspect_ratio ?? "").split(":").map(Number); if (sarX! > 0 && sarY! > 0 && sarX !== sarY) width = Math.max(1, Math.round((width * sarX!) / sarY!));
  if (width * height > lim.maxPixels) throw new DecodeError(`the video is ${width}x${height}, over the size limit`, "too_large");
  const turn = Number((s.side_data_list as { rotation?: number }[] | undefined)?.find((d) => d.rotation !== undefined)?.rotation ?? 0);
  if (Math.abs(turn) % 180 === 90) [width, height] = [height, width];
  // Integer ticks times the time base: the printed seconds are rounded.
  const read = (await probe(["-show_entries", "frame=best_effort_timestamp,duration"])).frames ?? [], clock = read.map((f) => Number(f.best_effort_timestamp) * tick), startOffsetMs = clock[0] ?? 0, times = clock.map((t) => t - startOffsetMs);
  if (!times.length || times.some((t, i) => !Number.isFinite(t) || (i > 0 && t <= times[i - 1]!))) throw new DecodeError("the video's frame times are missing or out of order", "failed");
  if (times.length > lim.maxFrames) throw new DecodeError(`the video has ${times.length} frames, over the ${lim.maxFrames} limit`, "too_long");
  const frameMs = times.length > 1 ? medianOf(times.slice(1).map((t, i) => t - times[i]!)) : 0, held = Number(read.at(-1)?.duration) * tick, durationMs = times.at(-1)! + (held > 0 ? held : frameMs);
  if (durationMs > lim.maxDurationMs) throw new DecodeError(`the video is longer than ${lim.maxDurationMs / 1000} s`, "too_long");
  return { file, width, height, times, startOffsetMs, frameMs, durationMs, ...matrixOf(s.color_space, s.pix_fmt) };
}

/** `cb` and `cr` are the two colour planes alone, one byte a pixel, always by the BT.709 matrix so that two files can be compared. `planes` stacks the file's own `gray` luma, `cb`, and `cr` as three `width * height` byte planes in one decode pass. */
export interface FrameFormat { width: number; height: number; pix: "gray" | "rgb24" | "cb" | "cr" | "planes" }
/** A working picture is never taller than this many times the width asked for: a 16x4096 clip would be read at 480x122880. */
const TALLEST = 3;
/** Working size for a wanted width. The height is always even so every scaler agrees; a very tall clip is read narrower instead. */
export function sizeFor(v: Pick<VideoSource, "width" | "height">, width: number): { w: number; h: number } {
  const most = width * TALLEST, tall = (w: number) => Math.max(2, Math.round((w * v.height) / v.width / 2) * 2); if (tall(width) <= most) return { w: width, h: tall(width) };
  return { w: Math.max(2, Math.round((most * v.width) / v.height)), h: Math.round(most / 2) * 2 };
}

/**
 * Every frame in order, one at a time. The pipe is only read as fast as the caller takes frames, so memory stays at a
 * frame or two whatever the clip's length. Leaving the loop early, an abort or the deadline stops ffmpeg.
 * Gray is the file's own luma (the scorer depends on it); RGB is converted with the clip's matrix.
 */
export async function* streamFrames(v: VideoSource, fmt: FrameFormat, opts: DecodeOptions = {}): AsyncGenerator<{ index: number; timeMs: number; data: Uint8Array }> {
  const bins = binsOf(opts), lim = { ...DECODE_LIMITS, ...opts.limits }, size = fmt.width * fmt.height * (fmt.pix === "rgb24" || fmt.pix === "planes" ? 3 : 1);
  const inMatrix = v.matrix !== "rgb" ? `:in_color_matrix=${v.matrix}` : "";
  const plane = fmt.pix === "cb" ? "u" : fmt.pix === "cr" ? "v" : "", vf = fmt.pix === "planes"
    ? `split[a][b];[a]scale=${fmt.width}:${fmt.height}:flags=area,format=gray[y];[b]scale=${fmt.width}:${fmt.height}:flags=area${inMatrix}:out_color_matrix=bt709:out_range=tv,format=yuv444p,extractplanes=u+v[u][v];[y][u][v]vstack=inputs=3,format=gray`
    : `scale=${fmt.width}:${fmt.height}:flags=area${(fmt.pix !== "gray" ? inMatrix : "") + (plane && ":out_color_matrix=bt709:out_range=tv")},format=${plane ? `yuv444p,extractplanes=${plane}` : fmt.pix}`;
  const left = oneDeadline(opts).until - Date.now(); if (left <= 0 && !opts.signal?.aborted) throw outOfTime();
  const deadline = AbortSignal.timeout(Math.max(1, Math.ceil(left))), stop = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const stopped = () => (opts.signal?.aborted ? new DecodeError("decode cancelled", "cancelled") : deadline.aborted ? outOfTime() : null);
  if (stop.aborted) throw stopped()!;
  // Before the child starts: if this much memory is not there, nothing is left running.
  let index = 0, frame = new Uint8Array(size), filled = 0;
  const child = spawn(bins.ffmpeg, ["-nostdin", "-v", "error", ...inputArgs(v.file, lim.maxPixels), "-map", "0:V:0", "-an", "-sn", "-dn", "-fps_mode", "passthrough", "-vf", vf, "-f", "rawvideo", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"], env: { LANG: "C" } as unknown as NodeJS.ProcessEnv });
  // ffmpeg paints over what it cannot read and still ends well, so a broken file would be measured as if the paint were its content.
  let err = "", damaged = false;
  child.stderr.on("data", (c: Buffer) => { err += String(c); damaged ||= /error while decoding|concealing|corrupt|Invalid NAL|Error splitting|missing picture|Invalid data/i.test(err); err = err.slice(-4000); });
  const closed = new Promise<{ code: number | null; error?: Error }>((resolve) => { child.once("error", (error) => resolve({ code: null, error })); child.once("close", (code) => resolve({ code })); });
  const kill = () => { child.kill("SIGKILL"); child.stdout.destroy(); };
  stop.addEventListener("abort", kill, { once: true });
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      for (let at = 0; at < chunk.length; ) {
        const n = Math.min(size - filled, chunk.length - at);
        frame.set(chunk.subarray(at, at + n), filled); filled += n; at += n;
        if (filled < size) continue;
        if (index >= v.times.length) throw new DecodeError("more frames were decoded than the clip has times for", "failed");
        yield { index, timeMs: v.times[index]!, data: frame };
        if (stop.aborted) throw stopped()!;
        index++; frame = new Uint8Array(size); filled = 0;
      }
    }
    const end = await closed;
    if (stop.aborted) throw stopped()!;
    if (end.code !== 0) throw new DecodeError(lastLines(err) || end.error?.message || `ffmpeg stopped with code ${end.code}`, "failed");
    if (damaged) throw new DecodeError("the video is damaged: part of it could not be read", "failed");
    if (filled || index !== v.times.length) throw new DecodeError(`${index} frames decoded, ${v.times.length} times listed`, "failed");
  } catch (e) {
    throw stopped() ?? (e instanceof DecodeError ? e : new DecodeError(e instanceof Error ? e.message : "decode failed", "failed"));
  } finally {
    stop.removeEventListener("abort", kill);
    if (child.exitCode === null && child.signalCode === null) kill();
    // The caller may delete the file next, so ffmpeg is gone before this returns.
    await closed;
  }
}
