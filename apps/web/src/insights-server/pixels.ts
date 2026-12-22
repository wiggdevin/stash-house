import { execFile } from "node:child_process";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveFfmpeg } from "@stash/maker/clip";
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { VIEW_VIDEO_MAX_PIXELS } from "@/agent-server/motion-samples";
import { dhash, FRAME_SIDE, kmeansPalette, visualDescriptor } from "./vision";
import type { PaletteEntry } from "./query";

/**
 * Pixel stage: ffmpeg decodes one frame inside the same bounds as the motion sampler (pixel cap, file protocol only,
 * two threads, 15 s, SIGKILL, bare PATH), plus the still-image demuxers. Anything else is refused as bad input.
 */
export const INSIGHT_FORMAT_WHITELIST = "png_pipe,jpeg_pipe,webp_pipe,gif,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm";
export const CAPTION_SIDE = 512;
const TIMEOUT_MS = 15_000;

export class BadMediaError extends Error { readonly code = "bad_media"; }
/** ffmpeg is not installed or not runnable here: nothing is wrong with the item, try again later. */
export class DecoderUnavailableError extends Error { readonly code = "decoder_unavailable"; }
const tools = () => { const t = resolveFfmpeg(); if (!t) throw new DecoderUnavailableError("ffmpeg unavailable"); return t; };

export interface PixelResult {
  width: number;
  height: number;
  palette: PaletteEntry[];
  descriptor: number[];
  dhash: string;
}

function run(bin: string, args: string[], signal: AbortSignal | undefined, maxBuffer: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: "buffer", signal, timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv },
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}
const BOUNDS = ["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "2", "-filter_threads", "1", "-protocol_whitelist", "file", "-format_whitelist", INSIGHT_FORMAT_WHITELIST, "-max_pixels", String(VIEW_VIDEO_MAX_PIXELS)];

/**
 * The demuxer to name for this file. ffmpeg scores a file called .jpg higher as "image2" (its numbered-sequence
 * reader, which is not allowed here) than as a JPEG, so a JPEG is told by its first bytes and read as one. Every other
 * allowed type is recognised by content.
 */
async function demuxer(file: string): Promise<string[]> {
  const head = Buffer.alloc(3), fd = await open(file, "r");
  try { await fd.read(head, 0, 3, 0); } finally { await fd.close(); }
  return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff ? ["-f", "jpeg_pipe"] : [];
}

async function guard<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (signal?.aborted) throw signal.reason ?? e;
    if (e instanceof DecoderUnavailableError || (e as NodeJS.ErrnoException).code === "ENOENT") throw new DecoderUnavailableError("ffmpeg unavailable");
    throw new BadMediaError("media could not be decoded");
  }
}

export async function probeSize(file: string, signal?: AbortSignal): Promise<{ width: number; height: number }> {
  const { ffprobe } = tools();
  return guard(signal, async () => {
    const out = await run(ffprobe, ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", INSIGHT_FORMAT_WHITELIST, "-max_pixels", String(VIEW_VIDEO_MAX_PIXELS),
      "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", ...(await demuxer(file)), file], signal, 64 * 1024);
    const s = (JSON.parse(out.toString("utf8")) as { streams?: Array<{ width?: number; height?: number }> }).streams?.[0];
    if (!s?.width || !s.height || s.width * s.height > VIEW_VIDEO_MAX_PIXELS) throw new Error("no frame");
    return { width: s.width, height: s.height };
  });
}

/** One FRAME_SIDE x FRAME_SIDE rgb24 frame (the first frame for motion). */
export async function decodeFrame(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  const { ffmpeg } = tools(), bytes = FRAME_SIDE * FRAME_SIDE * 3;
  return guard(signal, async () => {
    const out = await run(ffmpeg, [...BOUNDS, ...(await demuxer(file)), "-i", file, "-frames:v", "1", "-vf", `scale=${FRAME_SIDE}:${FRAME_SIDE}:flags=area,format=rgb24`, "-f", "rawvideo", "pipe:1"], signal, bytes + 1024);
    if (out.length !== bytes) throw new Error("short frame");
    return new Uint8Array(out);
  });
}

/** A JPEG no larger than CAPTION_SIDE on its long side, for the caption model. */
export async function captionJpeg(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  const { ffmpeg } = tools();
  return guard(signal, async () => {
    const vf = `scale='min(${CAPTION_SIDE},iw)':'min(${CAPTION_SIDE},ih)':force_original_aspect_ratio=decrease:flags=area,format=yuvj420p`;
    const out = await run(ffmpeg, [...BOUNDS, ...(await demuxer(file)), "-i", file, "-frames:v", "1", "-vf", vf, "-q:v", "4", "-f", "mjpeg", "pipe:1"], signal, 2_000_000);
    if (out.length < 100) throw new Error("empty jpeg");
    return new Uint8Array(out);
  });
}

export async function pixelStage(file: string, signal?: AbortSignal): Promise<PixelResult> {
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) throw new BadMediaError("media file missing");
  if (st.size > UPLOAD_MAX_BYTES * 4) throw new BadMediaError("media too large");
  const { width, height } = await probeSize(file, signal);
  const frame = await decodeFrame(file, signal);
  return { width, height, palette: kmeansPalette(frame), descriptor: visualDescriptor(frame), dhash: dhash(frame) };
}

/** Runs fn with the bytes written to a private temp file (ffmpeg reads files only). */
export async function withTempFile<T>(bytes: Uint8Array, fn: (file: string) => Promise<T>): Promise<T> {
  if (bytes.byteLength > UPLOAD_MAX_BYTES) throw new BadMediaError("image too large");
  const dir = await mkdtemp(join(tmpdir(), "stash-insight-"));
  try {
    const file = join(dir, "input");
    await writeFile(file, bytes, { mode: 0o600 });
    return await fn(file);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
