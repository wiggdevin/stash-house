import { z } from "zod";
import { ItemKindSchema } from "../kinds";
import { HexSchema, MediaRefSchema } from "../primitives";
import { FramePresetIdSchema, MakeIdSchema } from "./makes";
import { MadeFromSchema } from "./picks";
import { itemId } from "./shared";

/**
 * Maker-C: brand kit and ad composer (contract: docs/CONTRACT.md "Maker layer"). The engines live in
 * `@stash/maker/brand` and `@stash/maker/ad`; this file holds the shapes they share with the agent and the routes.
 */

/** Palette roles of a brand kit, in display order. Roles are assigned by contrast maths (`@stash/maker/brand`). */
export const BRAND_ROLES = ["background", "surface", "text", "muted", "primary", "secondary", "accent", "border"] as const;
export const BrandRoleSchema = z.enum(BRAND_ROLES);
export type BrandRole = z.infer<typeof BrandRoleSchema>;

/** Swatch and typeface names are library text: printable, short, no markup or CSS/Markdown control characters. */
const label = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[^<>{}`;\\\n\r]*$/, "no markup characters");
const family = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[\p{L}\p{N} ._-]+$/u, "letters, digits, space, dot, dash, underscore");

export const BrandTypefaceSchema = z.strictObject({
  role: z.enum(["display", "text", "mono"]),
  family,
  /** A library font-family item; null = system stack. */
  fontItemId: itemId.nullable(),
  weights: z.array(z.number().int().min(100).max(900)).min(1).max(9),
});
export type BrandTypeface = z.infer<typeof BrandTypefaceSchema>;

export const BrandSwatchSchema = z.strictObject({ name: label, hex: HexSchema, role: BrandRoleSchema });
export type BrandSwatch = z.infer<typeof BrandSwatchSchema>;

/** A logo or component drawn on the kit's pages: a library item's local media (remote media is refused). */
export const BrandAssetSchema = z.strictObject({
  itemId,
  part: z.string().max(100).nullable(),
  role: z.enum(["logo", "component"]),
  itemKind: ItemKindSchema,
  title: z.string().max(200),
  media: MediaRefSchema.refine((m) => m.root !== "remote", "brand assets must be local media"),
  mediaKind: z.enum(["image", "video"]),
  width: z.number().positive().max(100_000).nullable(),
  height: z.number().positive().max(100_000).nullable(),
});
export type BrandAsset = z.infer<typeof BrandAssetSchema>;

/** Stored in make.spec for a brand-kit make (and on its frame); written as DESIGN.md + tokens.css on export. */
export const BrandKitSpecSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  palette: z.array(BrandSwatchSchema).min(2).max(12),
  typefaces: z.array(BrandTypefaceSchema).min(1).max(3),
  /** Base type size (px) and scale ratio for the type ramp. */
  baseSize: z.number().min(10).max(32),
  scaleRatio: z.number().min(1.05).max(1.8),
  radius: z.number().min(0).max(64),
  /** Logos and components, in page order. */
  assets: z.array(BrandAssetSchema).max(12).default([]),
  /** Voice words (from the sources' tags; the user edits them). */
  voice: z.array(label).max(8).default([]),
  /** Library items the kit was drawn from (data only). */
  sourceItemIds: z.array(itemId).max(40),
});
export type BrandKitSpec = z.infer<typeof BrandKitSpecSchema>;
export type BrandKitSpecInput = z.input<typeof BrandKitSpecSchema>;

/** Ad layout templates (`@stash/maker/ad` AD_TEMPLATES). */
export const AD_TEMPLATE_IDS = ["overlay", "split", "poster", "inset"] as const;
export const AdTemplateIdSchema = z.enum(AD_TEMPLATE_IDS);
export type AdTemplateId = z.infer<typeof AdTemplateIdSchema>;

/** What the ad composer lays out; kept on the ad frame so the panel can recompose after an edit. */
export const AdSpecSchema = z.strictObject({
  templateId: AdTemplateIdSchema,
  headline: z.string().trim().min(1).max(200),
  subline: z.string().trim().max(400).default(""),
  cta: z.string().trim().max(60).default(""),
  background: BrandAssetSchema.nullable().default(null),
  components: z.array(BrandAssetSchema).max(6).default([]),
  colors: z.strictObject({ background: HexSchema, text: HexSchema, accent: HexSchema, onAccent: HexSchema }),
  font: z.strictObject({ family, fontItemId: itemId.nullable() }),
  /** Brand kit make the colours and font came from, if any. */
  brandMakeId: MakeIdSchema.nullable().default(null),
});
export type AdSpec = z.infer<typeof AdSpecSchema>;
export type AdSpecInput = z.input<typeof AdSpecSchema>;

/**
 * One native node a maker engine wants on a frame (frame-local top-left px). The web panel and the agent apply it
 * with @stash/doc maker ops; `slot` names it so a re-layout replaces the nodes the engine made and nothing else.
 */
const box = { slot: z.string().min(1).max(80), x: z.number().min(-8192).max(16384), y: z.number().min(-8192).max(16384), width: z.number().positive().max(8192), height: z.number().positive().max(8192) };
export const NodePlanSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...box,
    type: z.literal("text"),
    text: z.string().min(1).max(2000),
    style: z.strictObject({
      fontFamily: z.string().min(1).max(120),
      fontItemId: z.string().max(200).nullable(),
      fontSize: z.number().min(4).max(800),
      fontWeight: z.number().int().min(100).max(900),
      lineHeight: z.number().min(0.5).max(4),
      letterSpacing: z.number().min(-0.5).max(2),
      color: HexSchema,
      align: z.enum(["left", "center", "right"]),
      textTransform: z.enum(["none", "uppercase", "lowercase"]).optional(),
    }),
  }),
  z.strictObject({ ...box, type: z.literal("swatch"), hex: HexSchema, label: z.string().max(80).nullable(), swatchRole: z.string().max(40).nullable() }),
  z.strictObject({
    ...box,
    type: z.literal("shape"),
    shape: z.enum(["rect", "ellipse", "line"]),
    style: z.strictObject({ fill: HexSchema.nullable(), stroke: HexSchema.nullable(), strokeWidth: z.number().min(0).max(200), radius: z.number().min(0).max(4096), opacity: z.number().min(0).max(1).optional() }),
  }),
  z.strictObject({ ...box, type: z.literal("layer"), asset: BrandAssetSchema, fit: z.enum(["cover", "contain", "fill"]), pickRole: z.enum(["background", "component"]).nullable(), radius: z.number().min(0).max(4096) }),
]);
export type NodePlan = z.infer<typeof NodePlanSchema>;
export const NODE_PLAN_MAX = 120;
export const NodePlanListSchema = z.array(NodePlanSchema).max(NODE_PLAN_MAX);

/** POST /api/makes/[makeId]/brand-kit (owner Maker-C). */
export const BrandKitRouteInputSchema = z.discriminatedUnion("action", [
  /** Derive a spec from library items (and an optional palette and fonts); stores it on the make. */
  z.strictObject({
    action: z.literal("derive"),
    name: z.string().trim().min(1).max(120),
    sourceItemIds: z.array(itemId).max(40).default([]),
    boardId: itemId.optional(),
    palette: z.array(HexSchema).min(2).max(12).optional(),
    fontItemIds: z.array(itemId).max(3).optional(),
    /** Items the user picked as components (logos and marks are found by kind). */
    componentItemIds: z.array(itemId).max(6).optional(),
  }),
  /** Store an edited spec and write DESIGN.md + tokens.css. `expectRev` refuses a stale edit (409). */
  z.strictObject({ action: z.literal("write"), spec: BrandKitSpecSchema, expectRev: z.number().int().min(0).optional() }),
  /**
   * Compose an ad (the make is an ad make): resolve items, check them, store the spec, answer the node plan. With
   * `persist: false` nothing is stored (a campaign Update plans every ad first, then stores them all through
   * POST /api/makes/ad-specs in one transaction).
   */
  z.strictObject({
    action: z.literal("compose-ad"),
    persist: z.boolean().optional(),
    width: z.number().positive().max(8192),
    height: z.number().positive().max(8192),
    templateId: AdTemplateIdSchema.optional(),
    headline: z.string().trim().min(1).max(200),
    subline: z.string().trim().max(400).optional(),
    cta: z.string().trim().max(60).optional(),
    backgroundItemId: itemId.optional(),
    componentItemIds: z.array(itemId).max(6).optional(),
    paletteItemId: itemId.optional(),
    brandMakeId: MakeIdSchema.optional(),
    fontItemId: itemId.optional(),
  }),
]);
export type BrandKitRouteInput = z.input<typeof BrandKitRouteInputSchema>;

export const BrandKitDeriveResponseSchema = z.object({
  makeId: MakeIdSchema,
  rev: z.number().int().min(0),
  spec: BrandKitSpecSchema,
  madeFrom: z.array(MadeFromSchema),
  plan: NodePlanListSchema,
  /** Plain notes for the user (sources skipped, fallbacks taken). */
  notes: z.array(z.string().max(300)).max(20),
});
export const BrandKitWriteResponseSchema = z.object({
  makeId: MakeIdSchema,
  rev: z.number().int().min(0),
  outputs: z.array(z.object({ kind: z.enum(["design-md", "tokens-css"]), url: z.string(), bytes: z.number().int().nonnegative() })),
});
export const AdComposeResponseSchema = z.object({
  makeId: MakeIdSchema,
  spec: AdSpecSchema,
  madeFrom: z.array(MadeFromSchema),
  plan: NodePlanListSchema,
  notes: z.array(z.string().max(300)).max(20),
});

/** compose-ad inputs without `action` and `persist`: what POST /api/makes/ad-specs recomputes per make. */
export const AdComposeInputSchema = z.strictObject({
  width: z.number().positive().max(8192),
  height: z.number().positive().max(8192),
  templateId: AdTemplateIdSchema.optional(),
  headline: z.string().trim().min(1).max(200),
  subline: z.string().trim().max(400).optional(),
  cta: z.string().trim().max(60).optional(),
  backgroundItemId: itemId.optional(),
  componentItemIds: z.array(itemId).max(6).optional(),
  paletteItemId: itemId.optional(),
  brandMakeId: MakeIdSchema.optional(),
  fontItemId: itemId.optional(),
});
export type AdComposeInput = z.input<typeof AdComposeInputSchema>;
export const AD_SPECS_MAX = 24;
/**
 * POST /api/makes/ad-specs: store several ads' specs (and madeFrom) in one SQLite transaction. The server recomputes
 * each spec from `compose` and refuses (409, nothing stored) when any differs from the `spec` the caller planned with.
 */
export const AdSpecsCommitInputSchema = z.strictObject({
  items: z.array(z.strictObject({ makeId: MakeIdSchema, compose: AdComposeInputSchema, spec: AdSpecSchema })).min(1).max(AD_SPECS_MAX),
});
export const AdSpecsCommitResponseSchema = z.object({ stored: z.array(z.strictObject({ makeId: MakeIdSchema, rev: z.number().int().min(0) })) });

export const BRAND_MAKER_TOOL_INPUTS = {
  /** Build a brand kit (pages 1920x1080) from library items, a board, or a palette and fonts. */
  make_brand_kit: z.strictObject({
    name: z.string().trim().min(1).max(120),
    sourceItemIds: z.array(itemId).max(40).optional(),
    boardId: itemId.optional(),
    palette: z.array(HexSchema).min(2).max(12).optional(),
    fontItemIds: z.array(itemId).max(3).optional(),
  }),
  /** Compose an ad frame: headline, optional subline and CTA, a background pick, components, palette and font. */
  compose_ad: z.strictObject({
    presetId: FramePresetIdSchema,
    headline: z.string().trim().min(1).max(200),
    subline: z.string().trim().max(400).optional(),
    cta: z.string().trim().max(60).optional(),
    backgroundItemId: itemId.optional(),
    componentItemIds: z.array(itemId).max(6).optional(),
    paletteItemId: itemId.optional(),
    brandMakeId: z.string().regex(/^m_[0-9a-f]{32}$/).optional(),
    fontItemId: itemId.optional(),
    templateId: AdTemplateIdSchema.optional(),
  }),
} as const;

export const BRAND_MAKER_PENDING: readonly (keyof typeof BRAND_MAKER_TOOL_INPUTS)[] = [];
