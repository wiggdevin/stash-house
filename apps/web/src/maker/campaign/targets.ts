import { getFrame } from "@stash/doc";
import { framePreset, type FrameNode, type LivePanelNode, type TextNode } from "@stash/schema";
import type * as Y from "yjs";
import type { CampaignState } from "@/genui/lib/campaign/source";
import { slotNodes } from "../brand/apply";

export type CampaignTarget = { id: string; index: number; frame: FrameNode | null; label: string };

const FORMAT: Record<string, string> = { "ad-square": "Square", "ad-portrait": "Portrait", "ad-story": "Story", "ad-link": "Link", "ad-wide": "Wide" };
const formatLabel = (f: Pick<FrameNode, "presetId" | "width" | "height">) =>
  FORMAT[f.presetId] ?? framePreset(f.presetId)?.label.split(" ")[0] ?? `${Math.round(f.width)} × ${Math.round(f.height)}`;

export function campaignTargets(doc: Y.Doc, panel: Pick<LivePanelNode, "targetIds">): CampaignTarget[] {
  const frames = panel.targetIds.map((id) => {
    const f = getFrame(doc, id);
    return f && f.makeType === "ad" ? f : null;
  });
  const base = frames.map((f) => (f ? formatLabel(f) : "Ad"));
  return panel.targetIds.map((id, index) => {
    const frame = frames[index] ?? null;
    const dup = base.filter((b) => b === base[index]).length > 1;
    return { id, index, frame, label: frame && dup ? frame.name || base[index]! : base[index]! };
  });
}

export const liveTargets = (t: readonly CampaignTarget[]) => t.filter((x): x is CampaignTarget & { frame: FrameNode } => !!x.frame && !x.frame.locked);
const ads = (n: number) => `${n} ad${n === 1 ? "" : "s"}`;
export const updateLabel = (t: readonly CampaignTarget[]) => `Update ${ads(liveTargets(t).length)}`;

export function chipLabel(t: readonly CampaignTarget[]): string {
  const gone = t.filter((x) => !x.frame).length;
  const locked = t.filter((x) => x.frame?.locked).length;
  return [ads(t.length - gone), gone && `${ads(gone)} ${gone === 1 ? "is" : "are"} gone`, locked && `${ads(locked)} locked`].filter(Boolean).join(" · ");
}

const FIELDS = [["headline", "appliedHeadline"], ["subline", "appliedSubline"], ["cta", "appliedCta"]] as const;
const NAME = { headline: "headline", subline: "subline", cta: "CTA" } as const;

export function handEdits(doc: Y.Doc, state: Pick<CampaignState, "appliedHeadline" | "appliedSubline" | "appliedCta">, targets: readonly CampaignTarget[]) {
  return targets.flatMap((t) => {
    if (!t.frame || t.frame.locked) return [];
    const nodes = slotNodes(doc, t.id, "ad.");
    const fields = FIELDS.filter(([field, key]) => {
      const applied = state[key];
      const n = nodes.find((x) => x.name === `ad.${field}`);
      return applied !== null && n?.type === "text" && !n.locked && (n as TextNode).text !== applied;
    }).map(([field]) => field);
    if (!fields.length) return [];
    const names = fields.map((f) => NAME[f]);
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    const pron = names.length === 1 ? "it" : "them";
    return [{ frameId: t.id, fields, message: `${t.label}: ${list} edited by hand. Lock ${pron} to keep ${pron}.` }];
  });
}
