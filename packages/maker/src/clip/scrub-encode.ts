import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { probeMedia, resolveFfmpeg, runTool, ToolRunError, type MediaProbe } from "./run";

export const SCRUB_MAX_SECONDS = 30, SCRUB_PRESET = "gop8-v1";
const SCRUB_MAX_WIDTH = 1920;
export class ScrubEncodeError extends Error {}
export interface ScrubEncoded { video: string; poster: string; }
export const scrubEncodeArgs = (input: string, output: string): string[] => [
  "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", input, "-t", String(SCRUB_MAX_SECONDS), "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1",
  "-vf", `scale='trunc(min(${SCRUB_MAX_WIDTH},iw)/2)*2':-2:flags=lanczos,format=yuv420p`, "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-profile:v", "high",
  "-g", "8", "-keyint_min", "8", "-sc_threshold", "0", "-bf", "0", "-movflags", "+faststart", "-f", "mp4", output,
];
export const scrubPosterArgs = (video: string, output: string): string[] => ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", video, "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "-q:v", "3", output];

async function fileHash(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex").slice(0, 24);
}
export async function encodeScrubVideo(file: string, cacheDir: string, opts: { timeoutMs?: number; ffmpeg?: string } = {}): Promise<ScrubEncoded> {
  const ffmpeg = opts.ffmpeg ?? resolveFfmpeg()?.ffmpeg;
  if (!ffmpeg) throw new ScrubEncodeError("ffmpeg is not installed");
  const key = `scrub-${await fileHash(file)}-${SCRUB_PRESET}`, video = join(cacheDir, `${key}.mp4`), poster = join(cacheDir, `${key}.jpg`);
  if (existsSync(video) && existsSync(poster)) return { video, poster };
  mkdirSync(cacheDir, { recursive: true });
  const tmp = join(cacheDir, `.${key}-${process.pid}-${Date.now()}`);
  try {
    await runTool(ffmpeg, scrubEncodeArgs(file, `${tmp}.mp4`), { timeoutMs: opts.timeoutMs ?? 180_000 });
    await runTool(ffmpeg, scrubPosterArgs(`${tmp}.mp4`, `${tmp}.jpg`), { timeoutMs: 30_000 });
    renameSync(`${tmp}.mp4`, video); renameSync(`${tmp}.jpg`, poster);
    return { video, poster };
  } catch (e) { if (e instanceof ToolRunError) throw new ScrubEncodeError(`the video could not be made scrub-ready (${e.reason})`); throw e; }
  finally { rmSync(`${tmp}.mp4`, { force: true }); rmSync(`${tmp}.jpg`, { force: true }); }
}

const PLAY_PRESET = "play-v1";
/** Whether every current browser can play the film. HEVC and 10-bit films, which many generators and phones make, stay blank in several. */
export const playsEverywhere = (p: MediaProbe): boolean => {
  const h264 = p.videoCodec === "h264" && (p.pixelFormat === "yuv420p" || p.pixelFormat === "yuvj420p") && [null, "aac", "mp3"].includes(p.audioCodec);
  return h264 || ((p.videoCodec === "vp8" || p.videoCodec === "vp9") && p.pixelFormat === "yuv420p" && [null, "opus", "vorbis"].includes(p.audioCodec));
};
export const playEncodeArgs = (input: string, output: string): string[] => [
  "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", input, "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1",
  "-vf", `scale='trunc(min(${SCRUB_MAX_WIDTH},iw)/2)*2':-2:flags=lanczos,format=yuv420p`, "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-profile:v", "high",
  "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-f", "mp4", output,
];
/** A copy of a film every browser can play, or null when the film already is one. Throws when that cannot be checked or made. */
export async function encodePlayVideo(file: string, cacheDir: string, opts: { timeoutMs?: number } = {}): Promise<string | null> {
  const bins = resolveFfmpeg();
  if (!bins) throw new ScrubEncodeError("ffmpeg is not installed");
  let probe: MediaProbe;
  try { probe = await probeMedia(bins.ffprobe, file); } catch { throw new ScrubEncodeError("the film could not be read"); }
  if (!probe.hasVideo) throw new ScrubEncodeError("the film has no picture");
  if (playsEverywhere(probe)) return null;
  const key = `play-${await fileHash(file)}-${PLAY_PRESET}`, video = join(cacheDir, `${key}.mp4`), tmp = join(cacheDir, `.${key}-${process.pid}-${Date.now()}.mp4`);
  if (existsSync(video)) return video;
  mkdirSync(cacheDir, { recursive: true });
  try { await runTool(bins.ffmpeg, playEncodeArgs(file, tmp), { timeoutMs: opts.timeoutMs ?? 180_000 }); renameSync(tmp, video); return video; }
  catch (e) { if (e instanceof ToolRunError) throw new ScrubEncodeError(`the film could not be made playable (${e.reason})`); throw e; }
  finally { rmSync(tmp, { force: true }); }
}
