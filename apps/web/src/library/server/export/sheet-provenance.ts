/**
 * Export provenance (3z B1, verify R1, A-05): a contact sheet, flow sheet or still frame export records the frame(s)
 * it showed (a hash) and their library sources. The export page draws from one held read of the frame(s)
 * (snapshots.ts), so this provenance is taken from that same read: the PNG/JPG/PDF and the sources it is labelled with
 * are of one state. Save-back compares the hash for sheets and uses the recorded sources on fallback still exports.
 * Server only.
 */
import type { MadeFrom, MakeOutput, NativeNode } from "@stash/schema";
import { framesFingerprint, type FrameSnapshot } from "./frame-source";

/** Provenance keeps at most this many entries (ProvenanceSchema); rights are still computed from every source. */
export const MADE_FROM_MAX = 200;

/** Library items the frame used: layers by their pick role (else "media"), text fonts as "font". Deduped. */
export function madeFromNodes(children: readonly NativeNode[], prior: readonly MadeFrom[] = []): MadeFrom[] {
  const out = new Map<string, MadeFrom>();
  const add = (m: MadeFrom) => out.set(`${m.itemId}\u0000${m.part ?? ""}\u0000${m.role}`, m);
  for (const m of prior) add(m);
  for (const n of children) {
    if (n.type === "layer") add({ itemId: n.itemId, part: n.part ?? null, role: n.role ?? "media" });
    else if (n.type === "text" && n.fontItemId) add({ itemId: n.fontItemId, part: null, role: "font" });
  }
  return [...out.values()];
}

export type OutputProvenance = NonNullable<MakeOutput["provenance"]>;

export function sheetProvenance(frames: readonly FrameSnapshot[]): OutputProvenance {
  return { fingerprint: framesFingerprint(frames), madeFrom: madeFromNodes(frames.flatMap((f) => f.children)).slice(0, MADE_FROM_MAX) };
}

/**
 * Provenance for a single-frame export: the frame hash and every source present at export time (frame layers, fonts
 * and any sources already recorded on the make). Returns undefined if the source count exceeds MADE_FROM_MAX so a
 * fallback never mistakes a truncated list for the complete set.
 */
export function frameProvenance(snap: FrameSnapshot, prior: readonly MadeFrom[] = []): OutputProvenance | undefined {
  const madeFrom = madeFromNodes(snap.children, prior);
  if (madeFrom.length > MADE_FROM_MAX) return undefined;
  return { fingerprint: framesFingerprint([snap]), madeFrom };
}
