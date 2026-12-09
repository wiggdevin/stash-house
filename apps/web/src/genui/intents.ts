import { applyPalette, getFrame, LOCAL } from "@stash/doc";
import { AdTemplateIdSchema, AGENT_TOOL_INPUTS, type AdTemplateId } from "@stash/schema";
import type { Doc } from "yjs";
import { z } from "zod";
import { swatches } from "./lib/chat/source";
import { appIntents } from "@/maker/app/intents";
import { campaignIntents } from "@/maker/campaign/intents";
import { motionIntents } from "@/maker/motion/intents";
import { storyboardIntents } from "@/maker/storyboard/intents";

export interface PanelHost {
  doc: Doc | null;
  frameId: string | null;
  answer: ((text: string) => void) | null;
  /** Ad sheet in the chat (slice 2x): lay out the selected ad frame with one template. Async; the host reports its own status. */
  adLayout?: (templateId: AdTemplateId) => void;
}
const briefField = z.string().trim().min(1).max(500);
const intentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("apply_palette"), swatches }),
  z.strictObject({ kind: z.literal("answer"), objective: briefField, audience: briefField }),
  z.strictObject({ kind: z.literal("apply_ad_layout"), templateId: AdTemplateIdSchema }),
]);
export type PanelIntent = z.infer<typeof intentSchema>;

const intents = {
  apply_palette({ swatches }: Extract<PanelIntent, {kind: "apply_palette"}>, { doc, frameId }: PanelHost) {
    if (!doc || !frameId || !getFrame(doc, frameId)) throw new Error("Select a frame to apply the palette.");
    const input = AGENT_TOOL_INPUTS.apply_palette.parse({ frameId, swatches, addSwatches: true });
    applyPalette(doc, input.frameId, swatches, { addSwatches: input.addSwatches }, LOCAL);
    return "Palette applied";
  },
  answer({ objective, audience }: Extract<PanelIntent, {kind: "answer"}>, host: PanelHost) {
    if (!host.answer) throw new Error("Wait for the current reply to finish.");
    host.answer(`Campaign brief:\nObjective: ${objective}\nAudience: ${audience}`);
    return "Brief sent";
  },
  apply_ad_layout({ templateId }: Extract<PanelIntent, { kind: "apply_ad_layout" }>, { doc, frameId, adLayout }: PanelHost) {
    const frame = doc && frameId ? getFrame(doc, frameId) : null;
    if (!frame || frame.makeType !== "ad") throw new Error("Select an ad frame to apply a layout.");
    if (frame.locked) throw new Error("This frame is locked. Unlock it to apply a layout.");
    if (!adLayout) throw new Error("Layouts cannot be applied here.");
    adLayout(templateId);
    return "Applying layout…";
  },
};

export function dispatchIntent(raw: unknown, host: PanelHost): string {
  const intent = intentSchema.parse(raw);
  if (intent.kind === "apply_palette") return intents.apply_palette(intent, host);
  if (intent.kind === "apply_ad_layout") return intents.apply_ad_layout(intent, host);
  return intents.answer(intent, host);
}

/**
 * Pinned campaign panel (slice 2C; make-types spec section 1): intent name → handler in `maker/campaign/intents.ts`.
 * Each is a person action with origin local-user; none is reachable from the chat's dispatchIntent.
 */
export const CAMPAIGN_INTENTS = {
  /** CampaignBrief fields → setPanelState. */
  "campaign.setBrief": campaignIntents["campaign.setBrief"],
  /** PickSlot (background, components) → setPanelState; ids must be canvas picks. */
  "campaign.setPicks": campaignIntents["campaign.setPicks"],
  /** StylePicker (brand kit or palette, font) → setPanelState({colors, fontItemId}). */
  "campaign.setStyle": campaignIntents["campaign.setStyle"],
  /** TemplateChips → setPanelState({templates}), the whole array. */
  "campaign.setTemplate": campaignIntents["campaign.setTemplate"],
  /** UpdateAds → compose-ad route per present target, then one LOCAL transaction (setFrameMake, applyPlan × N, applied*). */
  "campaign.update": campaignIntents["campaign.update"],
  /** FrameChip → focusNodes. */
  "campaign.focus": campaignIntents["campaign.focus"],
} as const;
export type CampaignIntentName = keyof typeof CAMPAIGN_INTENTS;

/** Storyboard panel (make-types spec section 2, S1): intent name → handler in `maker/storyboard/intents.ts`. */
export const STORYBOARD_INTENTS = {
  /** StoryboardStrip drag → setPages. */
  "storyboard.reorder": storyboardIntents["storyboard.reorder"],
  /** + Add shot / Duplicate → one LOCAL transaction: createFrame or duplicate, joinMake, shift later shots, move, setPages. */
  "storyboard.addShot": storyboardIntents["storyboard.addShot"],
  /** ShotCard fields → setShot. */
  "storyboard.setShot": storyboardIntents["storyboard.setShot"],
  /** BeatSheet → answer: a typed message; the agent runs make_storyboard. */
  "storyboard.create": storyboardIntents["storyboard.create"],
  /** CoverageFlags → focusNodes. */
  "storyboard.focusShot": storyboardIntents["storyboard.focusShot"],
  /** ShotStillPicker → web applyPlan (prefix "sb.still"). */
  "storyboard.setStill": storyboardIntents["storyboard.setStill"],
  /** Export → person route POST /api/makes/[id]/storyboard/sheet. */
  "storyboard.exportSheet": storyboardIntents["storyboard.exportSheet"],
  /** Export animatic → person route POST /api/makes/[id]/storyboard/animatic (MP4). */
  "storyboard.exportAnimatic": storyboardIntents["storyboard.exportAnimatic"],
} as const;
export type StoryboardIntentName = keyof typeof STORYBOARD_INTENTS;

/** App screens panel (make-types spec section 3, A1): intent name → handler in `maker/app/intents.ts`. */
export const APP_INTENTS = {
  /** FlowMap → focusNodes. */
  "app.focusScreen": appIntents["app.focusScreen"],
  /** LinkPicker → setLink. */
  "app.link": appIntents["app.link"],
  /** ScreenStates → one LOCAL transaction: duplicate, joinMake, rename, move below the parent, setPages. */
  "app.addState": appIntents["app.addState"],
  /** ReferenceShortlist → placeItem beside the selected screen. */
  "app.placeReference": appIntents["app.placeReference"],
  /** PlayFlow → none (opens the local player). */
  "app.play": appIntents["app.play"],
  /** Export → person route POST /api/makes/[id]/app/flow-sheet. */
  "app.exportFlow": appIntents["app.exportFlow"],
} as const;
export type AppIntentName = keyof typeof APP_INTENTS;

/** Motion panel (make-types spec section 4, M1): intent name → handler in `maker/motion/intents.ts`. */
export const MOTION_INTENTS = {
  /** MotionAudition → setAnim per node, one LOCAL transaction. */
  "motion.applyPreset": motionIntents["motion.applyPreset"],
  /** TimingControls → setTiming. */
  "motion.setTiming": motionIntents["motion.setTiming"],
  /** StepList → setAnim(nodeId, steps), the whole array. */
  "motion.setSteps": motionIntents["motion.setSteps"],
  /** StepList Clear → setAnim(nodeId, null). */
  "motion.clearNode": motionIntents["motion.clearNode"],
  /** Player Loop → none (player state only). */
  "motion.loop": motionIntents["motion.loop"],
  /** Render → person route POST /api/makes/[id]/motion/render. */
  "motion.render": motionIntents["motion.render"],
  /** Poster → person route POST /api/makes/[id]/export with t. */
  "motion.poster": motionIntents["motion.poster"],
} as const;
export type MotionIntentName = keyof typeof MOTION_INTENTS;
