import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { probeMedia, resolveFfmpeg, runTool, ToolRunError, type MediaProbe } from "./run";

export const SCRUB_MAX_SECONDS = 30, SCRUB_PRESET = "gop8-v2";
const SCRUB_MAX_WIDTH = 1920;
export class ScrubEncodeError extends Error {}
export interface ScrubEncoded { video: string; poster: string; }
export const scrubEncodeArgs = (input: string, output: string): string[] => [
  "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", input, "-t", String(SCRUB_MAX_SECONDS), "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1",
  "-vf", `scale='trunc(min(${SCRUB_MAX_WIDTH},iw)/2)*2':-2:flags=lanczos,format=yuv420p`, "-c:v", "libx264", "-preset", "medium", "-crf", "25", "-profile:v", "high",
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
const LIGHT_PRESET = "light-v2", HEAVY_BITS_PER_SECOND = 2_500_000, LIGHTEN_MAX_SECONDS = 60, LIGHTEN_MAX_SHARE = 0.8;
/** A film that plays everywhere but arrives too slowly on a phone or weak Wi-Fi, where it sits frozen on its first picture. Only plain H.264 with one picture track and no captions: a WebM may be see-through, and H.264 cannot keep that. */
export const isHeavyFilm = (p: MediaProbe, bytes: number): boolean =>
  p.videoCodec === "h264" && p.pixelFormat === "yuv420p" && !p.extras && p.durationS !== null && p.durationS > 0 && p.durationS <= LIGHTEN_MAX_SECONDS && (bytes * 8) / p.durationS > HEAVY_BITS_PER_SECOND;
/** Same picture size, and every sound track as it was with its language. All container, chapter and stream metadata (such as location or handler names) stay out of the copy, restoring only audio language tags. */
export const lightEncodeArgs = (input: string, output: string, audioLanguages: readonly (string | null)[] = []): string[] => [
  "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y", "-i", input, "-map", "0:v:0", "-map", "0:a?", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
  ...audioLanguages.flatMap((lang, i) => (lang ? [`-metadata:s:a:${i}`, `language=${lang}`] : [])),
  "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-profile:v", "high", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", "-f", "mp4", output,
];
/** Same picture size, and no picture missing: match exact frame count when reported, or a frame-rate-aware duration tolerance otherwise. A film stored on its side comes back upright, so the sides may trade places. */
const sameFilm = (a: MediaProbe, b: MediaProbe): boolean => {
  const sides = (p: MediaProbe) => [p.width ?? 0, p.height ?? 0].sort((x, y) => x - y).join();
  const near = (x: number | null, y: number | null, s: number) => x !== null && y !== null && Math.abs(x - y) <= s;
  const framesMatch = a.frames && b.frames ? a.frames === b.frames : true;
  const picTol = a.fps && a.fps > 0 ? Math.min(0.01, 0.5 / a.fps) : 0.01;
  return sides(a) === sides(b) && framesMatch && near(a.durationS, b.durationS, 0.1) && near(a.pictureS ?? a.durationS, b.pictureS ?? b.durationS, picTol);
};
/** A clearly lighter copy of a heavy film, or null to serve the film as it is. The film already plays, so nothing that goes wrong here may cost the build. */
async function lighterFilm(bins: { ffmpeg: string; ffprobe: string }, file: string, probe: MediaProbe, cacheDir: string, timeoutMs: number): Promise<string | null> {
  let tmp: string | null = null;
  try {
    const key = `light-${await fileHash(file)}-${LIGHT_PRESET}`, video = join(cacheDir, `${key}.mp4`);
    if (!existsSync(video)) {
      mkdirSync(cacheDir, { recursive: true });
      tmp = join(cacheDir, `.${key}-${process.pid}-${Date.now()}.mp4`);
      await runTool(bins.ffmpeg, lightEncodeArgs(file, tmp, probe.audioLanguages), { timeoutMs });
      if (!sameFilm(probe, await probeMedia(bins.ffprobe, tmp))) return null;
      renameSync(tmp, video);
    }
    return statSync(video).size <= statSync(file).size * LIGHTEN_MAX_SHARE ? video : null;
  } catch { return null; }
  finally { if (tmp) try { rmSync(tmp, { force: true }); } catch { /* a leftover file never costs the build */ } }
}
const REMUX_PRESET = "remux-v1";
const remuxArgs = (input: string, output: string): string[] => [
  "-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", input, "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-c", "copy", "-movflags", "+faststart", "-f", "mp4", output,
];
async function remuxToMp4(bins: { ffmpeg: string }, file: string, cacheDir: string, timeoutMs: number): Promise<string | null> {
  let tmp: string | null = null;
  try {
    const key = `remux-${await fileHash(file)}-${REMUX_PRESET}`, video = join(cacheDir, `${key}.mp4`);
    if (existsSync(video)) return video;
    mkdirSync(cacheDir, { recursive: true });
    tmp = join(cacheDir, `.${key}-${process.pid}-${Date.now()}.mp4`);
    await runTool(bins.ffmpeg, remuxArgs(file, tmp), { timeoutMs });
    renameSync(tmp, video);
    return video;
  } catch { return null; }
  finally { if (tmp) try { rmSync(tmp, { force: true }); } catch {} }
}

/** A copy of a film for the page to serve: one every browser can play, or, unless `lighten` is false, a clearly lighter one. Null when the film is best served as it is. Throws when a film that may not play cannot be checked or converted. */
export async function encodePlayVideo(file: string, cacheDir: string, opts: { timeoutMs?: number; lighten?: boolean } = {}): Promise<string | null> {
  const bins = resolveFfmpeg();
  if (!bins) throw new ScrubEncodeError("ffmpeg is not installed");
  let probe: MediaProbe;
  try { probe = await probeMedia(bins.ffprobe, file); } catch { throw new ScrubEncodeError("the film could not be read"); }
  if (!probe.hasVideo) throw new ScrubEncodeError("the film has no picture");
  if (playsEverywhere(probe)) {
    const lighter = opts.lighten !== false && isHeavyFilm(probe, statSync(file).size) ? await lighterFilm(bins, file, probe, cacheDir, opts.timeoutMs ?? 60_000) : null;
    if (lighter) return lighter;
    if (extname(file).toLowerCase() === ".mov") return remuxToMp4(bins, file, cacheDir, opts.timeoutMs ?? 60_000);
    return null;
  }
  const key = `play-${await fileHash(file)}-${PLAY_PRESET}`, video = join(cacheDir, `${key}.mp4`), tmp = join(cacheDir, `.${key}-${process.pid}-${Date.now()}.mp4`);
  if (existsSync(video)) return video;
  mkdirSync(cacheDir, { recursive: true });
  try { await runTool(bins.ffmpeg, playEncodeArgs(file, tmp), { timeoutMs: opts.timeoutMs ?? 180_000 }); renameSync(tmp, video); return video; }
  catch (e) { if (e instanceof ToolRunError) throw new ScrubEncodeError(`the film could not be made playable (${e.reason})`); throw e; }
  finally { rmSync(tmp, { force: true }); }
}
