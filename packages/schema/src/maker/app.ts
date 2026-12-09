import { z } from "zod";
import { FramePresetIdSchema } from "./makes";
import { itemId, nodeId } from "./shared";

/**
 * App screens (wave 3, make-types spec section 3). Owner: integrator (W3-0); A1 may empty APP_MAKER_PENDING.
 * Screens are `app-screen` frames of one make (order = `page`, `device` from the preset). A hotspot is any native node
 * with `linkTo` (frame id). make.spec is null; outputs use the existing `makes.outputs`.
 */

export const APP_LIMITS = { maxScreens: 12, maxLinks: 48 } as const;

export const APP_PRESET_IDS = ["app-iphone", "app-android", "app-tablet", "app-desktop"] as const;


export const APP_MAKER_TOOL_INPUTS = {
  /** Device screens in a row, one make, status bar nodes, a reference card beside each screen that names one. */
  make_app_screens: z.strictObject({
    title: z.string().trim().min(1).max(200),
    presetId: FramePresetIdSchema.refine((p) => (APP_PRESET_IDS as readonly string[]).includes(p), "use app-iphone, app-android, app-tablet or app-desktop"),
    screens: z
      .array(z.strictObject({ name: z.string().trim().min(1).max(120), referenceItemId: itemId.optional() }))
      .min(1)
      .max(APP_LIMITS.maxScreens),
  }),
  /** setLink per link: a node (own or selected) links to an app-screen frame of the same make. */
  link_screens: z.strictObject({
    links: z.array(z.strictObject({ nodeId, toFrameId: nodeId })).min(1).max(APP_LIMITS.maxLinks),
  }),
} as const;

/** A1 empties this when its handlers work. */
export const APP_MAKER_PENDING: readonly (keyof typeof APP_MAKER_TOOL_INPUTS)[] = [];
