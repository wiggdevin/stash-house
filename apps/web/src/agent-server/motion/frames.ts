/** Frames of the video, and labelled pictures made of them. The labels are set as text by the image library, never drawn. */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import sharp, { type OverlayOptions } from "sharp";
import type { MotionSource } from "@stash/data";
import { resolveFfmpeg } from "@stash/maker/clip";
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { AgentHttpError } from "../errors";
import { VIEW_VIDEO_FORMAT_WHITELIST, VIEW_VIDEO_MAX_PIXELS } from "../motion-samples";

/** What every provider takes as one image: Claude and GPT shrink a longer side themselves, the Antigravity hook refuses more bytes. */
export const SHEET_SIDE = 1536, SHEET_MAX_BYTES = 1_400_000;
const POSTER_SIDE = 640, LABEL = 30, GAP = 12, FRAME_TIMEOUT_MS = 15_000, FRAME_GRAB_CONCURRENCY = 4;

/** The frame on screen at `ms`: its number, its own time, and a seek point just before it. Times are whole ms rounded down, as in the preview and the MP4: a key set at a frame's time shows in that frame. A stored length is rounded to a millisecond, so the count is rounded too: 2 frames at 30 a second are 67 ms, not a third frame. */
export function frameAt(ms: number, s: Pick<MotionSource, "fps" | "durationMs">): { frame: number; atMs: number; seek: number } {
  const last = Math.max(0, Math.round((s.durationMs * s.fps) / 1000) - 1), frame = Math.min(last, Math.max(0, Math.ceil(((ms + 1) * s.fps) / 1000 - 1e-6) - 1));
  return frameOf(frame, s.fps);
}
const frameOf = (frame: number, fps: number) => ({ frame, atMs: Math.floor((frame * 1000) / fps + 1e-6), seek: Math.max(0, (frame - 0.5) / fps) });
const NO_FRAME = "no frame", STEP_BACK = 3;

/** The program that reads frames, and the colour matrix to read a file with when the file names none. */
export interface FrameReader { ffmpeg: string; matrix: "bt709" | null }
/**
 * ffmpeg reads a file that names no colour matrix as BT.601. Browsers and the measuring code read it as BT.709, so it is
 * read as that here too: otherwise a maker copies colours from the frames that the video does not show.
 */
const namesMatrix = (ffprobe: string, file: string, signal?: AbortSignal) => new Promise<boolean>((resolve) => {
  execFile(ffprobe, ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", VIEW_VIDEO_FORMAT_WHITELIST, "-select_streams", "V:0", "-show_entries", "stream=color_space,pix_fmt", "-of", "json", `file:${file}`],
    { signal, timeout: FRAME_TIMEOUT_MS, killSignal: "SIGKILL", env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv }, (_, out) => resolve(/"color_space": "(?:bt709|smpte170m|bt470bg|fcc|bt2020n?c|gbr)"|"pix_fmt": "(?:rgb|bgr|gbr|pal8|argb|abgr)/.test(String(out))));
});

const grab = (bin: FrameReader, file: string, seek: number, width: number, height: number, signal: AbortSignal) => new Promise<Buffer>((resolve, reject) => {
  execFile(bin.ffmpeg, [
    "-hide_banner", "-nostdin", "-v", "error", "-threads", "2", "-max_pixels", String(VIEW_VIDEO_MAX_PIXELS), "-protocol_whitelist", "file", "-format_whitelist", VIEW_VIDEO_FORMAT_WHITELIST,
    "-ss", seek.toFixed(6), "-i", `file:${file}`, "-map", "0:V:0", "-frames:v", "1", "-vf", `scale=${width}:${height}${bin.matrix ? `:in_color_matrix=${bin.matrix}` : ""},format=rgb24`, "-f", "rawvideo", "pipe:1",
  ], { encoding: "buffer", signal, timeout: FRAME_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: width * height * 3 + 1024, env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv },
  (err, out) => (err ? reject(err) : out.length === width * height * 3 ? resolve(out) : reject(new Error(out.length ? "short frame" : NO_FRAME))));
});

/** Checks that frames of the file can be read, and gives the program that reads them. */
export async function frameReader(file: string, signal?: AbortSignal): Promise<FrameReader> {
  const tools = resolveFfmpeg();
  if (!tools) throw new AgentHttpError(503, "ffmpeg is not installed on this server, so frames cannot be read");
  const size = await stat(file).catch(() => null);
  if (!size?.isFile()) throw new AgentHttpError(404, "the video file is missing");
  if (size.size > UPLOAD_MAX_BYTES) throw new AgentHttpError(413, "the video file is too large to read frames from");
  return { ffmpeg: tools.ffmpeg, matrix: (await namesMatrix(tools.ffprobe, file, signal)) ? null : "bt709" };
}
export interface Frame { frame: number; atMs: number; /** Rows of RGB, three bytes a pixel. */ pixels: Buffer }
/** One frame at the size asked for. A file can hold a frame or two less than its length says; then the last one it has is the one on screen. */
export async function readFrame(bin: FrameReader, file: string, source: Pick<MotionSource, "fps">, frame: number, width: number, height: number, signal: AbortSignal): Promise<Frame> {
  let at = frameOf(frame, source.fps);
  for (let tries = 0; ; tries++) {
    try { return { frame: at.frame, atMs: at.atMs, pixels: await grab(bin, file, at.seek, width, height, signal) }; }
    catch (e) {
      if (signal.aborted) throw e;
      if ((e as Error).message !== NO_FRAME || tries >= STEP_BACK || at.frame === 0) throw new AgentHttpError(422, `the frame at ${at.atMs} ms could not be read`);
      at = frameOf(at.frame - 1, source.fps);
    }
  }
}

/** Reads multiple frames with bounded parallel concurrency and deduplicates identical target frame numbers. An optional `onFrame` transforms each frame inside its worker so full-res buffers are not retained together. */
export function readFrames(bin: FrameReader, file: string, source: Pick<MotionSource, "fps" | "durationMs">, timesMs: readonly number[], width: number, height: number, signal: AbortSignal): Promise<Frame[]>;
export function readFrames<R>(bin: FrameReader, file: string, source: Pick<MotionSource, "fps" | "durationMs">, timesMs: readonly number[], width: number, height: number, signal: AbortSignal, onFrame: (frame: Frame) => Promise<R> | R): Promise<R[]>;
export async function readFrames<R>(bin: FrameReader, file: string, source: Pick<MotionSource, "fps" | "durationMs">, timesMs: readonly number[], width: number, height: number, signal: AbortSignal, onFrame?: (frame: Frame) => Promise<R> | R): Promise<(Frame | R)[]> {
  if (!timesMs.length) return [];
  const targets = timesMs.map((ms) => frameAt(ms, source).frame);
  const unique = [...new Set(targets)], byFrame = new Map<number, Frame | R>(), abort = new AbortController(), stop = AbortSignal.any([signal, abort.signal]);
  let cursor = 0, hasErr = false, firstErr: unknown = null;
  const worker = async () => {
    try {
      for (;;) {
        stop.throwIfAborted();
        const idx = cursor++; if (idx >= unique.length) return;
        const frame = unique[idx]!;
        const raw = await readFrame(bin, file, source, frame, width, height, stop);
        const value = onFrame ? await onFrame(raw) : raw;
        stop.throwIfAborted();
        byFrame.set(frame, value);
      }
    } catch (e) {
      if (!hasErr) { hasErr = true; firstErr = e; abort.abort(); }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.min(FRAME_GRAB_CONCURRENCY, unique.length) }, worker));
  if (hasErr) throw firstErr;
  return targets.map((frame) => byFrame.get(frame)!);
}

/** A still from the middle of the video, for a small preview. */
export async function posterOf(file: string, source: Omit<MotionSource, "file">, signal: AbortSignal): Promise<Buffer> {
  const scale = Math.min(1, POSTER_SIDE / Math.max(source.width, source.height)), w = Math.max(16, Math.round(source.width * scale)), h = Math.max(16, Math.round(source.height * scale));
  const { pixels } = await readFrame(await frameReader(file, signal), file, source, frameAt(source.durationMs / 2, source).frame, w, h, signal);
  return sharp(pixels, { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
}

/** How much smaller frames must be so that this many fit on one picture. */
export const sheetScale = (columns: number, rows: number, s: Pick<MotionSource, "width" | "height">): number => Math.min(1, (SHEET_SIDE - GAP * (columns + 1)) / columns / s.width, ((SHEET_SIDE - GAP * (rows + 1)) / rows - LABEL) / s.height);
/** Pictures of one size in rows, each with its label above. */
export async function labelled(cells: readonly { label: string; picture: Pick<OverlayOptions, "input" | "raw"> }[], w: number, h: number, columns = Math.ceil(Math.sqrt(cells.length))): Promise<Buffer> {
  const rows = Math.ceil(cells.length / columns);
  const layers = (await Promise.all(cells.map(async ({ label, picture }, i) => {
    const left = GAP + (i % columns) * (w + GAP), top = GAP + Math.floor(i / columns) * (h + LABEL + GAP);
    const text = await sharp({ text: { text: label, font: "sans bold", width: Math.max(w, 90), height: LABEL - 12, rgba: true } }).png().toBuffer();
    return [{ input: text, left, top: top + 4 }, { ...picture, left, top: top + LABEL }] satisfies OverlayOptions[];
  }))).flat();
  const sheet = sharp({ create: { width: Math.max(120, columns * (w + GAP) + GAP), height: rows * (h + LABEL + GAP) + GAP, channels: 3, background: "#ffffff" } }).composite(layers);
  for (const quality of [84, 70, 55]) {
    const jpeg = await sheet.clone().jpeg({ quality }).toBuffer();
    if (jpeg.length <= SHEET_MAX_BYTES) return jpeg;
  }
  throw new AgentHttpError(413, "the frames are too detailed for one picture; ask for fewer times");
}
/** Shows cut pictures to the one who asked for them, on grey, small ones enlarged. What is stored is never this copy. */
export async function cropSheet(crops: readonly { label: string; png: Buffer }[]): Promise<Buffer> {
  const columns = Math.ceil(Math.sqrt(crops.length)), side = Math.min(320, Math.floor((SHEET_SIDE - GAP * (columns + 1)) / columns) - LABEL);
  return labelled(await Promise.all(crops.map(async ({ label, png }) => ({ label, picture: { input: await sharp(png).resize(side, side, { fit: "contain", background: "#808080" }).flatten({ background: "#808080" }).png().toBuffer() } }))), side, side);
}

export async function contactSheet(file: string, source: MotionSource, timesMs: readonly number[], signal: AbortSignal): Promise<{ jpeg: Buffer; frames: { n: number; frame: number; atMs: number }[] }> {
  const bin = await frameReader(file, signal);
  const columns = Math.ceil(Math.sqrt(timesMs.length)), rows = Math.ceil(timesMs.length / columns);
  const scale = sheetScale(columns, rows, source);
  const w = Math.max(16, Math.round(source.width * scale)), h = Math.max(16, Math.round(source.height * scale));
  const frames = await readFrames(bin, file, source, timesMs, w, h, signal);
  const jpeg = await labelled(frames.map((f, i) => ({ label: `${i + 1}   ${f.atMs} ms`, picture: { input: f.pixels, raw: { width: w, height: h, channels: 3 } } })), w, h);
  return { jpeg, frames: frames.map(({ frame, atMs }, i) => ({ n: i + 1, frame, atMs })) };
}
