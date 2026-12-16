/**
 * Scrub-ready video for scroll sites (scroll.md S3; preset from scroll-craft `encode.sh`, MIT). A scrubbed video is
 * seeked on every frame, so it needs a short GOP (a keyframe every 8 frames), no audio and the moov atom first; the
 * frame-0 poster is cut from the same encode so the poster and the first painted video frame are the same picture
 * (no jump when the clip takes over). Local files only, ffmpeg by absolute path with a fixed argv (runTool).
 * Results are cached by the source bytes, so a rebuild does not encode again.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolveFfmpeg } from "./paths";
import { runTool, ToolRunError } from "./run";

/** Longest scrub clip kept (seconds) and widest frame (px): a scroll act never needs more. */
export const SCRUB_MAX_SECONDS = 30;
export const SCRUB_MAX_WIDTH = 1920;
/** Bump when the arguments change, so cached files are made again. */
export const SCRUB_PRESET = "gop8-v1";

export class ScrubEncodeError extends Error {}

/** ffmpeg arguments for the scrub encode. */
export function scrubEncodeArgs(input: string, output: string): string[] {
  return [
    "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
    "-i", input,
    "-t", String(SCRUB_MAX_SECONDS),
    "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1",
    // Width rounded down to even as -2 does for the height: libx264 4:2:0 refuses an odd width (853 px). An even
    // source encodes as before, and an odd one never reached the cache, so SCRUB_PRESET stays (audit wave 3).
    "-vf", `scale='trunc(min(${SCRUB_MAX_WIDTH},iw)/2)*2':-2:flags=lanczos,format=yuv420p`,
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-profile:v", "high",
    "-g", "8", "-keyint_min", "8", "-sc_threshold", "0", "-bf", "0",
    "-movflags", "+faststart",
    "-f", "mp4", output,
  ];
}

/** ffmpeg arguments for the frame-0 poster of an encoded clip. */
export function scrubPosterArgs(video: string, output: string): string[] {
  return ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", video, "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "-q:v", "3", output];
}

async function fileHash(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex").slice(0, 24);
}

export interface ScrubEncoded {
  video: string;
  poster: string;
}

/**
 * Encode `file` for scrubbing into `cacheDir` (`scrub-<hash>.mp4` + `.jpg`), or return the cached pair. Throws
 * ScrubEncodeError when ffmpeg is missing or fails.
 */
export async function encodeScrubVideo(file: string, cacheDir: string, opts: { timeoutMs?: number; ffmpeg?: string } = {}): Promise<ScrubEncoded> {
  const ffmpeg = opts.ffmpeg ?? resolveFfmpeg()?.ffmpeg;
  if (!ffmpeg) throw new ScrubEncodeError("ffmpeg is not installed");
  const key = `scrub-${await fileHash(file)}-${SCRUB_PRESET}`;
  const video = join(cacheDir, `${key}.mp4`);
  const poster = join(cacheDir, `${key}.jpg`);
  if (existsSync(video) && existsSync(poster)) return { video, poster };
  mkdirSync(cacheDir, { recursive: true });
  const tmp = join(cacheDir, `.${key}-${process.pid}-${Date.now()}`);
  try {
    await runTool(ffmpeg, scrubEncodeArgs(file, `${tmp}.mp4`), { timeoutMs: opts.timeoutMs ?? 180_000 });
    await runTool(ffmpeg, scrubPosterArgs(`${tmp}.mp4`, `${tmp}.jpg`), { timeoutMs: 30_000 });
    renameSync(`${tmp}.mp4`, video);
    renameSync(`${tmp}.jpg`, poster);
    return { video, poster };
  } catch (e) {
    if (e instanceof ToolRunError) throw new ScrubEncodeError(`the video could not be made scrub-ready (${e.reason})`);
    throw e;
  } finally {
    rmSync(`${tmp}.mp4`, { force: true });
    rmSync(`${tmp}.jpg`, { force: true });
  }
}
