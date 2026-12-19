import type { MadeFrom, MakeOutput, NativeNode } from "@stash/schema";
import { framesFingerprint, type FrameSnapshot } from "./frame-source";

export const MADE_FROM_MAX = 200;
type OutputProvenance = NonNullable<MakeOutput["provenance"]>;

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

export const sheetProvenance = (frames: readonly FrameSnapshot[]): OutputProvenance => ({
  fingerprint: framesFingerprint(frames),
  madeFrom: madeFromNodes(frames.flatMap((f) => f.children)).slice(0, MADE_FROM_MAX),
});

export function frameProvenance(snap: FrameSnapshot, prior: readonly MadeFrom[] = []): OutputProvenance | undefined {
  const madeFrom = madeFromNodes(snap.children, prior);
  return madeFrom.length > MADE_FROM_MAX ? undefined : { fingerprint: framesFingerprint([snap]), madeFrom };
}
