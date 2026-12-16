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

/**
 * A frame-local offset to 1e-6 px. A drag adds the same fractional delta to the frame and to each layer, and
 * (a + dx) - (b + dx) can drift from a - b in the last bits (audit 2026-12-15).
 */
const offset = (v: number) => Math.round(v * 1e6) / 1e6;

type FingerprintFrame = Pick<FrameNode, "left" | "top" | "width" | "height" | "background" | "durationS" | "fps">;

function hashFrame(frame: FingerprintFrame, kids: readonly NativeNode[], round: (v: number) => number): string {
  const local = kids.map((n) => ({ ...n, left: round(n.left - frame.left), top: round(n.top - frame.top) }));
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

export function motionFingerprint(frame: FingerprintFrame, kids: readonly NativeNode[]): string {
  return hashFrame(frame, kids, offset);
}

/**
 * True when a stored fingerprint belongs to the frame as it is now. Exports stored before offsets were rounded hashed
 * the raw offsets, so a drifted offset (0.30000000000000004) gave another hash for the same frame; that hash is
 * accepted too, so those MP4s and posters stay current (review round 1, WARN 4).
 */
export function motionFingerprintMatches(stored: string, frame: FingerprintFrame, kids: readonly NativeNode[]): boolean {
  return stored === motionFingerprint(frame, kids) || stored === hashFrame(frame, kids, (v) => v);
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
