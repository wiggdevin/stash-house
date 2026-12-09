/**
 * The motion surface's OpenUI library source (make-types spec section 4, "Canvas and pinning"): one root call,
 * `MotionAudition(frameId)`. Pinned, its `targetIds` = that frame and its `state` = `{ chosenPreset }`.
 */
import { MotionPresetSchema } from "@stash/schema";
import { z } from "zod";

export const motionLibraryId = "motion";
export const motionVersion = 1;

export const motionAuditionProps = z.strictObject({ frameId: z.string().min(1).max(100) });
export type MotionAuditionProps = z.infer<typeof motionAuditionProps>;

/** The pinned panel's shared state (Yjs, flat keys). */
export const MotionStateSchema = z.strictObject({ chosenPreset: MotionPresetSchema.nullable() });
export type MotionState = z.infer<typeof MotionStateSchema>;

const SOURCE_MAX = 512;

/** The checked props of a MotionAudition source, or null. One root call with one JSON string literal. */
export function readMotionAudition(source: string): MotionAuditionProps | null {
  if (source.length > SOURCE_MAX) return null;
  const call = /^\s*root\s*=\s*MotionAudition\s*\(\s*("(?:[^"\\]|\\.)*")\s*\)\s*$/.exec(source);
  if (!call) return null;
  try {
    const parsed = motionAuditionProps.safeParse({ frameId: JSON.parse(call[1]!) });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const motionAuditionSource = (p: MotionAuditionProps) => `root = MotionAudition(${JSON.stringify(p.frameId)})`;

/** The re-serialised, checked program, or null (integrator W3 j: the chat and pin gate). */
export function motionProgram(source: string): string | null {
  const p = readMotionAudition(source);
  return p ? motionAuditionSource(p) : null;
}
