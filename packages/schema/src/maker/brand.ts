import { z } from "zod";
import { ItemKindSchema } from "../kinds";
import { HexSchema, MediaRefSchema } from "../primitives";
import { FramePresetIdSchema, MakeIdSchema } from "./makes";
import { MadeFromSchema } from "./picks";
import { framePx, frameSize, itemId, nnInt, str, trimStr } from "./shared";

export const BRAND_ROLES = ["background", "surface", "text", "muted", "primary", "secondary", "accent", "border"] as const;
const BrandRoleSchema = z.enum(BRAND_ROLES);
export type BrandRole = z.infer<typeof BrandRoleSchema>;

const label = trimStr(40).regex(/^[^<>{}`;\\\n\r]*$/, "no markup characters");
const family = trimStr(120).regex(/^[\p{L}\p{N} ._-]+$/u, "letters, digits, space, dot, dash, underscore");

const BrandTypefaceSchema = z.strictObject({
  role: z.enum(["display", "text", "mono"]), family, fontItemId: itemId.nullable(),
  weights: z.array(z.number().int().min(100).max(900)).min(1).max(9),
});
export type BrandTypeface = z.infer<typeof BrandTypefaceSchema>;

const BrandSwatchSchema = z.strictObject({ name: label, hex: HexSchema, role: BrandRoleSchema });
export type BrandSwatch = z.infer<typeof BrandSwatchSchema>;

const BrandAssetSchema = z.strictObject({
  itemId, part: str(100).nullable(), role: z.enum(["logo", "component"]), itemKind: ItemKindSchema,
  title: str(200), media: MediaRefSchema.refine((m) => m.root !== "remote", "brand assets must be local media"),
  mediaKind: z.enum(["image", "video"]), width: z.number().positive().max(100_000).nullable(), height: z.number().positive().max(100_000).nullable(),
});
export type BrandAsset = z.infer<typeof BrandAssetSchema>;

export const BrandKitSpecSchema = z.strictObject({
  name: trimStr(120), palette: z.array(BrandSwatchSchema).min(2).max(12), typefaces: z.array(BrandTypefaceSchema).min(1).max(3),
  baseSize: z.number().min(10).max(32), scaleRatio: z.number().min(1.05).max(1.8), radius: z.number().min(0).max(64),
  assets: z.array(BrandAssetSchema).max(12).default([]), voice: z.array(label).max(8).default([]),
  sourceItemIds: z.array(itemId).max(40),
});
export type BrandKitSpec = z.infer<typeof BrandKitSpecSchema>;

export const AD_TEMPLATE_IDS = ["overlay", "split", "poster", "inset"] as const;
export const AdTemplateIdSchema = z.enum(AD_TEMPLATE_IDS);
export type AdTemplateId = z.infer<typeof AdTemplateIdSchema>;

export const AdSpecSchema = z.strictObject({
  templateId: AdTemplateIdSchema, headline: trimStr(200), subline: z.string().trim().max(400).default(""),
  cta: z.string().trim().max(60).default(""), background: BrandAssetSchema.nullable().default(null),
  components: z.array(BrandAssetSchema).max(6).default([]),
  colors: z.strictObject({ background: HexSchema, text: HexSchema, accent: HexSchema, onAccent: HexSchema }),
  font: z.strictObject({ family, fontItemId: itemId.nullable() }), brandMakeId: MakeIdSchema.nullable().default(null),
});
export type AdSpec = z.infer<typeof AdSpecSchema>;

const box = { slot: z.string().min(1).max(80), x: framePx, y: framePx, width: frameSize, height: frameSize };
export const NodePlanSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...box, type: z.literal("text"), text: z.string().min(1).max(2000),
    style: z.strictObject({
      fontFamily: z.string().min(1).max(120), fontItemId: str(200).nullable(), fontSize: z.number().min(4).max(800),
      fontWeight: z.number().int().min(100).max(900), lineHeight: z.number().min(0.5).max(4),
      letterSpacing: z.number().min(-0.5).max(2), color: HexSchema, align: z.enum(["left", "center", "right"]),
      textTransform: z.enum(["none", "uppercase", "lowercase"]).optional(),
    }),
  }),
  z.strictObject({ ...box, type: z.literal("swatch"), hex: HexSchema, label: str(80).nullable(), swatchRole: str(40).nullable() }),
  z.strictObject({
    ...box, type: z.literal("shape"), shape: z.enum(["rect", "ellipse", "line"]),
    style: z.strictObject({ fill: HexSchema.nullable(), stroke: HexSchema.nullable(), strokeWidth: z.number().min(0).max(200), radius: z.number().min(0).max(4096), opacity: z.number().min(0).max(1).optional() }),
  }),
  z.strictObject({ ...box, type: z.literal("layer"), asset: BrandAssetSchema, fit: z.enum(["cover", "contain", "fill"]), pickRole: z.enum(["background", "component"]).nullable(), radius: z.number().min(0).max(4096) }),
]);
export type NodePlan = z.infer<typeof NodePlanSchema>;
export const NODE_PLAN_MAX = 120;
export const NodePlanListSchema = z.array(NodePlanSchema).max(NODE_PLAN_MAX);

const adComposeBase = {
  templateId: AdTemplateIdSchema.optional(), headline: trimStr(200),
  subline: z.string().trim().max(400).optional(), cta: z.string().trim().max(60).optional(),
  backgroundItemId: itemId.optional(), componentItemIds: z.array(itemId).max(6).optional(),
  paletteItemId: itemId.optional(), brandMakeId: MakeIdSchema.optional(), fontItemId: itemId.optional(),
};
const AdComposeInputSchema = z.strictObject({ width: frameSize, height: frameSize, ...adComposeBase });
export type AdComposeInput = z.input<typeof AdComposeInputSchema>;

export const BrandKitRouteInputSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("derive"), name: trimStr(120), sourceItemIds: z.array(itemId).max(40).default([]),
    boardId: itemId.optional(), palette: z.array(HexSchema).min(2).max(12).optional(),
    fontItemIds: z.array(itemId).max(3).optional(), componentItemIds: z.array(itemId).max(6).optional(),
    // the make's rev the caller read (the agent's, from POST /makes): the route refuses (409) when it changed
    expectRev: nnInt.optional(),
  }),
  z.strictObject({ action: z.literal("write"), spec: BrandKitSpecSchema, expectRev: nnInt.optional() }),
  AdComposeInputSchema.extend({ action: z.literal("compose-ad"), persist: z.boolean().optional(), expectRev: nnInt.optional() }),
]);
export type BrandKitRouteInput = z.input<typeof BrandKitRouteInputSchema>;

const notes = z.array(str(300)).max(20);
export const BrandKitDeriveResponseSchema = z.object({ makeId: MakeIdSchema, rev: nnInt, spec: BrandKitSpecSchema, madeFrom: z.array(MadeFromSchema), plan: NodePlanListSchema, notes });
export const BrandKitWriteResponseSchema = z.object({ makeId: MakeIdSchema, rev: nnInt, outputs: z.array(z.object({ kind: z.enum(["design-md", "tokens-css"]), url: z.string(), bytes: nnInt })) });
export const AdComposeResponseSchema = z.object({ makeId: MakeIdSchema, spec: AdSpecSchema, madeFrom: z.array(MadeFromSchema), plan: NodePlanListSchema, notes });

export const AD_SPECS_MAX = 24;
export const AdSpecsCommitInputSchema = z.strictObject({ items: z.array(z.strictObject({ makeId: MakeIdSchema, compose: AdComposeInputSchema, spec: AdSpecSchema })).min(1).max(AD_SPECS_MAX) });
export const AdSpecsCommitResponseSchema = z.object({ stored: z.array(z.strictObject({ makeId: MakeIdSchema, rev: nnInt })) });

export const BRAND_MAKER_TOOL_INPUTS = {
  make_brand_kit: z.strictObject({
    name: trimStr(120), sourceItemIds: z.array(itemId).max(40).optional(), boardId: itemId.optional(),
    palette: z.array(HexSchema).min(2).max(12).optional(), fontItemIds: z.array(itemId).max(3).optional(),
  }),
  compose_ad: z.strictObject({ presetId: FramePresetIdSchema, ...adComposeBase }),
} as const;
