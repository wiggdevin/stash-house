import { rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CLIP_LIMITS, type ClipTimeline } from "@stash/schema";
import { buildClipArgs, type SegmentInput } from "./graph";
import { rasterOverlays, type OverlayFont, type OverlayLaunch } from "./overlays";
import { ClipInputError, ClipUnavailableError, parseProgress, probeMedia, resolveFfmpeg, runTool, ToolRunError, type MediaProbe } from "./run";

interface RenderSource { path: string; kind: "image" | "video"; }
interface RenderClipInput { timeline: ClipTimeline; sources: readonly RenderSource[]; fonts?: ReadonlyMap<string, OverlayFont>; tmpPath: string; finalPath: string; onProgress?: (fraction: number) => void; signal?: AbortSignal; }
export interface RenderClipDeps { bins?: { ffmpeg: string; ffprobe: string } | null; launch?: OverlayLaunch; chromiumPath?: string | null; timeoutMs?: number; maxBytes?: number; }
export interface RenderClipResult { path: string; bytes: number; durationS: number; width: number; height: number; expectedS: number; }

export const durationTolerance = (fps: number) => Math.max(0.1, 2 / fps);

export function checkOutput(probe: MediaProbe, bytes: number, t: ClipTimeline, expectedS: number, maxBytes: number): string | null {
  if (!probe.hasVideo || probe.videoCodec !== "h264") return "the render has no H.264 video stream";
  if (!probe.hasAudio || probe.audioCodec !== "aac") return "the render has no AAC audio stream";
  if (probe.width !== t.width || probe.height !== t.height) return `the render is ${probe.width}x${probe.height}, expected ${t.width}x${t.height}`;
  if (probe.durationS === null || Math.abs(probe.durationS - expectedS) > durationTolerance(t.fps)) return `the render is ${probe.durationS?.toFixed(2) ?? "?"} s long, expected ${expectedS.toFixed(2)} s`;
  if (bytes <= 0 || bytes >= maxBytes) return `the render is ${bytes} bytes, over the ${maxBytes} byte limit`;
  return null;
}

const MAX_SOURCE_SIDE = 8192, MAX_SOURCE_PIXELS = 36_000_000;

export async function renderClip(input: RenderClipInput, deps: RenderClipDeps = {}): Promise<RenderClipResult> {
  const bins = deps.bins === undefined ? resolveFfmpeg() : deps.bins;
  if (!bins) throw new ClipUnavailableError("ffmpeg is not installed at /opt/homebrew/bin/ffmpeg");
  const t = input.timeline;
  if (input.sources.length !== t.segments.length) throw new ClipInputError("one source per segment");
  if (dirname(input.tmpPath) !== dirname(input.finalPath)) throw new ClipInputError("temp and final output must share a folder");
  const maxBytes = Math.min(deps.maxBytes ?? CLIP_LIMITS.maxOutputBytes, CLIP_LIMITS.maxOutputBytes);
  const deadline = Date.now() + (deps.timeoutMs ?? CLIP_LIMITS.renderTimeoutMs);
  const left = () => { const ms = deadline - Date.now(); if (ms <= 0) throw new ToolRunError("the render ran out of time", "timeout", ""); return ms; };

  const segs: SegmentInput[] = [];
  for (const [i, src] of input.sources.entries()) {
    const s = t.segments[i]!, p = await probeMedia(bins.ffprobe, src.path, { signal: input.signal, timeoutMs: Math.min(20_000, left()) });
    if (p.width !== null && p.height !== null && (p.width > MAX_SOURCE_SIDE || p.height > MAX_SOURCE_SIDE || p.width * p.height > MAX_SOURCE_PIXELS)) {
      throw new ClipInputError(`segment ${i + 1} is ${p.width}x${p.height}, larger than the ${MAX_SOURCE_SIDE} px / ${MAX_SOURCE_PIXELS / 1e6} megapixel limit`);
    }
    if (src.kind === "image") { segs.push({ path: src.path, kind: "image", hasAudio: false }); continue; }
    if (!p.hasVideo) throw new ClipInputError(`segment ${i + 1} has no video stream`);
    if (p.durationS !== null && s.inS >= p.durationS - 0.05) throw new ClipInputError(`segment ${i + 1} starts at ${s.inS.toFixed(1)} s, after its video ends (${p.durationS.toFixed(1)} s)`);
    segs.push({ path: src.path, kind: "video", hasAudio: p.hasAudio });
  }

  const dir = dirname(input.finalPath), tag = basename(input.tmpPath).replace(/[^A-Za-z0-9_-]/g, "");
  const ovPaths = t.overlays.map((_, k) => join(dir, `.${tag}-ov${k}.png`));
  try {
    await rasterOverlays(t.overlays, { width: t.width, height: t.height }, ovPaths, input.fonts ?? new Map(), { launch: deps.launch, executablePath: deps.chromiumPath, timeoutMs: Math.min(30_000, left()), signal: input.signal });
    const { args, totalS } = buildClipArgs(t, segs, t.overlays.map((o, k) => ({ path: ovPaths[k]!, startS: o.startS, endS: o.endS })), input.tmpPath, { maxBytes });
    let buf = "";
    await runTool(bins.ffmpeg, args, {
      timeoutMs: left(), signal: input.signal, maxBuffer: 32 * 1024 * 1024,
      onStdout: (chunk) => { const r = parseProgress(buf + chunk, totalS); buf = r.rest; if (r.progress !== null) input.onProgress?.(Math.min(0.99, r.progress)); },
    });
    const probe = await probeMedia(bins.ffprobe, input.tmpPath, { signal: input.signal, timeoutMs: Math.min(20_000, left()) });
    const { size } = await stat(input.tmpPath);
    const problem = checkOutput(probe, size, t, totalS, maxBytes);
    if (problem) throw new ClipInputError(problem);
    await rename(input.tmpPath, input.finalPath);
    input.onProgress?.(1);
    return { path: input.finalPath, bytes: size, durationS: probe.durationS!, width: probe.width!, height: probe.height!, expectedS: totalS };
  } catch (e) {
    await rm(input.tmpPath, { force: true }).catch(() => undefined);
    throw e instanceof ToolRunError || e instanceof ClipInputError || e instanceof ClipUnavailableError ? e : new ClipInputError(e instanceof Error ? e.message : "render failed");
  } finally {
    await Promise.all(ovPaths.map((p) => rm(p, { force: true }).catch(() => undefined)));
  }
}
