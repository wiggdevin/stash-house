/**
 * Where ffmpeg and ffprobe live. Absolute paths only, never a PATH lookup (contract "Clip model"). The default is
 * Homebrew on Apple silicon; `STASH_FFMPEG_PATH` / `STASH_FFPROBE_PATH` may point elsewhere when they are absolute and
 * exist. Missing → null, and the render route answers 503.
 */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

export const DEFAULT_FFMPEG = "/opt/homebrew/bin/ffmpeg";
export const DEFAULT_FFPROBE = "/opt/homebrew/bin/ffprobe";

type Vars = Partial<Record<"STASH_FFMPEG_PATH" | "STASH_FFPROBE_PATH", string>>;

function pick(override: string | undefined, fallback: string, exists: (p: string) => boolean): string | null {
  if (override && isAbsolute(override) && exists(override)) return override;
  return exists(fallback) ? fallback : null;
}

export function resolveFfmpeg(vars: Vars = process.env as Vars, exists: (p: string) => boolean = existsSync): { ffmpeg: string; ffprobe: string } | null {
  const ffmpeg = pick(vars.STASH_FFMPEG_PATH, DEFAULT_FFMPEG, exists);
  const ffprobe = pick(vars.STASH_FFPROBE_PATH, DEFAULT_FFPROBE, exists);
  return ffmpeg && ffprobe ? { ffmpeg, ffprobe } : null;
}

/** ffmpeg is not installed: routes answer 503. */
export class ClipUnavailableError extends Error {}
/** A render is already running on this machine: routes answer 429. */
export class ClipBusyError extends Error {}
/** The timeline cannot be rendered as given (bad source, out of range trim): routes answer 422. */
export class ClipInputError extends Error {}
