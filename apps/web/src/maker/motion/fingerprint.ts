/**
 * What a motion render depends on, as one short hash (M1/M2). A motion make's rev changes only when an output is
 * added, so the rev cannot say that an MP4 is older than the frame. The render route stores this fingerprint with the
 * MP4 (make `spec.motion.fingerprint`); the panel hashes the live frame the same way and marks the MP4 stale when the
 * two differ. Frame position on the canvas is left out: moving a frame does not change its video.
 */
import type { FrameNode, NativeNode } from "@stash/schema";
import { MOTION_DEFAULTS } from "@stash/schema";

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** FNV-1a, 32 bit, as 8 hex characters. Not a security hash: it only tells two frame states apart. */
function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** fnv(stable(v)): an order-independent short hash of plain data (3z B1 uses it for sheet provenance). */
export const stableHash = (v: unknown): string => fnv(stable(v));

export function motionFingerprint(frame: Pick<FrameNode, "left" | "top" | "width" | "height" | "background" | "durationS" | "fps">, kids: readonly NativeNode[]): string {
  const local = kids.map((n) => ({ ...n, left: n.left - frame.left, top: n.top - frame.top }));
  return fnv(
    stable({
      w: frame.width,
      h: frame.height,
      bg: frame.background ?? null,
      d: frame.durationS ?? MOTION_DEFAULTS.durationS,
      fps: frame.fps ?? MOTION_DEFAULTS.fps,
      kids: local,
    }),
  );
}

/** What the render route stores with an MP4 (make `spec.motion`): the frame fingerprint and the MP4 it belongs to. */
export interface MotionSpec {
  fingerprint: string;
  /** The MP4 this fingerprint belongs to (store media path). */
  path: string;
}

export function motionSpec(make: { spec?: unknown }): MotionSpec | null {
  const m = (make.spec as { motion?: Partial<MotionSpec> } | null | undefined)?.motion;
  return m && typeof m.fingerprint === "string" && typeof m.path === "string" ? { fingerprint: m.fingerprint, path: m.path } : null;
}
