import { findPlacement, getFrame, LOCAL, pinLivePanel, type OpOrigin } from "@stash/doc";
import type * as Y from "yjs";
import { AD_PRESET_IDS, campaignBriefSource, campaignLibraryId, campaignVersion, initialCampaignState, readCampaignBrief, toPanelState, type AdPresetId, type CampaignState } from "@/genui/lib/campaign/source";
import { readAd } from "../brand/read";

const SIZES: Record<AdPresetId, number> = { "ad-square": 1, "ad-portrait": 1080 / 1350, "ad-story": 1080 / 1920, "ad-link": 1200 / 628, "ad-wide": 1920 / 1080 };
function formatOf(f: { presetId: string; width: number; height: number }): AdPresetId {
  if ((AD_PRESET_IDS as readonly string[]).includes(f.presetId)) return f.presetId as AdPresetId;
  const r = f.width / f.height;
  return AD_PRESET_IDS.reduce((best, id) => (Math.abs(Math.log(SIZES[id] / r)) < Math.abs(Math.log(SIZES[best] / r)) ? id : best));
}

export function pinCampaignBrief(doc: Y.Doc, source: string, opts: { state?: Partial<CampaignState>; origin?: OpOrigin; width?: number } = {}): { ok: true; id: string } | { ok: false; message: string } {
  const brief = readCampaignBrief(source);
  if (!brief) return { ok: false, message: "This campaign panel cannot be pinned." };
  const frames = brief.frameIds.map((id) => getFrame(doc, id));
  const bad = frames.findIndex((f) => !f || f.makeType !== "ad");
  if (bad >= 0) return { ok: false, message: `Ad ${bad + 1} of this campaign is not on this canvas.` };
  const ads = frames as NonNullable<(typeof frames)[number]>[];
  const held = ads.map((f) => readAd(doc, f.id)).find((a) => a.built);
  const picks: Partial<CampaignState> = held ? { backgroundItemId: held.backgroundItemId, componentItemIds: held.componentItemIds.slice(0, 6) } : {};
  const width = opts.width ?? 400, height = 880;
  const tl = findPlacement(doc, {
    start: { x: Math.max(...ads.map((f) => f.left + f.width / 2)) + 40, y: Math.min(...ads.map((f) => f.top - f.height / 2)) },
    width, height, direction: "right",
  });
  try {
    const id = pinLivePanel(
      doc,
      {
        libraryId: campaignLibraryId, version: campaignVersion, source: campaignBriefSource(brief), targetIds: brief.frameIds,
        x: tl.x + width / 2, y: tl.y + height / 2, width, height, name: brief.name,
        state: toPanelState(initialCampaignState(brief, ads.map(formatOf), { ...picks, ...opts.state })),
      },
      opts.origin ?? LOCAL,
    );
    return { ok: true, id };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "The panel could not be pinned." };
  }
}
