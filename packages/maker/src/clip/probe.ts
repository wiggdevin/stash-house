/** ffprobe a local file into a small, validated shape. */
import { z } from "zod";
import { runTool } from "./run";

const ProbeJson = z.object({
  streams: z
    .array(
      z.object({
        codec_type: z.string().optional(),
        codec_name: z.string().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        duration: z.string().optional(),
      }),
    )
    .default([]),
  format: z.object({ duration: z.string().optional(), size: z.string().optional(), format_name: z.string().optional() }).optional(),
});

export interface MediaProbe {
  durationS: number | null;
  width: number | null;
  height: number | null;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  formatName: string | null;
}

const toNum = (s: string | undefined): number | null => {
  const n = s === undefined ? NaN : Number(s);
  return Number.isFinite(n) ? n : null;
};

export function parseProbe(json: unknown): MediaProbe {
  const p = ProbeJson.parse(json);
  const v = p.streams.find((s) => s.codec_type === "video");
  const a = p.streams.find((s) => s.codec_type === "audio");
  return {
    durationS: toNum(p.format?.duration) ?? toNum(v?.duration),
    width: v?.width ?? null,
    height: v?.height ?? null,
    hasVideo: Boolean(v),
    hasAudio: Boolean(a),
    videoCodec: v?.codec_name ?? null,
    audioCodec: a?.codec_name ?? null,
    formatName: p.format?.format_name ?? null,
  };
}

export async function probeMedia(ffprobe: string, absPath: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<MediaProbe> {
  const { stdout } = await runTool(
    ffprobe,
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-protocol_whitelist", "file", `file:${absPath}`],
    { timeoutMs: opts.timeoutMs ?? 20_000, signal: opts.signal, maxBuffer: 4 * 1024 * 1024 },
  );
  return parseProbe(JSON.parse(stdout));
}
