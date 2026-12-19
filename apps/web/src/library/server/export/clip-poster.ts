import { join } from "node:path";
import { insideReal, openMediaScope, workspaceMediaPath } from "@stash/data";
import { probeMedia, resolveFfmpeg, runTool } from "@stash/maker/clip";
import type { MakeOutput, MediaRef, StoreScope } from "@stash/schema";
import type { FileJournal } from "./file-journal";

export interface ClipPoster { poster: { media: MediaRef; width: number; height: number } | null; durationS: number | null; }
type ClipPosterDeps = { tools?: { ffmpeg: string; ffprobe: string } | null; mediaHome?: string; scope?: StoreScope; probe?: typeof probeMedia; run?: typeof runTool; journal?: FileJournal; at?: number };
const NONE: ClipPoster = { poster: null, durationS: null };

export async function clipPoster(video: MakeOutput, deps: ClipPosterDeps = {}): Promise<ClipPoster> {
  if (video.media.root !== "store" || !/\.mp4$/i.test(video.media.path)) return NONE;
  const tools = deps.tools === undefined ? resolveFfmpeg() : deps.tools;
  if (!tools) return NONE;
  try {
    const scope = deps.scope ?? (deps.mediaHome ? { workspaceId: "personal" } : openMediaScope());
    const home = deps.mediaHome ?? workspaceMediaPath(scope);
    const abs = deps.mediaHome ? join(home, video.media.path) : workspaceMediaPath(scope, video.media.path);
    const rel = video.media.path.replace(/\.mp4$/i, `-poster${deps.journal ? `-${deps.journal.id}` : ""}.jpg`);
    const makes = join(home, "makes");
    const posterPath = deps.mediaHome ? join(home, rel) : workspaceMediaPath(scope, rel);
    if (!video.media.path.startsWith("makes/") || !insideReal(makes, abs) || !insideReal(makes, posterPath)) return NONE;
    const probe = await (deps.probe ?? probeMedia)(tools.ffprobe, abs, { timeoutMs: 15_000 });
    const durationS = probe.durationS && probe.durationS > 0 ? Math.round(probe.durationS * 100) / 100 : null;
    const at = deps.at !== undefined && durationS ? Math.max(0, Math.min(deps.at, durationS - 0.05)) : (durationS ? Math.min(1, durationS / 2) : 0);
    deps.journal?.touch(posterPath);
    await (deps.run ?? runTool)(tools.ffmpeg, ["-v", "error", "-ss", at.toFixed(2), "-protocol_whitelist", "file", "-i", `file:${abs}`, "-frames:v", "1", "-q:v", "3", "-y", `file:${posterPath}`], { timeoutMs: 20_000 });
    const width = video.width ?? probe.width, height = video.height ?? probe.height;
    return { poster: width && height ? { media: { root: "store", path: rel }, width, height } : null, durationS };
  } catch { return NONE; }
}
