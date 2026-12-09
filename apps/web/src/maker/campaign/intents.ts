/**
 * Intent handlers of a pinned campaign panel (slice 2C; spec "Generated panels"). Each is a person action: a client doc
 * op with origin local-user, or the person's compose route, never a server dispatch. The rows that name them live in
 * `genui/intents.ts`. A gone or locked panel, or a value the panel did not offer, changes nothing and says why.
 */
import { getLivePanel, LOCAL, setLivePanelState } from "@stash/doc";
import type { FontOption } from "@stash/maker/brand";
import type { Pick } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import { CampaignStateSchema, CampaignTemplateSchema, readCampaignBrief, readCampaignState, toPanelState, type CampaignState } from "@/genui/lib/campaign/source";
import { kitsOnCanvas } from "../brand/use-ad";
import { campaignTargets, liveTargets } from "./targets";
import { savedNotDrawn, updateCampaign, type PlanFn } from "./update";

export interface CampaignCtx {
  doc: Y.Doc;
  canvasId: string;
  panelId: string;
  /** The canvas picks now (tray v2): background and component choices must be among them. */
  picks: readonly Pick[];
  fonts: readonly FontOption[];
  focusNodes?: (ids: readonly string[]) => void;
  /** Test seam: the plan fetcher (planAd by default). */
  plan?: PlanFn;
  /** False on a touch screen: there is no Cmd+Z there, so the update status does not name it. */
  keyboardUndo?: boolean;
}

export type CampaignActResult = { ok: true; status: string } | { ok: false; reason: string };

const S = CampaignStateSchema.shape;
export const campaignIntentSchemas = {
  // Partial edits: no defaults here, or a missing key would be written as "".
  "campaign.setBrief": z.strictObject({ headline: S.headline.optional(), subline: z.string().trim().max(400).optional(), cta: z.string().trim().max(60).optional() }),
  "campaign.setPicks": z.strictObject({ backgroundItemId: S.backgroundItemId.optional(), componentItemIds: S.componentItemIds.optional() }),
  "campaign.setStyle": z.strictObject({ colors: S.colors.optional(), fontItemId: S.fontItemId.optional() }),
  "campaign.setTemplate": z.strictObject({ index: z.number().int().min(0).max(4), template: CampaignTemplateSchema }),
  "campaign.update": z.strictObject({}),
  "campaign.focus": z.strictObject({ index: z.number().int().min(0).max(4) }),
} as const;
export type CampaignIntentName = keyof typeof campaignIntentSchemas;

const no = (reason: string): CampaignActResult => ({ ok: false, reason });

function open(ctx: CampaignCtx): { state: CampaignState; targetIds: string[] } | CampaignActResult {
  const panel = getLivePanel(ctx.doc, ctx.panelId);
  if (!panel) return no("This panel was removed.");
  if (panel.locked) return no("The panel is locked.");
  const brief = readCampaignBrief(panel.source);
  if (!brief) return no("This panel needs a newer version of the app.");
  return { state: readCampaignState(panel.state, brief), targetIds: panel.targetIds };
}

function write(ctx: CampaignCtx, patch: Partial<CampaignState>, status: string): CampaignActResult {
  setLivePanelState(ctx.doc, ctx.panelId, toPanelState(patch), LOCAL);
  return { ok: true, status };
}

const pickIds = (ctx: CampaignCtx) => new Set(ctx.picks.map((p) => p.itemId));

export const campaignIntents = {
  /** CampaignBrief fields → setPanelState (LOCAL). */
  "campaign.setBrief"(raw: unknown, ctx: CampaignCtx): CampaignActResult {
    const r = campaignIntentSchemas["campaign.setBrief"].safeParse(raw);
    if (!r.success) return no(r.error.issues[0]?.path[0] === "headline" ? "Write a headline." : "That text does not fit the brief.");
    const o = open(ctx);
    if (!("state" in o)) return o;
    return write(ctx, r.data, "Brief saved");
  },
  /** PickSlot → setPanelState; ids must be canvas picks (or the value the brief already holds). */
  "campaign.setPicks"(raw: unknown, ctx: CampaignCtx): CampaignActResult {
    const r = campaignIntentSchemas["campaign.setPicks"].safeParse(raw);
    if (!r.success) return no("That pick is not available here.");
    const o = open(ctx);
    if (!("state" in o)) return o;
    const ok = pickIds(ctx);
    const { backgroundItemId: bg, componentItemIds: comps } = r.data;
    if (bg && bg !== o.state.backgroundItemId && !ok.has(bg)) return no("Pick that item on the canvas first.");
    if (comps?.some((id) => !ok.has(id) && !o.state.componentItemIds.includes(id))) return no("Pick that item on the canvas first.");
    return write(ctx, r.data, "Picks saved");
  },
  /** StylePicker → setPanelState({colors, fontItemId}); choices are kits on this canvas, picked items and listed fonts. */
  "campaign.setStyle"(raw: unknown, ctx: CampaignCtx): CampaignActResult {
    const r = campaignIntentSchemas["campaign.setStyle"].safeParse(raw);
    if (!r.success) return no("That style is not available here.");
    const o = open(ctx);
    if (!("state" in o)) return o;
    const { colors, fontItemId } = r.data;
    if (colors !== undefined && colors !== "auto" && colors !== o.state.colors) {
      const kit = colors.startsWith("kit:") && kitsOnCanvas(ctx.doc).some((k) => `kit:${k.frameId}` === colors);
      const item = colors.startsWith("item:") && pickIds(ctx).has(colors.slice(5));
      if (!kit && !item) return no("That colour source is not on this canvas.");
    }
    if (fontItemId !== undefined && fontItemId !== "auto" && fontItemId !== o.state.fontItemId && !ctx.fonts.some((f) => f.itemId === fontItemId)) return no("That font is not in the library.");
    return write(ctx, r.data, "Style saved");
  },
  /** TemplateChips → setPanelState({templates}) as a whole array, one chip per target. */
  "campaign.setTemplate"(raw: unknown, ctx: CampaignCtx): CampaignActResult {
    const r = campaignIntentSchemas["campaign.setTemplate"].safeParse(raw);
    if (!r.success) return no("That layout is not available here.");
    const o = open(ctx);
    if (!("state" in o)) return o;
    if (r.data.index >= o.targetIds.length) return no("That ad is not in this campaign.");
    const templates = o.targetIds.map((_, i) => o.state.templates[i] ?? "auto");
    templates[r.data.index] = r.data.template;
    return write(ctx, { templates }, "Layout saved");
  },
  /** UpdateAds → compose-ad per present target (planAd), then one LOCAL transaction. */
  async "campaign.update"(raw: unknown, ctx: CampaignCtx): Promise<CampaignActResult> {
    if (!campaignIntentSchemas["campaign.update"].safeParse(raw ?? {}).success) return no("That action is not available here.");
    const r = await updateCampaign(ctx.doc, ctx.canvasId, ctx.panelId, ctx.fonts, ctx.plan);
    if (!r.ok) return r;
    const ads = `${r.updated} ad${r.updated === 1 ? "" : "s"}`;
    const kept = r.kept ? ` ${r.kept} locked node${r.kept === 1 ? "" : "s"} kept.` : "";
    const missed = r.notDrawn.length ? ` ${savedNotDrawn(r.notDrawn)}` : "";
    const keep = ctx.keyboardUndo === false ? "The saved ads keep the new brief." : "Cmd+Z undoes the canvas; the saved ads keep the new brief.";
    return { ok: true, status: `Updated ${ads}.${kept} ${keep}${missed}` };
  },
  /** FrameChip → focusNodes (wave 0 canvas seam). A gone frame does nothing. */
  "campaign.focus"(raw: unknown, ctx: CampaignCtx): CampaignActResult {
    const r = campaignIntentSchemas["campaign.focus"].safeParse(raw);
    if (!r.success) return no("That ad is not in this campaign.");
    const panel = getLivePanel(ctx.doc, ctx.panelId);
    const t = panel ? campaignTargets(ctx.doc, panel)[r.data.index] : undefined;
    if (!t?.frame) return no("That ad was deleted.");
    if (!ctx.focusNodes) return no("Open the canvas to show that ad.");
    ctx.focusNodes([t.id]);
    return { ok: true, status: "" };
  },
} satisfies Record<CampaignIntentName, (raw: unknown, ctx: CampaignCtx) => CampaignActResult | Promise<CampaignActResult>>;

