import { CLIP_LIMITS, clipLayout, type ClipTimeline } from "@stash/schema";
import { isAbsolute } from "node:path";
import { ClipInputError } from "./run";

export interface SegmentInput { path: string; kind: "image" | "video"; hasAudio: boolean; }
interface OverlayInput { path: string; startS: number; endS: number; }

export const num = (n: number): string => (Math.round(n * 1000) / 1000).toFixed(3);
export const ffColor = (hex: string): string => `0x${hex.slice(1, 7).toUpperCase()}`;

const fileArg = (p: string): string => { if (!isAbsolute(p)) throw new ClipInputError("render inputs must be absolute paths"); return `file:${p}`; };
const imageInput = (path: string, fps: number, seconds: number): string[] =>
  ["-f", "image2", "-pattern_type", "none", "-loop", "1", "-framerate", String(fps), "-t", num(seconds), "-protocol_whitelist", "file", "-i", fileArg(path)];

const fitChain = (t: ClipTimeline, fit: "cover" | "contain"): string =>
  fit === "cover"
    ? `scale=${t.width}:${t.height}:force_original_aspect_ratio=increase,crop=${t.width}:${t.height}`
    : `scale=${t.width}:${t.height}:force_original_aspect_ratio=decrease,pad=${t.width}:${t.height}:(ow-iw)/2:(oh-ih)/2:color=${ffColor(t.background)}`;

export function buildClipArgs(t: ClipTimeline, segs: readonly SegmentInput[], overlays: readonly OverlayInput[], outPath: string, opts: { maxBytes?: number } = {}): { args: string[]; totalS: number } {
  if (segs.length !== t.segments.length) throw new ClipInputError("one input per segment");
  const { segments: times, totalS } = clipLayout(t), fps = t.fps;
  const args: string[] = ["-nostdin", "-nostats", "-loglevel", "error", "-y"], graph: string[] = [];
  const aform = "aformat=sample_fmts=fltp:channel_layouts=stereo";

  // Quantize cumulative boundaries to integer frame indices so fractional-frame durations never accumulate drift.
  const bounds: { startF: number; endF: number; frames: number; fadeF: number; durS: number }[] = [];
  for (let i = 0; i < times.length; i++) {
    const x = times[i]!, prev = bounds[i - 1];
    let fadeF = 0, startF = 0;
    if (prev) {
      fadeF = x.fadeS > 0 ? Math.max(1, Math.min(prev.frames - 1, Math.round(x.fadeS * fps))) : 0;
      startF = prev.endF - fadeF;
    }
    const endF = Math.max(startF + fadeF + 1, Math.round(x.endS * fps));
    const frames = endF - startF;
    bounds.push({ startF, endF, frames, fadeF, durS: frames / fps });
  }
  const quantizedTotalS = bounds.length ? bounds.at(-1)!.endF / fps : totalS;

  t.segments.forEach((s, i) => {
    const src = segs[i]!, b = bounds[i]!, d = b.durS;
    args.push(...(src.kind === "video" ? ["-ss", num(s.inS), "-t", num(Math.max(s.durationS, d)), "-protocol_whitelist", "file", "-i", fileArg(src.path)] : imageInput(src.path, fps, Math.max(s.durationS, d))));
    graph.push(`[${i}:v]${fitChain(t, s.fit)},setsar=1,fps=${fps},settb=1/${fps},format=yuv420p,tpad=stop_mode=clone:stop_duration=${num(d + 1 / fps)},trim=start_frame=0:end_frame=${b.frames},setpts=PTS-STARTPTS[v${i}]`);
    graph.push(src.kind === "video" && src.hasAudio && !s.muted
      ? `[${i}:a]aresample=48000,${aform},apad=whole_dur=${num(d)},atrim=duration=${num(d)},asetpts=PTS-STARTPTS[a${i}]`
      : `anullsrc=r=48000:cl=stereo,atrim=duration=${num(d)},${aform},asetpts=PTS-STARTPTS[a${i}]`);
  });

  let v = "v0", a = "a0";
  for (let i = 1; i < bounds.length; i++) {
    const b = bounds[i]!, nv = `vj${i}`, na = `aj${i}`;
    if (b.fadeF > 0) {
      const fadeS = b.fadeF / fps, offsetS = b.startF / fps;
      graph.push(`[${v}][v${i}]xfade=transition=fade:duration=${num(fadeS)}:offset=${num(offsetS)}[${nv}]`, `[${a}][a${i}]acrossfade=d=${num(fadeS)}[${na}]`);
    } else {
      graph.push(`[${v}][v${i}]concat=n=2:v=1:a=0,settb=1/${fps},fps=${fps},format=yuv420p[${nv}]`, `[${a}][a${i}]concat=n=2:v=0:a=1,aresample=48000,${aform}[${na}]`);
    }
    v = nv; a = na;
  }

  overlays.forEach((o, k) => {
    args.push(...imageInput(o.path, fps, quantizedTotalS));
    graph.push(`[${segs.length + k}:v]format=rgba[o${k}]`, `[${v}][o${k}]overlay=0:0:enable='gte(t,${num(o.startS)})*lt(t,${num(Math.min(o.endS, quantizedTotalS))})'[vo${k}]`);
    v = `vo${k}`;
  });
  graph.push(`[${v}]format=yuv420p[vout]`);

  const maxBytes = Math.min(opts.maxBytes ?? CLIP_LIMITS.maxOutputBytes, CLIP_LIMITS.maxOutputBytes);
  args.push("-filter_complex", graph.join(";"), "-map", "[vout]", "-map", `[${a}]`, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(fps), "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-t", num(quantizedTotalS), "-fs", String(maxBytes), "-progress", "pipe:1", "-f", "mp4", fileArg(outPath));
  return { args, totalS: quantizedTotalS };
}
