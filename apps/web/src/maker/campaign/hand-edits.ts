/**
 * Hand-edit warnings (spec "Settled: hand edits"): an unlocked ad.headline, ad.subline or ad.cta whose text differs from
 * the brief as of the last Update was edited by hand, and Update will replace it. Text only; style edits are covered by
 * the lock rule and one-step undo. Nothing is warned before the first Update.
 */
import type { TextNode } from "@stash/schema";
import type * as Y from "yjs";
import { slotNodes } from "../brand/apply";
import type { CampaignState } from "@/genui/lib/campaign/source";
import type { CampaignTarget } from "./targets";

const FIELDS = [
  ["headline", "appliedHeadline"],
  ["subline", "appliedSubline"],
  ["cta", "appliedCta"],
] as const;
const NAME = { headline: "headline", subline: "subline", cta: "CTA" } as const;

export type HandEdit = { frameId: string; fields: (keyof typeof NAME)[]; message: string };

export function handEdits(doc: Y.Doc, state: Pick<CampaignState, "appliedHeadline" | "appliedSubline" | "appliedCta">, targets: readonly CampaignTarget[]): HandEdit[] {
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
    const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    return [{ frameId: t.id, fields, message: `${t.label}: ${list} edited by hand. Lock ${names.length === 1 ? "it" : "them"} to keep ${names.length === 1 ? "it" : "them"}.` }];
  });
}
