/**
 * A pinned campaign's ad frames, as the panel shows them: present or gone, locked or not, with a short format label.
 * Targets are fixed at pin time (Settled design 4); a deleted frame is skipped, never replaced.
 */
import { getFrame } from "@stash/doc";
import { framePreset, type FrameNode, type LivePanelNode } from "@stash/schema";
import type * as Y from "yjs";

export type CampaignTarget = {
  id: string;
  /** Position in targetIds (the template chip for this frame is `templates[index]`). */
  index: number;
  frame: FrameNode | null;
  /** "Square", "Story", ...; the frame's own name when two targets share a format. */
  label: string;
};

const FORMAT: Record<string, string> = { "ad-square": "Square", "ad-portrait": "Portrait", "ad-story": "Story", "ad-link": "Link", "ad-wide": "Wide" };

export function formatLabel(f: Pick<FrameNode, "presetId" | "width" | "height">): string {
  return FORMAT[f.presetId] ?? framePreset(f.presetId)?.label.split(" ")[0] ?? `${Math.round(f.width)} × ${Math.round(f.height)}`;
}

/** Ad frames only: a non-ad frame with a target's id is treated as gone. */
const adFrame = (doc: Y.Doc, id: string): FrameNode | null => {
  const f = getFrame(doc, id);
  return f && f.makeType === "ad" ? f : null;
};

export function campaignTargets(doc: Y.Doc, panel: Pick<LivePanelNode, "targetIds">): CampaignTarget[] {
  const frames = panel.targetIds.map((id) => adFrame(doc, id));
  const base = frames.map((f) => (f ? formatLabel(f) : "Ad"));
  return panel.targetIds.map((id, index) => {
    const frame = frames[index] ?? null;
    const dup = base.filter((b) => b === base[index]).length > 1;
    return { id, index, frame, label: frame && dup ? frame.name || base[index]! : base[index]! };
  });
}

export const liveTargets = (t: readonly CampaignTarget[]) => t.filter((x): x is CampaignTarget & { frame: FrameNode } => !!x.frame && !x.frame.locked);

const ads = (n: number) => `${n} ad${n === 1 ? "" : "s"}`;

/** The Update button: counts only frames that are still there and not locked. */
export const updateLabel = (t: readonly CampaignTarget[]) => `Update ${ads(liveTargets(t).length)}`;

/** The chip: "3 ads", or what is missing ("2 ads · 1 ad is gone"). */
export function chipLabel(t: readonly CampaignTarget[]): string {
  const gone = t.filter((x) => !x.frame).length;
  const locked = t.filter((x) => x.frame?.locked).length;
  const parts = [ads(t.length - gone)];
  if (gone) parts.push(`${ads(gone)} ${gone === 1 ? "is" : "are"} gone`);
  if (locked) parts.push(`${ads(locked)} locked`);
  return parts.join(" · ");
}
