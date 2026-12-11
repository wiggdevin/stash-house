/**
 * Poster and duration of a rendered clip for its Made item: ffprobe reads the duration, ffmpeg grabs one JPG frame
 * next to the MP4 (store media only). Any failure gives nulls; saving the clip never fails on its poster.
 */
import { join } from "node:path";
import { insideReal, workspaceMediaPath, openMediaScope } from "@stash/data";
import { probeMedia, resolveFfmpeg, runTool } from "@stash/maker/clip";
import type { MakeOutput, MediaRef, StoreScope } from "@stash/schema";
import type { FileJournal } from "./file-journal";

export interface ClipPoster {
  poster: { media: MediaRef; width: number; height: number } | null;
  durationS: number | null;
}

export interface ClipPosterDeps {
  tools?: { ffmpeg: string; ffprobe: string } | null;
  mediaHome?: string;
  scope?: StoreScope;
  probe?: typeof probeMedia;
  run?: typeof runTool;
  journal?: FileJournal;
  /** Grab time, seconds (3z BLOCK 1: a motion graphic passes the end of its entrances). Kept inside the video. */
  at?: number;
}

const NONE: ClipPoster = { poster: null, durationS: null };

export async function clipPoster(video: MakeOutput, deps: ClipPosterDeps = {}): Promise<ClipPoster> {
  if (video.media.root !== "store" || !/\.mp4$/i.test(video.media.path)) return NONE;
  const tools = deps.tools === undefined ? resolveFfmpeg() : deps.tools;
  if (!tools) return NONE;
  try {
    const scope=deps.scope ?? (deps.mediaHome ? {workspaceId:"personal"} : openMediaScope());
    const home = deps.mediaHome ?? workspaceMediaPath(scope);
    const abs = deps.mediaHome ? join(home, video.media.path) : workspaceMediaPath(scope,video.media.path);
    const suffix = deps.journal ? `-${deps.journal.id}` : "";
    const rel = video.media.path.replace(/\.mp4$/i, `-poster${suffix}.jpg`);
    // Both files live in a make folder; a link out of it is refused, like makePath does (audit 2026-12-09).
    const makes = join(home, "makes");
    const posterPath = deps.mediaHome ? join(home,rel) : workspaceMediaPath(scope,rel);
    if (!video.media.path.startsWith("makes/") || !insideReal(makes, abs) || !insideReal(makes, posterPath)) return NONE;
    const probe = await (deps.probe ?? probeMedia)(tools.ffprobe, abs, { timeoutMs: 15_000 });
    const durationS = probe.durationS && probe.durationS > 0 ? Math.round(probe.durationS * 100) / 100 : null;
    const mid = durationS ? Math.min(1, durationS / 2) : 0;
    const at = deps.at !== undefined && durationS ? Math.max(0, Math.min(deps.at, durationS - 0.05)) : mid;
    deps.journal?.touch(posterPath);
    await (deps.run ?? runTool)(tools.ffmpeg, ["-v", "error", "-ss", at.toFixed(2), "-protocol_whitelist", "file", "-i", `file:${abs}`, "-frames:v", "1", "-q:v", "3", "-y", `file:${posterPath}`], { timeoutMs: 20_000 });
    const width = video.width ?? probe.width;
    const height = video.height ?? probe.height;
    const poster = width && height ? { media: { root: "store" as const, path: rel }, width, height } : null;
    return { poster, durationS };
  } catch {
    return NONE;
  }
}
