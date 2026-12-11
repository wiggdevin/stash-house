/**
 * `@stash/maker/motion`: the motion-graphic render engine (make-types spec section 4; owner M2). A motion frame is
 * captured as PNGs from the posed export page in one headless Chromium, then encoded by
 * ffmpeg. `renderMotion` runs both under one deadline (CLIP_LIMITS.renderTimeoutMs) and removes the PNGs either way.
 * The caller (the web render job) owns the paths: all come from makePath(makeId, ...).
 */
import { mkdir, rm } from "node:fs/promises";
import { CLIP_LIMITS } from "@stash/schema";
import { ClipUnavailableError, resolveFfmpeg } from "../clip/paths";
import { encodeSequence } from "./encode";
import { frameCount, renderSequence, type SamplePose, type SequenceDeps } from "./sequence";

export * from "./encode";
export * from "./sequence";

/** Share of the progress bar the frame capture takes; ffmpeg's `-progress` fills the rest. */
export const CAPTURE_SHARE = 0.85;

export interface RenderMotionInput {
  origin: string;
  canvasId: string;
  frameId: string;
  /** The frame copy held for this render. */
  snapshot?: string;
  poses?: (t: number) => SamplePose[];
  width: number;
  height: number;
  durationS: number;
  fps: number;
  /** Folder for the PNGs (created, then removed). Same make folder as the outputs. */
  framesDir: string;
  tmpPath: string;
  finalPath: string;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
}

export interface RenderMotionDeps extends SequenceDeps {
  bins?: { ffmpeg: string; ffprobe: string } | null;
  timeoutMs?: number;
  maxBytes?: number;
}

export async function renderMotion(input: RenderMotionInput, deps: RenderMotionDeps = {}) {
  const bins = deps.bins === undefined ? resolveFfmpeg() : deps.bins;
  if (!bins) throw new ClipUnavailableError("ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");
  const deadline = Date.now() + Math.min(deps.timeoutMs ?? CLIP_LIMITS.renderTimeoutMs, CLIP_LIMITS.renderTimeoutMs);
  const frames = frameCount(input.durationS, input.fps);
  const width = Math.round(input.width);
  const height = Math.round(input.height);
  await mkdir(input.framesDir, { recursive: true });
  try {
    await renderSequence(
      { origin: input.origin, canvasId: input.canvasId, frameId: input.frameId, snapshot: input.snapshot, poses: input.poses, width, height, fps: input.fps, frames, dir: input.framesDir, deadline, signal: input.signal, onFrame: (n) => input.onProgress?.((n / frames) * CAPTURE_SHARE) },
      deps,
    );
    return await encodeSequence(
      { dir: input.framesDir, fps: input.fps, frames, width, height, tmpPath: input.tmpPath, finalPath: input.finalPath, deadline, signal: input.signal, onProgress: (p) => input.onProgress?.(CAPTURE_SHARE + p * (1 - CAPTURE_SHARE)) },
      bins,
      deps.maxBytes,
    );
  } finally {
    await rm(input.framesDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
