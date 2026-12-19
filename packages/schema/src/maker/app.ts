import { z } from "zod";
import { FramePresetIdSchema } from "./makes";
import { itemId, nodeId, trimStr } from "./shared";

const APP_LIMITS = { maxScreens: 12, maxLinks: 48 } as const;
export const APP_PRESET_IDS = ["app-iphone", "app-android", "app-tablet", "app-desktop"] as const;

export const APP_MAKER_TOOL_INPUTS = {
  make_app_screens: z.strictObject({
    title: trimStr(200),
    presetId: FramePresetIdSchema.refine((p) => (APP_PRESET_IDS as readonly string[]).includes(p), "use app-iphone, app-android, app-tablet or app-desktop"),
    screens: z.array(z.strictObject({ name: trimStr(120), referenceItemId: itemId.optional() })).min(1).max(APP_LIMITS.maxScreens),
  }),
  link_screens: z.strictObject({ links: z.array(z.strictObject({ nodeId, toFrameId: nodeId })).min(1).max(APP_LIMITS.maxLinks) }),
} as const;
