import { MOTION_DEFAULTS, type FrameNode, type NativeNode } from "@stash/schema";

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    const rec = v as Record<string, unknown>;
    return `{${Object.keys(rec).filter((k) => rec[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(rec[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function stableHash(v: unknown): string {
  const s = stable(v);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

type FingerprintFrame = Pick<FrameNode, "left" | "top" | "width" | "height" | "background" | "durationS" | "fps">;
const hashFrame = (f: FingerprintFrame, kids: readonly NativeNode[], round: (v: number) => number) =>
  stableHash({ w: f.width, h: f.height, bg: f.background ?? null, d: f.durationS ?? MOTION_DEFAULTS.durationS, fps: f.fps ?? MOTION_DEFAULTS.fps, kids: kids.map((n) => ({ ...n, left: round(n.left - f.left), top: round(n.top - f.top) })) });

export const motionFingerprint = (frame: FingerprintFrame, kids: readonly NativeNode[]): string => hashFrame(frame, kids, (v) => Math.round(v * 1e6) / 1e6);
export const motionFingerprintMatches = (stored: string, frame: FingerprintFrame, kids: readonly NativeNode[]): boolean =>
  stored === motionFingerprint(frame, kids) || stored === hashFrame(frame, kids, (v) => v);

export interface MotionSpec { fingerprint: string; path: string }
export function motionSpec(make: { spec?: unknown }): MotionSpec | null {
  const m = (make.spec as { motion?: Partial<MotionSpec> } | null | undefined)?.motion;
  return m && typeof m.fingerprint === "string" && typeof m.path === "string" ? { fingerprint: m.fingerprint, path: m.path } : null;
}
