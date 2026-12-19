import { applyPalette, getFrame, LOCAL } from "@stash/doc";
import { AdTemplateIdSchema, AGENT_TOOL_INPUTS, type AdTemplateId } from "@stash/schema";
import type { Doc } from "yjs";
import { z } from "zod";
import { swatches } from "./lib/chat/source";
import { campaignIntents } from "@/maker/campaign/intents";
import { motionIntents } from "@/maker/motion/intents";
import { storyboardIntents } from "@/maker/storyboard/intents";

export interface PanelHost {
  doc: Doc | null;
  frameId: string | null;
  answer: ((text: string) => void) | null;
  adLayout?: (templateId: AdTemplateId) => void;
}

const briefField = z.string().trim().min(1).max(500);
const intentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("apply_palette"), swatches }),
  z.strictObject({ kind: z.literal("answer"), objective: briefField, audience: briefField }),
  z.strictObject({ kind: z.literal("apply_ad_layout"), templateId: AdTemplateIdSchema }),
]);
export type PanelIntent = z.infer<typeof intentSchema>;

export function dispatchIntent(raw: unknown, host: PanelHost): string {
  const intent = intentSchema.parse(raw);
  if (intent.kind === "apply_palette") {
    if (!host.doc || !host.frameId || !getFrame(host.doc, host.frameId)) throw new Error("Select a frame to apply the palette.");
    const input = AGENT_TOOL_INPUTS.apply_palette.parse({ frameId: host.frameId, swatches: intent.swatches, addSwatches: true });
    applyPalette(host.doc, input.frameId, intent.swatches, { addSwatches: input.addSwatches }, LOCAL);
    return "Palette applied";
  }
  if (intent.kind === "apply_ad_layout") {
    const frame = host.doc && host.frameId ? getFrame(host.doc, host.frameId) : null;
    if (!frame || frame.makeType !== "ad") throw new Error("Select an ad frame to apply a layout.");
    if (frame.locked) throw new Error("This frame is locked. Unlock it to apply a layout.");
    if (!host.adLayout) throw new Error("Layouts cannot be applied here.");
    host.adLayout(intent.templateId);
    return "Applying layout…";
  }
  if (!host.answer) throw new Error("Wait for the current reply to finish.");
  host.answer(`Campaign brief:\nObjective: ${intent.objective}\nAudience: ${intent.audience}`);
  return "Brief sent";
}

export const CAMPAIGN_INTENTS = campaignIntents;
export type CampaignIntentName = keyof typeof CAMPAIGN_INTENTS;
export const STORYBOARD_INTENTS = storyboardIntents;
export type StoryboardIntentName = keyof typeof STORYBOARD_INTENTS;
export const MOTION_INTENTS = motionIntents;
export type MotionIntentName = keyof typeof MOTION_INTENTS;
