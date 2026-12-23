import { execFile } from "node:child_process";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveFfmpeg } from "@stash/maker/clip";
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { dhash, FRAME_SIDE, kmeansPalette, visualDescriptor } from "./vision";
import type { PaletteEntry } from "./query";

/**
 * Pixel stage: ffmpeg decodes one frame inside bounds like the motion sampler's (pixel cap, file protocol only, two
 * threads, 15 s, SIGKILL, bare PATH), plus the still-image demuxers. Anything else is refused as bad input.
 */
export const INSIGHT_FORMAT_WHITELIST = "png_pipe,jpeg_pipe,webp_pipe,gif,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm";
/** One frame is decoded at a time, so this is higher than the sampler's cap: a phone photo or a long page capture fits. */
export const INSIGHT_MAX_PIXELS = 64_000_000;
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
const BOUNDS = ["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "2", "-filter_threads", "1", "-protocol_whitelist", "file", "-format_whitelist", INSIGHT_FORMAT_WHITELIST, "-max_pixels", String(INSIGHT_MAX_PIXELS)];

/**
 * How to open this file. ffmpeg scores a file called .jpg higher as "image2" (its numbered-sequence reader, which is
 * not allowed here) than as a JPEG, so a JPEG is told by its first bytes and read as one. Every other allowed type is
 * recognised by content. `heif` marks AVIF and its relatives, where one picture can be spread over streams.
 */
async function sniff(file: string): Promise<{ demuxer: string[]; heif: boolean }> {
  const head = Buffer.alloc(12), fd = await open(file, "r");
  try { await fd.read(head, 0, 12, 0); } finally { await fd.close(); }
  const jpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  return { demuxer: jpeg ? ["-f", "jpeg_pipe"] : [], heif: /^ftyp(avi[fs]|mi[af]1|msf1|he[iv][cfsx])/.test(head.toString("latin1", 4, 12)) };
}

type Size = { width?: number; height?: number };
type Probe = { streams?: Size[]; stream_groups?: Array<{ index: number; type?: string; components?: Size[] }> };
interface Layout { width: number; height: number; demuxer: string[]; group: number | null }

/**
 * The size of the whole picture, and the stream group that makes it when a single stream does not. An AVIF can be cut
 * into tiles (a "Tile Grid" group, whose component has the full size) and can keep transparency in a second stream
 * (an "Alpha" group). ffmpeg joins either one with a filter graph of its own and then refuses `-vf`, and its first
 * stream alone would be one corner of a tiled picture. A tiled picture with transparency lists its colour grid first.
 */
async function layout(file: string, signal?: AbortSignal): Promise<Layout> {
  const { ffprobe } = tools(), { demuxer, heif } = await sniff(file);
  const entries = "stream=width,height" + (heif ? ":stream_group=index,type:stream_group_component=width,height" : "");
  const out = await run(ffprobe, ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", INSIGHT_FORMAT_WHITELIST, "-max_pixels", String(INSIGHT_MAX_PIXELS),
    "-select_streams", "v", "-show_entries", entries, "-of", "json", ...demuxer, file], signal, 1024 * 1024);
  const probe = JSON.parse(out.toString("utf8")) as Probe, groups = probe.stream_groups ?? [];
  const grid = groups.find((g) => g.type === "Tile Grid"), alpha = groups.find((g) => g.type?.startsWith("Alpha"));
  const { width, height } = (grid ? grid.components?.[0] : probe.streams?.[0]) ?? {};
  // The decoder's own cap counts one tile at a time, so the assembled size is held to it here.
  if (!width || !height || width * height > INSIGHT_MAX_PIXELS) throw new Error("no frame");
  return { width, height, demuxer, group: (grid ?? alpha)?.index ?? null };
}

/** The arguments that read the first frame through `filter`, from the group that makes the picture if there is one. */
const read = (file: string, l: Layout, filter: string): string[] => [...BOUNDS, ...l.demuxer, "-i", file,
  ...(l.group === null ? ["-vf", filter] : ["-filter_complex", `[0:g:${l.group}]${filter}[out]`, "-map", "[out]"]), "-frames:v", "1"];

async function guard<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) {
    if (signal?.aborted) throw signal.reason ?? e;
    if (e instanceof DecoderUnavailableError || (e as NodeJS.ErrnoException).code === "ENOENT") throw new DecoderUnavailableError("ffmpeg unavailable");
    throw new BadMediaError("media could not be decoded");
  }
}

export const probeSize = (file: string, signal?: AbortSignal): Promise<{ width: number; height: number }> =>
  guard(signal, async () => { const { width, height } = await layout(file, signal); return { width, height }; });

/** One FRAME_SIDE x FRAME_SIDE rgb24 frame (the first frame for motion). */
export async function decodeFrame(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  const { ffmpeg } = tools(), bytes = FRAME_SIDE * FRAME_SIDE * 3;
  return guard(signal, async () => {
    const out = await run(ffmpeg, [...read(file, await layout(file, signal), `scale=${FRAME_SIDE}:${FRAME_SIDE}:flags=area,format=rgb24`), "-f", "rawvideo", "pipe:1"], signal, bytes + 1024);
    if (out.length !== bytes) throw new Error("short frame");
    return new Uint8Array(out);
  });
}

/** A JPEG no larger than CAPTION_SIDE on its long side, for the caption model. */
export async function captionJpeg(file: string, signal?: AbortSignal): Promise<Uint8Array> {
  const { ffmpeg } = tools();
  return guard(signal, async () => {
    const vf = `scale='min(${CAPTION_SIDE},iw)':'min(${CAPTION_SIDE},ih)':force_original_aspect_ratio=decrease:flags=area,format=yuvj420p`;
    const out = await run(ffmpeg, [...read(file, await layout(file, signal), vf), "-q:v", "4", "-f", "mjpeg", "pipe:1"], signal, 2_000_000);
    if (out.length < 100) throw new Error("empty jpeg");
    return new Uint8Array(out);
  });
}

/** Longest side of a converted still: no image model here uses more. */
const STILL_SIDE = 4096, STILL_PNG_MAX = 20 * 1024 * 1024;
/** The whole picture as a PNG in `dir`, or as a JPEG when the PNG would be too large to send. For tools that cannot read AVIF. */
export async function convertStill(file: string, dir: string, signal?: AbortSignal): Promise<{ file: string; mime: "image/png" | "image/jpeg" }> {
  const { ffmpeg } = tools();
  return guard(signal, async () => {
    const l = await layout(file, signal), fit = `scale='min(${STILL_SIDE},iw)':'min(${STILL_SIDE},ih)':force_original_aspect_ratio=decrease:flags=area`;
    const write = async (name: string, format: string, codec: string[]) => {
      const out = join(dir, name);
      await run(ffmpeg, [...read(file, l, `${fit},format=${format}`), ...codec, "-map_metadata", "-1", "-f", "image2", "-update", "1", "-y", out], signal, 64 * 1024);
      return { out, size: (await stat(out)).size };
    };
    const png = await write("source.png", "rgba", ["-c:v", "png"]);
    if (png.size <= STILL_PNG_MAX) return { file: png.out, mime: "image/png" };
    const jpeg = await write("source.jpg", "yuvj420p", ["-c:v", "mjpeg", "-q:v", "2"]);
    return { file: jpeg.out, mime: "image/jpeg" };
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
