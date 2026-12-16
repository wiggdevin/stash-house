/**
 * The ffmpeg argv for one clip render. Pure: no I/O, so every flag is unit-tested. The argv is fixed in shape; the
 * only values from the timeline are numbers (formatted here), a #hex colour and absolute file paths, each passed as
 * one argv element behind the `file:` protocol, so a name can never become an option, a URL or a filter.
 */
import { CLIP_LIMITS, clipLayout, type ClipTimeline } from "@stash/schema";
import { isAbsolute } from "node:path";
import { ClipInputError } from "./paths";

export interface SegmentInput {
  /** Absolute path of the resolved source file. */
  path: string;
  kind: "image" | "video";
  /** The source has an audio stream (ffprobe). Ignored for images. */
  hasAudio: boolean;
}

export interface OverlayInput {
  /** Absolute path of a full-frame transparent PNG. */
  path: string;
  startS: number;
  endS: number;
}

export interface ClipArgs {
  args: string[];
  totalS: number;
}

export const num = (n: number): string => (Math.round(n * 1000) / 1000).toFixed(3);
export const ffColor = (hex: string): string => `0x${hex.slice(1, 7).toUpperCase()}`;

/** Every input is preceded by `-protocol_whitelist file`, so no demuxer (concat, HLS, ...) inside a file can reach another protocol. */
const fileArg = (p: string): string => {
  if (!isAbsolute(p)) throw new ClipInputError("render inputs must be absolute paths");
  return `file:${p}`;
};

/** Options that make an image a still video stream of `seconds`. image2 + pattern_type none: `%` stays a literal. */
const imageInput = (path: string, fps: number, seconds: number): string[] => [
  "-f", "image2", "-pattern_type", "none", "-loop", "1", "-framerate", String(fps), "-t", num(seconds), "-protocol_whitelist", "file", "-i", fileArg(path),
];

function fitChain(t: ClipTimeline, fit: "cover" | "contain"): string {
  const { width: w, height: h } = t;
  return fit === "cover"
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${ffColor(t.background)}`;
}

export function buildClipArgs(
  t: ClipTimeline,
  segs: readonly SegmentInput[],
  overlays: readonly OverlayInput[],
  outPath: string,
  opts: { maxBytes?: number } = {},
): ClipArgs {
  if (segs.length !== t.segments.length) throw new ClipInputError("one input per segment");
  const { segments: times, totalS } = clipLayout(t);
  const fps = t.fps;
  const args: string[] = ["-nostdin", "-nostats", "-loglevel", "error", "-y"];
  const graph: string[] = [];

  t.segments.forEach((s, i) => {
    const src = segs[i]!;
    const d = s.durationS;
    if (src.kind === "video") args.push("-ss", num(s.inS), "-t", num(d), "-protocol_whitelist", "file", "-i", fileArg(src.path));
    else args.push(...imageInput(src.path, fps, d));
    graph.push(
      `[${i}:v]${fitChain(t, s.fit)},setsar=1,fps=${fps},settb=1/${fps},format=yuv420p,` +
        `tpad=stop_mode=clone:stop_duration=${num(d)},trim=duration=${num(d)},setpts=PTS-STARTPTS[v${i}]`,
    );
    const aform = "aformat=sample_fmts=fltp:channel_layouts=stereo";
    graph.push(
      src.kind === "video" && src.hasAudio && !s.muted
        ? `[${i}:a]aresample=48000,${aform},apad=whole_dur=${num(d)},atrim=duration=${num(d)},asetpts=PTS-STARTPTS[a${i}]`
        : `anullsrc=r=48000:cl=stereo,atrim=duration=${num(d)},${aform},asetpts=PTS-STARTPTS[a${i}]`,
    );
  });

  // Join left to right. A fade overlaps the two segments by fadeS, exactly as clipLayout counts it.
  let v = "v0";
  let a = "a0";
  let accEnd = times[0]!.endS;
  for (let i = 1; i < times.length; i++) {
    const x = times[i]!;
    const nv = `vj${i}`;
    const na = `aj${i}`;
    if (x.fadeS > 0) {
      graph.push(`[${v}][v${i}]xfade=transition=fade:duration=${num(x.fadeS)}:offset=${num(accEnd - x.fadeS)}[${nv}]`);
      graph.push(`[${a}][a${i}]acrossfade=d=${num(x.fadeS)}[${na}]`);
    } else {
      // The joined streams are normalised again: a concat output has its own time base and frame size, and a later
      // xfade or acrossfade refuses it otherwise (audit #37).
      graph.push(`[${v}][v${i}]concat=n=2:v=1:a=0,settb=1/${fps},fps=${fps},format=yuv420p[${nv}]`);
      graph.push(`[${a}][a${i}]concat=n=2:v=0:a=1,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[${na}]`);
    }
    v = nv;
    a = na;
    accEnd = x.endS;
  }

  overlays.forEach((o, k) => {
    const idx = segs.length + k;
    args.push(...imageInput(o.path, fps, totalS));
    const nv = `vo${k}`;
    graph.push(`[${idx}:v]format=rgba[o${k}]`);
    graph.push(`[${v}][o${k}]overlay=0:0:enable='gte(t,${num(o.startS)})*lt(t,${num(Math.min(o.endS, totalS))})'[${nv}]`);
    v = nv;
  });
  graph.push(`[${v}]format=yuv420p[vout]`);

  const maxBytes = Math.min(opts.maxBytes ?? CLIP_LIMITS.maxOutputBytes, CLIP_LIMITS.maxOutputBytes);
  args.push(
    "-filter_complex", graph.join(";"),
    "-map", "[vout]", "-map", `[${a}]`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(fps),
    "-c:a", "aac", "-b:a", "160k",
    "-movflags", "+faststart",
    "-t", num(totalS),
    "-fs", String(maxBytes),
    "-progress", "pipe:1",
    "-f", "mp4", fileArg(outPath),
  );
  return { args, totalS };
}
