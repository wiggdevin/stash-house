/**
 * Sheet provenance (3z B1, verify R1): a contact sheet or flow sheet records the frames it showed (a hash) and their
 * library sources. The sheet page draws from one held read of the frames (snapshots.ts), so this provenance is taken
 * from that same read: the PNG and the sources it is labelled with are of one state. Save-back compares the hash with
 * the frames as they are then. Server only.
 */
import type { MakeOutput } from "@stash/schema";
import { framesFingerprint, type FrameSnapshot } from "./frame-source";
import { MADE_FROM_MAX, madeFromNodes } from "./make-save";

export type OutputProvenance = NonNullable<MakeOutput["provenance"]>;

export function sheetProvenance(frames: readonly FrameSnapshot[]): OutputProvenance {
  return { fingerprint: framesFingerprint(frames), madeFrom: madeFromNodes(frames.flatMap((f) => f.children)).slice(0, MADE_FROM_MAX) };
}
