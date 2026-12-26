/**
 * Moving footage taken out of the reference for a video slot: the video's own frames at its own size and rate, without
 * sound. Which frame is which is counted at the video's rate, as everywhere else in the Motion Studio.
 */
import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import { resolveFfmpeg, runTool, ToolRunError } from "../clip/run";
import { openVideo } from "./measure/decode";

/** What one hand-in may ask for. `short` is how many frames a file may hold less than its length says. */
export const FOOTAGE_LIMITS = { maxFrames: 7_200, maxBytes: 150 * 1024 * 1024, maxPixels: 16_777_216, short: 2 } as const;
const FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,gif";
/** `left`, `top`, `width` and `height` are whole pixels of the video as it is shown, and both sizes are even. */
export interface FootageCut { out: string; frame: number; frames: number; left: number; top: number; width: number; height: number }
export interface FootageInput {
  file: string; width: number; height: number; fps: number;
  cuts: readonly FootageCut[];
  /** Rewritten after every cut, so that what is done counts even when time runs out. */
  report: string;
}
/** One for each cut that was tried, in order. `why` says why there is no file. */
export type FootageResult = { frames: number; bytes: number } | { why: string };

/** Whether the colours have to be converted. A file that names no matrix is read as BT.709, as browsers do, and one in BT.709 is left alone: going through RGB would clip its strongest colours. */
async function converts(ffprobe: string, file: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  const { stdout } = await runTool(ffprobe, ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", FORMATS, "-select_streams", "V:0", "-show_entries", "stream=color_space,color_range,pix_fmt", "-of", "json", `file:${file}`], { timeoutMs, signal });
  const s = (JSON.parse(stdout) as { streams?: { color_space?: string; color_range?: string; pix_fmt?: string }[] }).streams?.[0] ?? {};
  return !["bt709", "unknown", undefined].includes(s.color_space) || s.color_range === "pc" || /^(?:yuvj|rgb|bgr|gbr|pal8|argb|abgr|gray)/.test(s.pix_fmt ?? "");
}
/** Every eighth frame is whole and none looks ahead, so a player reaches any of them at once. */
export const footageArgs = (v: Pick<FootageInput, "file" | "width" | "height" | "fps">, convert: boolean, c: FootageCut, out: string, maxBytes: number): string[] => [
  "-nostdin", "-hide_banner", "-v", "error", "-y", "-max_pixels", String(FOOTAGE_LIMITS.maxPixels), "-protocol_whitelist", "file", "-format_whitelist", FORMATS,
  "-i", `file:${v.file}`, "-map", "0:V:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
  "-vf", [
    // The frames are laid out evenly before any is left out: where the video holds a picture over a gap in its times, seeking would start with the next one. The last one is held for a frame or two that rounding asks for past the end.
    "setpts=PTS-STARTPTS", `fps=${v.fps}`, `trim=start_frame=${c.frame}:end_frame=${c.frame + c.frames}`, "setpts=PTS-STARTPTS", `tpad=stop_mode=clone:stop=${FOOTAGE_LIMITS.short}`, `scale=${v.width}:${v.height}:flags=bicubic+accurate_rnd+full_chroma_int${convert ? ":out_color_matrix=bt709:out_range=tv" : ""}`, "format=yuv444p", `crop=${c.width}:${c.height}:${c.left}:${c.top}:exact=1`, "setsar=1", "format=yuv420p", "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv"].join(","),
  "-frames:v", String(c.frames), "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-profile:v", "high", "-g", "8", "-keyint_min", "8", "-sc_threshold", "0", "-bf", "0",
  "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-movflags", "+faststart", "-fs", String(maxBytes), "-f", "mp4", out,
];

/** Cuts one after the other. A cut that fails leaves no file and does not stop the others; running out of time or being stopped does. */
export async function cutFootage(input: FootageInput, opts: { signal?: AbortSignal; timeoutMs: number; onProgress?: (ratio: number) => void }): Promise<FootageResult[]> {
  const bins = resolveFfmpeg(), until = Date.now() + opts.timeoutMs, done: FootageResult[] = [], all = input.cuts.reduce((n, c) => n + c.frames, 0);
  if (!bins) throw Object.assign(new Error("ffmpeg is not installed"), { reason: "unavailable" });
  const convert = await converts(bins.ffprobe, input.file, opts.timeoutMs, opts.signal);
  let room: number = FOOTAGE_LIMITS.maxBytes, frames = 0;
  for (const c of input.cuts) {
    // A name of its own, so that no file that is already there is written over.
    const tmp = `${c.out}.${randomUUID()}.part`;
    let result: FootageResult;
    try {
      const left = () => { const ms = until - Date.now(); if (ms <= 0) throw new ToolRunError("the cut ran out of time", "timeout", ""); return ms; };
      if (frames + c.frames > FOOTAGE_LIMITS.maxFrames) result = { why: `all footage together may have at most ${FOOTAGE_LIMITS.maxFrames} frames` };
      else {
        await runTool(bins.ffmpeg, footageArgs(input, convert, c, tmp, room), { timeoutMs: left(), signal: opts.signal });
        const { size } = await stat(tmp);
        // Read back before it counts: a file that was cut short must not pass for the footage.
        const made = size < room ? await openVideo(tmp, { bins, signal: opts.signal, until }) : null, step = 1000 / input.fps;
        if (!made) result = { why: "the footage is too large; give a smaller region or a shorter time" };
        else if (made.width !== c.width || made.height !== c.height || made.matrix !== "bt709" || !made.matrixTagged || made.times.length !== c.frames || made.times.some((t, i) => Math.abs(t - i * step) > Math.min(1, step / 4))) result = { why: "the footage did not come out as asked" };
        else { await rename(tmp, c.out); room -= size; frames += c.frames; result = { frames: made.times.length, bytes: size }; }
      }
    } catch (e) {
      const reason = (e as { reason?: unknown }).reason;
      if (opts.signal?.aborted || reason === "timeout" || reason === "cancelled" || reason === "aborted") throw e;
      result = { why: "the footage could not be read" };
    } finally { await rm(tmp, { force: true }); }
    done.push(result);
    // Put in place whole, so that being stopped here cannot cost the cuts before it.
    const report = `${input.report}.${randomUUID()}.part`; try { await writeFile(report, JSON.stringify(done), { mode: 0o600, flag: "wx" }); await rename(report, input.report); } finally { await rm(report, { force: true }); }
    opts.onProgress?.(Math.min(1, frames / Math.max(1, all)));
  }
  return done;
}
