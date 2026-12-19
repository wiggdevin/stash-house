import { AD_TEMPLATE_IDS, GENUI_TARGETS_MAX, type GenPanelState } from "@stash/schema";
import { z } from "zod";
import { formatRootCall, parseRootProps, plainText, uniqueIds } from "../source-util";

export const campaignLibraryId = "campaign", campaignVersion = 1;
export const AD_PRESET_IDS = ["ad-square", "ad-portrait", "ad-story", "ad-link", "ad-wide"] as const;
const AdPresetIdSchema = z.enum(AD_PRESET_IDS);
export type AdPresetId = z.infer<typeof AdPresetIdSchema>;
export const CAMPAIGN_TEMPLATES = ["auto", ...AD_TEMPLATE_IDS] as const;
export const CampaignTemplateSchema = z.enum(CAMPAIGN_TEMPLATES);
export type CampaignTemplate = z.infer<typeof CampaignTemplateSchema>;
const CAMPAIGN_FRAMES_MAX = 5, itemId = z.string().min(1).max(200);

export const CampaignStateSchema = z.strictObject({
  name: z.string().trim().min(1).max(120), headline: z.string().trim().min(1).max(200),
  subline: z.string().trim().max(400).default(""), cta: z.string().trim().max(60).default(""),
  backgroundItemId: itemId.nullable(), componentItemIds: z.array(itemId).max(6),
  colors: z.string().max(140), fontItemId: z.string().max(200),
  formats: z.array(AdPresetIdSchema).min(1).max(CAMPAIGN_FRAMES_MAX),
  templates: z.array(CampaignTemplateSchema).max(CAMPAIGN_FRAMES_MAX),
  appliedHeadline: z.string().nullable(), appliedSubline: z.string().nullable(), appliedCta: z.string().nullable(),
});
export type CampaignState = z.infer<typeof CampaignStateSchema>;

export const campaignBriefProps = z.strictObject({
  name: plainText(120, 1), frameIds: uniqueIds(Math.min(CAMPAIGN_FRAMES_MAX, GENUI_TARGETS_MAX)),
  headline: plainText(200, 1), subline: plainText(400), cta: plainText(60),
});
type CampaignBriefProps = z.infer<typeof campaignBriefProps>;

export const readCampaignBrief = (source: string) => parseRootProps(source, "CampaignBrief", ["name", "frameIds", "headline", "subline", "cta"], campaignBriefProps, 4096);
export const campaignBriefSource = (p: CampaignBriefProps) => formatRootCall("CampaignBrief", [p.name, p.frameIds, p.headline, p.subline, p.cta]);
export const campaignProgram = (source: string) => { const p = readCampaignBrief(source); return p ? campaignBriefSource(p) : null; };

export const initialCampaignState = (p: CampaignBriefProps, formats: readonly AdPresetId[], extra: Partial<CampaignState> = {}): CampaignState =>
  CampaignStateSchema.parse({
    name: p.name, headline: p.headline, subline: p.subline, cta: p.cta, backgroundItemId: null, componentItemIds: [],
    colors: "auto", fontItemId: "auto", formats: [...formats], templates: p.frameIds.map(() => "auto"),
    appliedHeadline: null, appliedSubline: null, appliedCta: null, ...extra,
  });

export function readCampaignState(state: GenPanelState, brief: CampaignBriefProps): CampaignState {
  const base = initialCampaignState(brief, ["ad-square"]), out: Record<string, unknown> = {};
  for (const key of Object.keys(CampaignStateSchema.shape) as (keyof CampaignState)[]) {
    const r = CampaignStateSchema.shape[key].safeParse(state[key]);
    out[key] = r.success && state[key] !== undefined ? r.data : base[key];
  }
  return out as CampaignState;
}
export const toPanelState = (s: Partial<CampaignState>): GenPanelState => ({ ...s }) as GenPanelState;
