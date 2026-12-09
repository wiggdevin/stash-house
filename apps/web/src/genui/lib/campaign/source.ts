/**
 * The campaign surface's closed OpenUI library (slice 2C; make-types spec section 1). One root call,
 * `CampaignBrief(name, frameIds, headline, subline, cta)`, written by the agent after it composed one ad per format.
 * Pinned, it becomes a live panel whose `targetIds` are those frames and whose shared `state` (CampaignStateSchema,
 * versioned with this library) holds the brief. The source never changes after the pin; the state does.
 */
import { AD_TEMPLATE_IDS, GENUI_TARGETS_MAX, type GenPanelState } from "@stash/schema";
import { z } from "zod";

export const campaignLibraryId = "campaign";
export const campaignVersion = 1;

/** Ad frame presets a campaign can hold (FRAME_PRESETS with makeType "ad"). */
export const AD_PRESET_IDS = ["ad-square", "ad-portrait", "ad-story", "ad-link", "ad-wide"] as const;
export const AdPresetIdSchema = z.enum(AD_PRESET_IDS);
export type AdPresetId = z.infer<typeof AdPresetIdSchema>;

export const CAMPAIGN_TEMPLATES = ["auto", ...AD_TEMPLATE_IDS] as const;
export const CampaignTemplateSchema = z.enum(CAMPAIGN_TEMPLATES);
export type CampaignTemplate = z.infer<typeof CampaignTemplateSchema>;

/** Most ad frames one campaign controls (one per format). */
export const CAMPAIGN_FRAMES_MAX = 5;

const itemId = z.string().min(1).max(200);
/** Display text from the model: no control characters, trimmed. */
const text = (max: number) => z.string().max(max).regex(/^[^\p{Cc}]*$/u).refine((s) => s.trim() === s, "trimmed");

/**
 * The panel's shared state (Yjs, the live-panel node's `state`). Flat keys; arrays are replaced whole; every value
 * fits GenPanelStateValueSchema (scalar or short string[]), so the sync gate accepts it.
 */
export const CampaignStateSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  headline: z.string().trim().min(1).max(200),
  subline: z.string().trim().max(400).default(""),
  cta: z.string().trim().max(60).default(""),
  backgroundItemId: itemId.nullable(),
  componentItemIds: z.array(itemId).max(6),
  /** Same encoding as AdInputs.colors: "auto" | "kit:<frameId>" | "item:<itemId>". */
  colors: z.string().max(140),
  /** "auto" or a font-family item id. */
  fontItemId: z.string().max(200),
  formats: z.array(AdPresetIdSchema).min(1).max(CAMPAIGN_FRAMES_MAX),
  /** One chip per target, in targetIds order; "auto" keeps the frame's own layout. */
  templates: z.array(CampaignTemplateSchema).max(CAMPAIGN_FRAMES_MAX),
  appliedHeadline: z.string().nullable(),
  appliedSubline: z.string().nullable(),
  appliedCta: z.string().nullable(),
});
export type CampaignState = z.infer<typeof CampaignStateSchema>;

export const campaignBriefProps = z.strictObject({
  name: text(120).pipe(z.string().min(1)),
  frameIds: z
    .array(z.string().min(1).max(100))
    .min(1)
    .max(Math.min(CAMPAIGN_FRAMES_MAX, GENUI_TARGETS_MAX))
    .refine((ids) => new Set(ids).size === ids.length, "each frame once"),
  headline: text(200).pipe(z.string().min(1)),
  subline: text(400),
  cta: text(60),
});
export type CampaignBriefProps = z.infer<typeof campaignBriefProps>;

const SOURCE_MAX = 4096;

/** The checked props of a brief's source, or null. One root call with five positional JSON literals. */
export function readCampaignBrief(source: string): CampaignBriefProps | null {
  if (source.length > SOURCE_MAX) return null;
  const call = /^\s*root\s*=\s*CampaignBrief\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (!call) return null;
  let args: unknown;
  try {
    args = JSON.parse(`[${call[1]}]`);
  } catch {
    return null;
  }
  if (!Array.isArray(args) || args.length !== 5) return null;
  const parsed = campaignBriefProps.safeParse({ name: args[0], frameIds: args[1], headline: args[2], subline: args[3], cta: args[4] });
  return parsed.success ? parsed.data : null;
}

export function campaignBriefSource(p: CampaignBriefProps): string {
  return `root = CampaignBrief(${[p.name, p.frameIds, p.headline, p.subline, p.cta].map((a) => JSON.stringify(a)).join(", ")})`;
}

/** The re-serialised, checked program, or null. Never pass an unchecked program to the Renderer. */
export function campaignProgram(source: string): string | null {
  const p = readCampaignBrief(source);
  return p ? campaignBriefSource(p) : null;
}

/** The first state of a pinned brief: its copy, no picks, auto style, one auto chip per frame, nothing applied. */
export function initialCampaignState(p: CampaignBriefProps, formats: readonly AdPresetId[], extra: Partial<CampaignState> = {}): CampaignState {
  return CampaignStateSchema.parse({
    name: p.name,
    headline: p.headline,
    subline: p.subline,
    cta: p.cta,
    backgroundItemId: null,
    componentItemIds: [],
    colors: "auto",
    fontItemId: "auto",
    formats: [...formats],
    templates: p.frameIds.map(() => "auto"),
    appliedHeadline: null,
    appliedSubline: null,
    appliedCta: null,
    ...extra,
  });
}

/**
 * The panel's state read back from the node. A peer may have written a partial or older map, so each key falls back
 * to the brief on its own instead of the whole panel failing.
 */
export function readCampaignState(state: GenPanelState, brief: CampaignBriefProps): CampaignState {
  const base = initialCampaignState(brief, ["ad-square"]);
  const shape = CampaignStateSchema.shape;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(shape) as (keyof CampaignState)[]) {
    const r = shape[key].safeParse(state[key]);
    out[key] = r.success && state[key] !== undefined ? r.data : base[key];
  }
  return out as CampaignState;
}

/** State as the live panel stores it (GenPanelState values only). */
export const toPanelState = (s: Partial<CampaignState>): GenPanelState => ({ ...s }) as GenPanelState;
