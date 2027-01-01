import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";

const DEFAULT_FFMPEG = "/opt/homebrew/bin/ffmpeg", DEFAULT_FFPROBE = "/opt/homebrew/bin/ffprobe";
export const FFMPEG_MISSING = "ffmpeg is not installed (put ffmpeg and ffprobe on PATH, or set STASH_FFMPEG_PATH and STASH_FFPROBE_PATH)";
type Vars = Partial<Record<"STASH_FFMPEG_PATH" | "STASH_FFPROBE_PATH" | "PATH", string>>;
const isProgram = (p: string): boolean => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
/** The explicit setting, then the default, then each folder on PATH. A path that is not absolute is passed over, so the folder a run starts in never decides which program runs. */
const pick = (name: string, override: string | undefined, fallback: string, path: string | undefined, exists: (p: string) => boolean): string | null =>
  [override ?? "", fallback, ...(path ?? "").split(delimiter).map((dir) => join(dir, name))].find((p) => isAbsolute(p) && exists(p)) ?? null;
export function resolveFfmpeg(vars: Vars = process.env as Vars, exists: (p: string) => boolean = isProgram): { ffmpeg: string; ffprobe: string } | null {
  const ffmpeg = pick("ffmpeg", vars.STASH_FFMPEG_PATH, DEFAULT_FFMPEG, vars.PATH, exists), ffprobe = pick("ffprobe", vars.STASH_FFPROBE_PATH, DEFAULT_FFPROBE, vars.PATH, exists);
  return ffmpeg && ffprobe ? { ffmpeg, ffprobe } : null;
}

export class ClipUnavailableError extends Error {}
export class ClipBusyError extends Error {}
export class ClipInputError extends Error {}
export interface RunOptions { timeoutMs: number; signal?: AbortSignal; onStdout?: (chunk: string) => void; maxBuffer?: number; }
export class ToolRunError extends Error { constructor(message: string, readonly reason: "timeout" | "aborted" | "failed", readonly stderr: string) { super(message); } }
export const lastLines = (s: string, n = 3): string => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-n).join(" | ").slice(0, 500);

export function runTool(bin: string, args: readonly string[], opts: RunOptions): Promise<{ stdout: string; stderr: string }> {
  if (!isAbsolute(bin)) return Promise.reject(new ToolRunError("tool path must be absolute", "failed", ""));
  return new Promise((resolve, reject) => {
    let settled = false, callbackErr: unknown = null;
    const finishResolve = (val: { stdout: string; stderr: string }) => { if (!settled) { settled = true; resolve(val); } };
    const finishReject = (err: unknown) => { if (!settled) { settled = true; reject(err); } };
    const child = execFile(bin, [...args], { timeout: opts.timeoutMs, killSignal: "SIGKILL", signal: opts.signal, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024, windowsHide: true, env: { LANG: "C" } as unknown as NodeJS.ProcessEnv }, (err, stdout, stderr) => {
      if (callbackErr !== null) return finishReject(callbackErr);
      if (!err) return finishResolve({ stdout, stderr });
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return failed(err, stderr);
      // A cancel only asks the program to end, and until it is gone it can still write. So it is killed and waited for, but not without end.
      const over = setTimeout(() => failed(err, stderr), 5_000);
      child.once("exit", () => { clearTimeout(over); failed(err, stderr); }); child.kill("SIGKILL");
    });
    const failed = (err: Error, stderr: string) => {
      if (callbackErr !== null) return finishReject(callbackErr);
      const tail = lastLines(String(stderr ?? ""));
      if (opts.signal?.aborted) return finishReject(new ToolRunError("render cancelled", "aborted", tail));
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      if (e.killed && e.signal === "SIGKILL") return finishReject(new ToolRunError("render timed out", "timeout", tail));
      finishReject(new ToolRunError(tail || e.message, "failed", tail));
    };
    if (opts.onStdout) {
      child.stdout?.on("data", (c: Buffer | string) => {
        if (callbackErr !== null || settled) return;
        try { opts.onStdout!(String(c)); }
        catch (e) {
          callbackErr = e;
          if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
            const over = setTimeout(() => finishReject(e), 5_000);
            child.once("exit", () => { clearTimeout(over); finishReject(e); });
            try { child.kill("SIGKILL"); } catch { clearTimeout(over); finishReject(e); }
          } else {
            finishReject(e);
          }
        }
      });
    }
  });
}

export function parseProgress(buffer: string, totalS: number): { progress: number | null; rest: string } {
  const lines = buffer.split("\n"), rest = lines.pop() ?? "";
  let progress: number | null = null;
  for (const raw of lines) {
    const [key, value] = raw.trim().split("=", 2);
    if (key === "progress" && value === "end") progress = 1;
    else if ((key === "out_time_us" || key === "out_time_ms") && value && /^\d+$/.test(value) && totalS > 0) progress = Math.max(0, Math.min(1, Number(value) / 1_000_000 / totalS));
  }
  return { progress, rest };
}
export function progressStdout(totalS: number, onProgress?: (fraction: number) => void): (chunk: string) => void {
  let buf = "";
  return (chunk) => { const r = parseProgress(buf + chunk, totalS); buf = r.rest; if (r.progress !== null) onProgress?.(Math.min(0.99, r.progress)); };
}
export const timeLeft = (deadline: number) => () => { const ms = deadline - Date.now(); if (ms <= 0) throw new ToolRunError("the render ran out of time", "timeout", ""); return ms; };

const ProbeJson = z.object({
  streams: z.array(z.object({
    codec_type: z.string().optional(), codec_name: z.string().optional(), pix_fmt: z.string().optional(),
    width: z.number().optional(), height: z.number().optional(), duration: z.string().optional(),
    nb_frames: z.string().optional(), avg_frame_rate: z.string().optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })).default([]),
  format: z.object({ duration: z.string().optional(), size: z.string().optional(), format_name: z.string().optional() }).optional(),
});
export interface MediaProbe { durationS: number | null; width: number | null; height: number | null; hasVideo: boolean; hasAudio: boolean; videoCodec: string | null; audioCodec: string | null; pixelFormat: string | null; formatName: string | null; /** How long the pictures last, when the file says: the sound may run longer. */ pictureS?: number | null; /** Video frame count when reported by the container. */ frames?: number | null; /** Average video frame rate (fps) when reported. */ fps?: number | null; /** Language tag per audio stream, in stream order. */ audioLanguages?: (string | null)[]; /** More than one picture track, or captions: a re-encode would have to choose. */ extras?: boolean; }
const toNum = (s: string | undefined): number | null => { const n = s === undefined ? NaN : Number(s); return Number.isFinite(n) ? n : null; };
const toFps = (s: string | undefined): number | null => {
  if (!s) return null;
  const [n, d = "1"] = s.split("/"), a = Number(n), b = Number(d);
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0 ? a / b : null;
};
export function parseProbe(json: unknown): MediaProbe {
  const p = ProbeJson.parse(json), v = p.streams.find((s) => s.codec_type === "video"), audios = p.streams.filter((s) => s.codec_type === "audio"), a = audios[0];
  const frames = toNum(v?.nb_frames);
  return { durationS: toNum(p.format?.duration) ?? toNum(v?.duration), width: v?.width ?? null, height: v?.height ?? null, hasVideo: Boolean(v), hasAudio: Boolean(a), videoCodec: v?.codec_name ?? null, audioCodec: a?.codec_name ?? null, pixelFormat: v?.pix_fmt ?? null, formatName: p.format?.format_name ?? null,
    pictureS: toNum(v?.duration), frames: frames && frames > 0 ? Math.round(frames) : null, fps: toFps(v?.avg_frame_rate),
    audioLanguages: audios.map((s) => s.tags?.language ?? null),
    extras: p.streams.filter((s) => s.codec_type === "video").length > 1 || p.streams.some((s) => s.codec_type === "subtitle") };
}
export async function probeMedia(ffprobe: string, absPath: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<MediaProbe> {
  const { stdout } = await runTool(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-protocol_whitelist", "file", `file:${absPath}`], { timeoutMs: opts.timeoutMs ?? 20_000, signal: opts.signal, maxBuffer: 4 * 1024 * 1024 });
  return parseProbe(JSON.parse(stdout));
}
