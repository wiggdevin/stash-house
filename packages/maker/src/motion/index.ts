import { mkdir, rm } from "node:fs/promises";
import { CLIP_LIMITS } from "@stash/schema";
import { ClipUnavailableError, resolveFfmpeg } from "../clip/run";
import { encodeSequence } from "./encode";
import { frameCount, renderSequence, type SamplePose, type SequenceDeps } from "./sequence";

export * from "./encode";
export * from "./sequence";

const CAPTURE_SHARE = 0.85;
interface RenderMotionInput {
  origin: string; canvasId: string; frameId: string; snapshot?: string; poses?: (t: number) => SamplePose[];
  width: number; height: number; durationS: number; fps: number; framesDir: string; tmpPath: string; finalPath: string;
  signal?: AbortSignal; onProgress?: (fraction: number) => void;
}
export interface RenderMotionDeps extends SequenceDeps { bins?: { ffmpeg: string; ffprobe: string } | null; timeoutMs?: number; maxBytes?: number; }

export async function renderMotion(input: RenderMotionInput, deps: RenderMotionDeps = {}) {
  const bins = deps.bins === undefined ? resolveFfmpeg() : deps.bins;
  if (!bins) throw new ClipUnavailableError("ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");
  const deadline = Date.now() + Math.min(deps.timeoutMs ?? CLIP_LIMITS.renderTimeoutMs, CLIP_LIMITS.renderTimeoutMs);
  const frames = frameCount(input.durationS, input.fps), width = Math.round(input.width), height = Math.round(input.height);
  await mkdir(input.framesDir, { recursive: true });
  try {
    await renderSequence({ origin: input.origin, canvasId: input.canvasId, frameId: input.frameId, snapshot: input.snapshot, poses: input.poses, width, height, fps: input.fps, frames, dir: input.framesDir, deadline, signal: input.signal, onFrame: (n) => input.onProgress?.((n / frames) * CAPTURE_SHARE) }, deps);
    return await encodeSequence({ dir: input.framesDir, fps: input.fps, frames, width, height, tmpPath: input.tmpPath, finalPath: input.finalPath, deadline, signal: input.signal, onProgress: (p) => input.onProgress?.(CAPTURE_SHARE + p * (1 - CAPTURE_SHARE)) }, bins, deps.maxBytes);
  } finally {
    await rm(input.framesDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
