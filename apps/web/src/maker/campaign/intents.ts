import { getLivePanel, LOCAL, setLivePanelState } from "@stash/doc";
import type { FontOption } from "@stash/maker/brand";
import type { Pick } from "@stash/schema";
import type * as Y from "yjs";
import { z } from "zod";
import { CampaignStateSchema, CampaignTemplateSchema, readCampaignBrief, readCampaignState, toPanelState, type CampaignState } from "@/genui/lib/campaign/source";
import { kitsOnCanvas } from "../brand/use-ad";
import { campaignTargets } from "./targets";
import { savedNotDrawn, updateCampaign, type PlanFn } from "./update";

export interface CampaignCtx {
  doc: Y.Doc; canvasId: string; panelId: string; picks: readonly Pick[]; fonts: readonly FontOption[];
  focusNodes?: (ids: readonly string[]) => void; plan?: PlanFn; keyboardUndo?: boolean;
}
export type CampaignActResult = { ok: true; status: string } | { ok: false; reason: string };

const S = CampaignStateSchema.shape;
const schemas = {
  "campaign.setBrief": z.strictObject({ headline: S.headline.optional(), subline: z.string().trim().max(400).optional(), cta: z.string().trim().max(60).optional() }),
  "campaign.setPicks": z.strictObject({ backgroundItemId: S.backgroundItemId.optional(), componentItemIds: S.componentItemIds.optional() }),
  "campaign.setStyle": z.strictObject({ colors: S.colors.optional(), fontItemId: S.fontItemId.optional() }),
  "campaign.setTemplate": z.strictObject({ index: z.number().int().min(0).max(4), template: CampaignTemplateSchema }),
  "campaign.update": z.strictObject({}),
  "campaign.focus": z.strictObject({ index: z.number().int().min(0).max(4) }),
} as const;
export type CampaignIntentName = keyof typeof schemas;

const no = (reason: string): CampaignActResult => ({ ok: false, reason });
const pickIds = (ctx: CampaignCtx) => new Set(ctx.picks.map((p) => p.itemId));
const write = (ctx: CampaignCtx, patch: Partial<CampaignState>, status: string): CampaignActResult => {
  setLivePanelState(ctx.doc, ctx.panelId, toPanelState(patch), LOCAL);
  return { ok: true, status };
};

function runEdit<K extends CampaignIntentName>(
  key: K, raw: unknown, ctx: CampaignCtx, invalid: string | ((e: z.ZodError) => string),
  fn: (data: z.infer<(typeof schemas)[K]>, o: { state: CampaignState; targetIds: string[] }) => CampaignActResult,
): CampaignActResult {
  const r = schemas[key].safeParse(raw);
  if (!r.success) return no(typeof invalid === "function" ? invalid(r.error) : invalid);
  const panel = getLivePanel(ctx.doc, ctx.panelId);
  if (!panel) return no("This panel was removed.");
  if (panel.locked) return no("The panel is locked.");
  const brief = readCampaignBrief(panel.source);
  return brief ? fn(r.data as z.infer<(typeof schemas)[K]>, { state: readCampaignState(panel.state, brief), targetIds: panel.targetIds }) : no("This panel needs a newer version of the app.");
}

export const campaignIntents = {
  "campaign.setBrief": (raw: unknown, ctx: CampaignCtx) =>
    runEdit("campaign.setBrief", raw, ctx, (e) => (e.issues[0]?.path[0] === "headline" ? "Write a headline." : "That text does not fit the brief."), (d) => write(ctx, d, "Brief saved")),

  "campaign.setPicks": (raw: unknown, ctx: CampaignCtx) =>
    runEdit("campaign.setPicks", raw, ctx, "That pick is not available here.", (d, o) => {
      const ok = pickIds(ctx);
      if ((d.backgroundItemId && d.backgroundItemId !== o.state.backgroundItemId && !ok.has(d.backgroundItemId)) || d.componentItemIds?.some((id) => !ok.has(id) && !o.state.componentItemIds.includes(id))) {
        return no("Pick that item on the canvas first.");
      }
      return write(ctx, d, "Picks saved");
    }),

  "campaign.setStyle": (raw: unknown, ctx: CampaignCtx) =>
    runEdit("campaign.setStyle", raw, ctx, "That style is not available here.", (d, o) => {
      const { colors, fontItemId } = d;
      if (colors !== undefined && colors !== "auto" && colors !== o.state.colors) {
        const ok = (colors.startsWith("kit:") && kitsOnCanvas(ctx.doc).some((k) => `kit:${k.frameId}` === colors)) || (colors.startsWith("item:") && pickIds(ctx).has(colors.slice(5)));
        if (!ok) return no("That colour source is not on this canvas.");
      }
      if (fontItemId !== undefined && fontItemId !== "auto" && fontItemId !== o.state.fontItemId && !ctx.fonts.some((f) => f.itemId === fontItemId)) return no("That font is not in the library.");
      return write(ctx, d, "Style saved");
    }),

  "campaign.setTemplate": (raw: unknown, ctx: CampaignCtx) =>
    runEdit("campaign.setTemplate", raw, ctx, "That layout is not available here.", (d, o) => {
      if (d.index >= o.targetIds.length) return no("That ad is not in this campaign.");
      const templates = o.targetIds.map((_, i) => o.state.templates[i] ?? "auto");
      templates[d.index] = d.template;
      return write(ctx, { templates }, "Layout saved");
    }),

  async "campaign.update"(raw: unknown, ctx: CampaignCtx): Promise<CampaignActResult> {
    if (!schemas["campaign.update"].safeParse(raw ?? {}).success) return no("That action is not available here.");
    const r = await updateCampaign(ctx.doc, ctx.canvasId, ctx.panelId, ctx.fonts, ctx.plan);
    if (!r.ok) return r;
    const kept = r.kept ? ` ${r.kept} locked node${r.kept === 1 ? "" : "s"} kept.` : "";
    const missed = r.notDrawn.length ? ` ${savedNotDrawn(r.notDrawn)}` : "";
    const keep = ctx.keyboardUndo === false ? "The saved ads keep the new brief." : "Cmd+Z undoes the canvas; the saved ads keep the new brief.";
    return { ok: true, status: `Updated ${r.updated} ad${r.updated === 1 ? "" : "s"}.${kept} ${keep}${missed}` };
  },

  "campaign.focus"(raw: unknown, ctx: CampaignCtx): CampaignActResult {
    const r = schemas["campaign.focus"].safeParse(raw);
    if (!r.success) return no("That ad is not in this campaign.");
    const panel = getLivePanel(ctx.doc, ctx.panelId), t = panel ? campaignTargets(ctx.doc, panel)[r.data.index] : undefined;
    if (!t?.frame) return no("That ad was deleted.");
    if (!ctx.focusNodes) return no("Open the canvas to show that ad.");
    ctx.focusNodes([t.id]);
    return { ok: true, status: "" };
  },
} satisfies Record<CampaignIntentName, (raw: unknown, ctx: CampaignCtx) => CampaignActResult | Promise<CampaignActResult>>;
