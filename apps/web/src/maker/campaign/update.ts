/**
 * "Update N ads" (spec "Settled: update in place"). Every present, unlocked target frame gets a fresh ad plan through
 * the person's compose path (`planAd`: the compose-ad route for the frame's make), all fetched in parallel. Only when
 * every plan arrived, the canvas write passed a rehearsal on a copy and every spec was stored (one server
 * transaction) does the canvas change: one LOCAL transaction links any new make, lays out each plan (locked ad.*
 * nodes and the person's own nodes stay) and records the applied brief, so one Cmd+Z undoes the canvas side.
 * Update never creates or deletes a frame.
 */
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

/** `notDrawn`: labels of ads whose new spec was stored but whose frame was not redrawn (the canvas changed meanwhile). */
export type UpdateResult = { ok: true; updated: number; kept: number; notes: string[]; notDrawn: string[] } | { ok: false; reason: string };

/**
 * The layout one frame gets: its chip when the chip is not "auto"; else the frame's current layout. A frame with no
 * ad.background reads as `poster`; when the brief now has a background, the layout is left to the composer so the
 * background shows (buildAdSpec keeps poster and drops the background otherwise).
 */
export function templateFor(doc: Y.Doc, frameId: string, chip: CampaignTemplate | undefined, state: Pick<CampaignState, "backgroundItemId">): AdTemplateId | null {
  if (chip && chip !== "auto") return chip;
  const current = readAd(doc, frameId).templateId;
  if (current === "poster" && state.backgroundItemId) return null;
  return current;
}

export function adInputs(doc: Y.Doc, t: CampaignTarget, s: CampaignState): AdInputs {
  return {
    headline: s.headline,
    subline: s.subline,
    cta: s.cta,
    templateId: templateFor(doc, t.id, s.templates[t.index], s),
    backgroundItemId: s.backgroundItemId,
    componentItemIds: s.componentItemIds,
    colors: s.colors,
    fontItemId: s.fontItemId,
  };
}

const reasonOf = (e: unknown) => (e instanceof Error ? e.message.replace(/\.$/, "") : "Something went wrong");

export type PlanFn = typeof planAd;
export type CommitFn = typeof commitAdSpecs;

type Write = { id: string; plan: AdPlan };

/** The one canvas write: links new makes, lays out each plan, records the applied brief. Throws on a bad plan. */
function writeAll(doc: Y.Doc, panelId: string, writes: readonly Write[], state: CampaignState): { kept: number; notes: Set<string> } {
  let kept = 0;
  const notes = new Set<string>();
  doc.transact(() => {
    for (const { id, plan: p } of writes) {
      const f = getFrame(doc, id)!;
      if (p.makeId && !f.makeId) setFrameMake(doc, id, p.makeId, LOCAL);
      kept += applyPlan(doc, id, "ad.", p.background, p.plan).kept;
      p.notes.forEach((n) => notes.add(n));
    }
    setLivePanelState(doc, panelId, toPanelState({ appliedHeadline: state.headline, appliedSubline: state.subline, appliedCta: state.cta }), LOCAL);
  }, LOCAL);
  return { kept, notes };
}

/** Why the write would fail, or null. Rehearses it on a copy of the doc, since a Yjs transaction does not roll back. */
function rehearse(doc: Y.Doc, panelId: string, writes: readonly Write[], state: CampaignState, label: (id: string) => string): string | null {
  for (const w of writes) {
    const problem = planProblem(doc, w.id, "ad.", w.plan.plan);
    if (problem) return `${label(w.id)} could not update: ${problem}. Nothing changed.`;
  }
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  try {
    writeAll(copy, panelId, writes, state);
    return null;
  } catch (e) {
    return `The ads could not update: ${reasonOf(e)}. Nothing changed.`;
  } finally {
    copy.destroy();
  }
}

/** Present, unlocked targets with their plans, read now (the canvas may have changed during the requests). */
function writable(doc: Y.Doc, live: readonly CampaignTarget[], plans: readonly AdPlan[]): Write[] {
  return live.flatMap((t, i) => {
    const f = getFrame(doc, t.id);
    return f && !f.locked ? [{ id: t.id, plan: plans[i]! }] : [];
  });
}

/**
 * Plan every ad without storing anything, check the whole canvas write on a copy, store every ad's spec in one
 * server transaction, then write the canvas in one transaction (review 2z B3, B4). Any failure before the canvas
 * write leaves the canvas and the make records as they were. Cmd+Z undoes the canvas write only: the make records
 * keep the new brief, which the status says.
 *
 * The store is not undone when the canvas changes between it and the canvas write (review 2z N1): restoring the old
 * specs would need the caller to send back a madeFrom, which the ad-specs route refuses by design. Instead the result
 * never says "Nothing changed" once something was stored; it names each ad that was saved but not drawn and asks for
 * Update again (which redraws them from the stored brief).
 */
export async function updateCampaign(doc: Y.Doc, canvasId: string, panelId: string, fonts: readonly FontOption[], plan: PlanFn = planAd, commit: CommitFn = commitAdSpecs): Promise<UpdateResult> {
  const panel = getLivePanel(doc, panelId);
  if (!panel) return { ok: false, reason: "This panel was removed." };
  if (panel.locked) return { ok: false, reason: "The panel is locked." };
  const brief = readCampaignBrief(panel.source);
  if (!brief) return { ok: false, reason: "This panel needs a newer version of the app." };
  const state = readCampaignState(panel.state, brief);
  const live = liveTargets(campaignTargets(doc, panel));
  if (!live.length) return { ok: false, reason: "No ad in this campaign can be updated." };
  const label = (id: string) => live.find((t) => t.id === id)?.label ?? "An ad";

  const settled = await Promise.allSettled(live.map((t) => plan(doc, canvasId, t.frame, adInputs(doc, t, state), fonts, { persist: false })));
  const failed = settled.findIndex((r) => r.status === "rejected");
  if (failed >= 0) {
    const r = settled[failed] as PromiseRejectedResult;
    return { ok: false, reason: `${live[failed]!.label} could not update: ${reasonOf(r.reason)}. Nothing changed.` };
  }
  const plans = settled.map((r) => (r as PromiseFulfilledResult<AdPlan>).value);

  const recheck = (only?: ReadonlySet<string>): { ok: false; reason: string } | Write[] => {
    const now = getLivePanel(doc, panelId);
    if (!now) return { ok: false, reason: "This panel was removed." };
    if (now.locked) return { ok: false, reason: "The panel is locked." };
    const writes = writable(doc, live, plans).filter((w) => !only || only.has(w.id));
    if (!writes.length) return { ok: false, reason: "Every ad in this campaign is gone. Nothing changed." };
    const problem = rehearse(doc, panelId, writes, state, label);
    return problem ? { ok: false, reason: problem } : writes;
  };
  const before = recheck();
  if (!Array.isArray(before)) return before;
  try {
    await commit(before.flatMap((w) => (w.plan.commit ? [w.plan.commit] : [])));
  } catch (e) {
    return { ok: false, reason: `The ads could not be saved: ${reasonOf(e)}. Nothing changed.` };
  }
  // The canvas may have changed while the specs were stored: check again right before the one write.
  const stored = before.filter((w) => w.plan.commit).map((w) => w.id);
  // Only the ads checked before the store: one left out then (locked or deleted, since undone) has no stored spec (audit 2026-12-15).
  const writes = recheck(new Set(before.map((w) => w.id)));
  const drawn = new Set(Array.isArray(writes) ? writes.map((w) => w.id) : []);
  const notDrawn = stored.filter((id) => !drawn.has(id)).map(label);
  if (!Array.isArray(writes)) {
    if (!notDrawn.length) return writes;
    return { ok: false, reason: `${writes.reason.replace(/ ?Nothing changed\.$/, "")} ${savedNotDrawn(notDrawn)}`.trim() };
  }
  const { kept, notes } = writeAll(doc, panelId, writes, state);
  return { ok: true, updated: writes.length, kept, notes: [...notes], notDrawn };
}

/** The status line for ads whose spec was stored while their frame was not redrawn. */
export function savedNotDrawn(labels: readonly string[]): string {
  return `The new brief was saved for ${labels.join(", ")}, but the canvas changed before ${labels.length === 1 ? "it was" : "they were"} drawn. Press Update again.`;
}
