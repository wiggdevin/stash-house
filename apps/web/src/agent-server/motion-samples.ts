import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolveFfmpeg } from "@stash/maker/clip";
import { UPLOAD_MAX_BYTES, type MotionWindow } from "@stash/schema";

export const VIEW_VIDEO_MAX_PIXELS = 16_777_216;
export const VIEW_VIDEO_FORMAT_WHITELIST = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,gif";
const LIMIT = 1800;
const PIXELS = 32 * 18;

export type MotionEvidence =
  | { kind: "still"; reason: string }
  | {
      kind: "sampled";
      columns: number;
      frameTimesMs: number[];
      analyzedFrames: number;
      largestChangesMs: number[];
      lastFrameMs: number;
      coverage: "clip" | "window" | "partial";
      resumeAtMs?: number;
    };

function decode(bin: string, args: string[], signal: AbortSignal): Promise<{ stdout: Buffer; stderr: Buffer }> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      encoding: "buffer", signal, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 4_000_000,
      env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv,
    }, (err, stdout, stderr) => err ? reject(err) : resolve({ stdout, stderr }));
  });
}

// Adjacent-frame differences on small RGB previews highlight short changes between regular samples.
// Keep the first and last decoded frames, and preserve source order even for variable frame rates.
function choose(data: Buffer, count: number) {
  const scores: { frame: number; score: number }[] = [];
  const stride = PIXELS * 3;
  for (let frame = 1; frame < count; frame++) {
    let score = 0;
    for (let i = frame * stride; i < (frame + 1) * stride; i++) score += Math.abs(data[i]! - data[i - stride]!);
    if (score > stride) scores.push({ frame, score });
  }
  scores.sort((a, b) => b.score - a.score);
  const peaks = scores.slice(0, 4).map((s) => s.frame);
  const chosen = new Set(peaks);
  for (let i = 0; i < 12; i++) chosen.add(Math.round(i * (count - 1) / 11));
  // Fill the widest remaining gaps, including every frame when there are at most 16.
  while (chosen.size < Math.min(count, 16)) {
    const sorted = Array.from(chosen).sort((a, b) => a - b);
    let gap = 0, midpoint = 0;
    for (let i = 1; i < sorted.length; i++) {
      const left = sorted[i - 1]!, width = sorted[i]! - left;
      if (width > gap) { gap = width; midpoint = left + Math.floor(width / 2); }
    }
    chosen.add(midpoint);
  }
  return { frames: Array.from(chosen).sort((a, b) => a - b), peaks };
}

export type MotionSample = { jpeg: Buffer; motion: Extract<MotionEvidence, { kind: "sampled" }> };
/** `empty`: ffmpeg decoded the window without error and found no frame in it. */
type Core = MotionSample | "unavailable" | "too_large" | "empty" | null;

/**
 * `inside`: report each frame time floored to the whole millisecond (and kept below `endMs`), so every time is inside
 * the half-open window. Off, times are rounded to the nearest millisecond (view_items' behaviour, unchanged).
 */
async function sample(file: string, window: MotionWindow | undefined, signal: AbortSignal | undefined, maxBytes: number, inside = false): Promise<Core> {
  const tools = resolveFfmpeg();
  if (!tools) return "unavailable";
  if ((await stat(file)).size > maxBytes) return "too_large";
  const timeout = AbortSignal.timeout(15_000);
  const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const start = window?.startMs ?? 0;
  const input = [
    "-hide_banner", "-nostdin", "-nostats", "-xerror", "-threads", "2", "-filter_threads", "1",
    "-max_pixels", String(VIEW_VIDEO_MAX_PIXELS), "-protocol_whitelist", "file", "-format_whitelist", VIEW_VIDEO_FORMAT_WHITELIST,
    ...(start ? ["-ss", String(start / 1000)] : []),
    "-i", `file:${file}`, "-map", "0:V:0", "-an", "-sn", "-dn",
  ];
  const trim = window ? `trim=end=${(window.endMs - start) / 1000},` : "";
  const scan = await decode(tools.ffmpeg, [
    ...input, "-vf", trim + "scale=32:18,format=rgb24,showinfo=checksum=0",
    "-frames:v", String(LIMIT + 1), "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1",
  ], stop);
  const decoded = scan.stdout.length / (PIXELS * 3);
  const log = scan.stderr.toString();
  const frameLine = /^\[Parsed_showinfo_[^\n]*?\] +n:\s*\d+ +pts:\s*-?\d+ +pts_time:([-\d.e+]+)/gm;
  // A window past the end or between two frames: the filter graph was configured and ran, and no frame reached it.
  if (window && decoded === 0 && !frameLine.test(log) && /^\[Parsed_showinfo_[^\n]*?\] config in /m.test(log)) return "empty";
  frameLine.lastIndex = 0;
  if (!Number.isInteger(decoded) || decoded < (window ? 1 : 2) || decoded > LIMIT + 1) return null;
  // The 1e-6 absorbs binary error in the printed seconds (0.29 * 1000 is 289.99999999999997).
  const ms = inside ? (s: number) => Math.min(start + Math.floor(s * 1000 + 1e-6), window ? window.endMs - 1 : Infinity) : (s: number) => start + Math.round(s * 1000);
  const times = Array.from(log.matchAll(frameLine), (m) => ms(Number(m[1])));
  if (times.length < decoded || times.some((t, i) => !Number.isSafeInteger(t) || t < start || (i && t < times[i - 1]!))) return null;
  const count = Math.min(decoded, LIMIT);
  const { frames, peaks } = choose(scan.stdout, count);
  const columns = Math.ceil(Math.sqrt(frames.length));
  const rows = Math.ceil(frames.length / columns);
  const size = Math.floor(512 / columns) * 2;
  const select = frames.map((n) => `eq(n\\,${n})`).join("+");
  const grid = await decode(tools.ffmpeg, [
    ...input, "-v", "error", "-vf", trim + `select=${select},scale=${size}:${size}:force_original_aspect_ratio=decrease,` +
      `pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=${columns}x${rows}:nb_frames=${frames.length}`,
    "-frames:v", "1", "-q:v", "4", "-f", "mjpeg", "pipe:1",
  ], stop);
  const motion: MotionSample["motion"] = {
    kind: "sampled", columns, frameTimesMs: frames.map((n) => times[n]!), analyzedFrames: count,
    largestChangesMs: peaks.map((n) => times[n]!), lastFrameMs: times[count - 1]!,
    coverage: decoded > LIMIT ? "partial" : window ? "window" : "clip",
    ...(decoded > LIMIT ? { resumeAtMs: times[LIMIT]! } : {}),
  };
  return { jpeg: grid.stdout, motion };
}

/** Call only after authorized store/library media resolution. No URLs or caller-supplied ffmpeg switches. */
export async function sampleMotion(file: string, window?: MotionWindow, signal?: AbortSignal) {
  const out = await sample(file, window, signal, UPLOAD_MAX_BYTES);
  return out && typeof out === "object" ? out : null;
}

export type MotionSampleResult = ({ ok: true } & MotionSample) | { ok: false; reason: "unavailable" | "too_large" | "window_empty" | "failed" };
/**
 * The same sampling, typed for view_live_motion, with every time floored to the whole millisecond inside the window: no tools, a file over `maxBytes`, a window with no frame, or any other
 * failure (decode error, timeout, malformed output). Never carries ffmpeg's text. Rejects only when `signal` aborts.
 */
export async function sampleMotionResult(file: string, window?: MotionWindow, signal?: AbortSignal, maxBytes = UPLOAD_MAX_BYTES): Promise<MotionSampleResult> {
  let out: Core;
  try { out = await sample(file, window, signal, maxBytes, true); }
  catch (e) { if (signal?.aborted) throw e; return { ok: false, reason: "failed" }; }
  if (out === "unavailable" || out === "too_large") return { ok: false, reason: out };
  if (out === "empty") return { ok: false, reason: "window_empty" };
  return out ? { ok: true, ...out } : { ok: false, reason: "failed" };
}
