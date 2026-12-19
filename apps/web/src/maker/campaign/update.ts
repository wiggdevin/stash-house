import { getFrame, getLivePanel, LOCAL, setFrameMake, setLivePanelState } from "@stash/doc";
import type { FontOption } from "@stash/maker/brand";
import type { AdTemplateId } from "@stash/schema";
import * as Y from "yjs";
import { readCampaignBrief, readCampaignState, toPanelState, type CampaignState, type CampaignTemplate } from "@/genui/lib/campaign/source";
import { applyPlan, planProblem } from "../brand/apply";
import { commitAdSpecs } from "../brand/data";
import { readAd } from "../brand/read";
import { planAd, type AdInputs, type AdPlan } from "../brand/use-ad";
import { campaignTargets, liveTargets, type CampaignTarget } from "./targets";

export type PlanFn = typeof planAd;
type Write = { id: string; plan: AdPlan };
const fail = (reason: string) => ({ ok: false as const, reason });
const reasonOf = (e: unknown) => (e instanceof Error ? e.message.replace(/\.$/, "") : "Something went wrong");

export function templateFor(doc: Y.Doc, frameId: string, chip: CampaignTemplate | undefined, state: Pick<CampaignState, "backgroundItemId">): AdTemplateId | null {
  if (chip && chip !== "auto") return chip;
  const current = readAd(doc, frameId).templateId;
  return current === "poster" && state.backgroundItemId ? null : current;
}

const adInputs = (doc: Y.Doc, t: CampaignTarget, s: CampaignState): AdInputs => ({
  headline: s.headline, subline: s.subline, cta: s.cta, templateId: templateFor(doc, t.id, s.templates[t.index], s),
  backgroundItemId: s.backgroundItemId, componentItemIds: s.componentItemIds, colors: s.colors, fontItemId: s.fontItemId,
});

function writeAll(doc: Y.Doc, panelId: string, writes: readonly Write[], state: CampaignState) {
  let kept = 0;
  const notes = new Set<string>();
  doc.transact(() => {
    for (const { id, plan: p } of writes) {
      if (p.makeId && !getFrame(doc, id)!.makeId) setFrameMake(doc, id, p.makeId, LOCAL);
      kept += applyPlan(doc, id, "ad.", p.background, p.plan).kept;
      p.notes.forEach((n) => notes.add(n));
    }
    setLivePanelState(doc, panelId, toPanelState({ appliedHeadline: state.headline, appliedSubline: state.subline, appliedCta: state.cta }), LOCAL);
  }, LOCAL);
  return { kept, notes };
}

function rehearse(doc: Y.Doc, panelId: string, writes: readonly Write[], state: CampaignState, label: (id: string) => string): string | null {
  for (const w of writes) {
    const problem = planProblem(doc, w.id, "ad.", w.plan.plan);
    if (problem) return `${label(w.id)} could not update: ${problem}. Nothing changed.`;
  }
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  try { writeAll(copy, panelId, writes, state); return null; }
  catch (e) { return `The ads could not update: ${reasonOf(e)}. Nothing changed.`; }
  finally { copy.destroy(); }
}

export async function updateCampaign(doc: Y.Doc, canvasId: string, panelId: string, fonts: readonly FontOption[], plan: PlanFn = planAd, commit = commitAdSpecs) {
  const panel = getLivePanel(doc, panelId);
  if (!panel) return fail("This panel was removed.");
  if (panel.locked) return fail("The panel is locked.");
  const brief = readCampaignBrief(panel.source);
  if (!brief) return fail("This panel needs a newer version of the app.");
  const state = readCampaignState(panel.state, brief), live = liveTargets(campaignTargets(doc, panel));
  if (!live.length) return fail("No ad in this campaign can be updated.");
  const label = (id: string) => live.find((t) => t.id === id)?.label ?? "An ad";

  const settled = await Promise.allSettled(live.map((t) => plan(doc, canvasId, t.frame, adInputs(doc, t, state), fonts, { persist: false })));
  const failed = settled.findIndex((r) => r.status === "rejected");
  if (failed >= 0) return fail(`${live[failed]!.label} could not update: ${reasonOf((settled[failed] as PromiseRejectedResult).reason)}. Nothing changed.`);
  const plans = settled.map((r) => (r as PromiseFulfilledResult<AdPlan>).value);

  const recheck = (only?: ReadonlySet<string>): { ok: false; reason: string } | Write[] => {
    const now = getLivePanel(doc, panelId);
    if (!now) return fail("This panel was removed.");
    if (now.locked) return fail("The panel is locked.");
    const writes = live.flatMap((t, i) => { const f = getFrame(doc, t.id); return f && !f.locked && (!only || only.has(t.id)) ? [{ id: t.id, plan: plans[i]! }] : []; });
    if (!writes.length) return fail("Every ad in this campaign is gone. Nothing changed.");
    const problem = rehearse(doc, panelId, writes, state, label);
    return problem ? fail(problem) : writes;
  };
  const before = recheck();
  if (!Array.isArray(before)) return before;
  try { await commit(before.flatMap((w) => (w.plan.commit ? [w.plan.commit] : []))); }
  catch (e) { return fail(`The ads could not be saved: ${reasonOf(e)}. Nothing changed.`); }
  const stored = before.filter((w) => w.plan.commit).map((w) => w.id);
  const writes = recheck(new Set(before.map((w) => w.id)));
  const drawn = new Set(Array.isArray(writes) ? writes.map((w) => w.id) : []);
  const notDrawn = stored.filter((id) => !drawn.has(id)).map(label);
  if (!Array.isArray(writes)) {
    return notDrawn.length ? fail(`${writes.reason.replace(/ ?Nothing changed\.$/, "")} ${savedNotDrawn(notDrawn)}`.trim()) : writes;
  }
  const { kept, notes } = writeAll(doc, panelId, writes, state);
  return { ok: true as const, updated: writes.length, kept, notes: [...notes], notDrawn };
}

export const savedNotDrawn = (labels: readonly string[]) =>
  `The new brief was saved for ${labels.join(", ")}, but the canvas changed before ${labels.length === 1 ? "it was" : "they were"} drawn. Press Update again.`;
