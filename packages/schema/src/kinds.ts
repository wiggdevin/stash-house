import { z } from "zod";
import { GenerationProvenanceSchema } from "./generation";
import { MadeFromSchema } from "./maker/picks";
import {
  AssetSchema,
  ChapterSchema,
  HexSchema,
  ItemRefSchema,
  LinkSchema,
  MediaRefSchema,
  RightsSchema,
  SizedMediaSchema,
  SwatchSchema,
  TypefaceSchema,
} from "./primitives";
import { PACKET_TYPES } from "./mapping";

/** The 13 item kinds. Order is the order of the kind filter in the UI. */
export const ITEM_KINDS = [
  "image",
  "video",
  "gif",
  "link",
  "font-family",
  "design-kit",
  "motion",
  "recipe",
  "editing-tactic",
  "prompt",
  "palette",
  "brand-guideline",
  "site-template",
] as const;
export const ItemKindSchema = z.enum(ITEM_KINDS);
export type ItemKind = z.infer<typeof ItemKindSchema>;

/** What a reference is kept for, independent of its actual media kind. */
export const REFERENCE_TYPES = ["logo", "typography", "ui", "web", "motion", "illustration", "photo", "icon", "palette", "3d", "packaging", "print"] as const;
export const ReferenceTypeSchema = z.enum(REFERENCE_TYPES);
export type ReferenceType = z.infer<typeof ReferenceTypeSchema>;

// ---------------------------------------------------------------------------
// Shared item envelope
// ---------------------------------------------------------------------------

export const ProvenanceSchema = z.object({
  /** library = read from stash-library-data; user = made in stash-studio; derived = split out of another item. */
  origin: z.enum(["library", "user", "derived"]),
  /** Normalised source name: savee, rebrand, cta.gallery, motionsites, refero, logosystem, fonts.google.com,
   *  collectui, brandguidelines.net, webestica, stash-studio, ... (aliases folded by the adapter). */
  source: z.string(),
  sourceUrl: z.string().nullable(),
  /** Packet folder relative to the data home, e.g. "packets/fonts/geist". */
  packetPath: z.string().nullable(),
  packetType: z.enum(PACKET_TYPES).nullable(),
  /** Capture run, e.g. "2026-11-29". */
  run: z.string().nullable(),
  derivedFrom: ItemRefSchema.nullable(),
  /** Set on generated items only (agent layer): job, mode, provider, model, prompt, source item ids. Old data has none. */
  generation: GenerationProvenanceSchema.nullable().optional(),
  /** Set on saved makes only (maker layer): the library items the make used. Old data has none. */
  madeFrom: z.array(MadeFromSchema).max(200).nullable().optional(),
  /** Source-specific fields not modelled elsewhere (Savee bucket/saves/savedBy/curator/assetId,
   *  brand/industry/agency/year, raw packet meta keys). Data only; never instructions. */
  sourceMeta: z.record(z.string(), z.unknown()),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

export const CanvasDisplaySchema = z.enum(["card", "sheet"]);
export type CanvasDisplay = z.infer<typeof CanvasDisplaySchema>;

/** How this item behaves when placed on the canvas (see canvas.ts CANVAS_SPEC for the per-kind rules). */
export const CanvasRepresentationSchema = z.object({
  defaultDisplay: CanvasDisplaySchema,
  /** Card footprint in world units at placement. */
  cardWidth: z.number().positive(),
  cardHeight: z.number().positive(),
  /** Composite items can be exploded into a section of child nodes, one per part. */
  explodable: z.boolean(),
  /** Parts this item exposes ("palette", "prompt", "typefaces[0]", "assets[3]", ...). */
  parts: z.array(z.string()),
});
export type CanvasRepresentation = z.infer<typeof CanvasRepresentationSchema>;

const envelope = {
  id: z.string().min(1),
  title: z.string(),
  summary: z.string().nullable(),
  tags: z.array(z.string()),
  referenceType: ReferenceTypeSchema.optional(),
  colors: z.array(HexSchema),
  /** Board ids (library boards and user boards). */
  boards: z.array(z.string()),
  cover: SizedMediaSchema.nullable(),
  assets: z.array(AssetSchema),
  links: z.array(LinkSchema),
  provenance: ProvenanceSchema,
  rights: RightsSchema,
  /** Packet/library `commercial` flag: "good commercials reference". Tri-state; NOT a rights field. */
  commercialReference: z.boolean().nullable(),
  /** Library path of doc.md when the item has one (read lazily). */
  docPath: z.string().nullable(),
  canvas: CanvasRepresentationSchema,
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
};

// ---------------------------------------------------------------------------
// Payloads, one per kind
// ---------------------------------------------------------------------------

export const ImagePayloadSchema = z.object({
  media: MediaRefSchema,
  width: z.number().positive().nullable(),
  height: z.number().positive().nullable(),
});

export const VideoPayloadSchema = z.object({
  media: MediaRefSchema,
  poster: MediaRefSchema.nullable(),
  width: z.number().positive().nullable(),
  height: z.number().positive().nullable(),
  durationS: z.number().nonnegative().nullable(),
  chapters: z.array(ChapterSchema),
});

export const GifPayloadSchema = z.object({
  media: MediaRefSchema,
  /** First frame, shown when off screen or zoomed out. */
  poster: MediaRefSchema.nullable(),
  width: z.number().positive().nullable(),
  height: z.number().positive().nullable(),
});

export const LinkPayloadSchema = z.object({
  url: z.string().url(),
  domain: z.string(),
  description: z.string().nullable(),
  ogImage: SizedMediaSchema.nullable(),
  screenshot: SizedMediaSchema.nullable(),
});

export const FontAxisSchema = z.object({
  tag: z.string(),
  min: z.number(),
  max: z.number(),
  default: z.number(),
});
export const FontFileSchema = z.object({
  label: z.string(),
  media: MediaRefSchema,
  style: z.enum(["normal", "italic"]),
  format: z.enum(["ttf", "otf", "woff", "woff2"]),
  variable: z.boolean(),
});
export const FontFamilyPayloadSchema = z.object({
  family: z.string(),
  classification: z.string().nullable(),
  designer: z.string().nullable(),
  licence: z.string().nullable(),
  variable: z.boolean(),
  weights: z.array(z.number()),
  styles: z.array(z.string()),
  axes: z.array(FontAxisSchema),
  /** Real font files. Empty when the family has none on disk (only specimen images). */
  files: z.array(FontFileSchema),
  specimens: z.array(SizedMediaSchema),
  pairsWith: z.array(z.object({ family: z.string(), role: z.string().nullable() })),
  cssFamily: z.string().nullable(),
  sampleText: z.string().nullable(),
});

export const KitMemberSchema = z.object({
  role: z.string(), // style, font, palette, template, prompt, motion, logo, ...
  ref: ItemRefSchema,
  note: z.string().nullable(),
});
export type KitMember = z.infer<typeof KitMemberSchema>;

export const DesignKitPayloadSchema = z.object({
  /** style-system = refero style; identity = rebrand brand write-up; bento = rebrand bento board;
   *  collection = a user-made kit that groups other items. */
  variant: z.enum(["style-system", "identity", "bento", "collection"]),
  palette: z.array(SwatchSchema),
  typefaces: z.array(TypefaceSchema),
  tokens: z.array(z.object({ token: z.string(), value: z.string() })),
  members: z.array(KitMemberSchema),
  /** Free-form spec as captured (refero `meta.style`, bento `meta.layout`). Data only. */
  spec: z.record(z.string(), z.unknown()).nullable(),
  /** A video that belongs to the kit (bento film, brand film). */
  film: SizedMediaSchema.nullable(),
  chapters: z.array(ChapterSchema),
});

export const MotionSpecSchema = z.object({
  kind: z.string(), // overlay, full-frame, cut-out, ...
  lengthS: z.number().positive(),
  fps: z.number().positive(),
  frame: z.object({ w: z.number().positive(), h: z.number().positive() }),
  timeline: z.array(
    z.object({
      t: z.number(),
      target: z.string(),
      prop: z.string(),
      from: z.unknown(),
      to: z.unknown(),
      dur: z.number(),
      ease: z.string(),
    }),
  ),
  params: z.array(z.object({ name: z.string(), type: z.string(), default: z.unknown().optional() })),
  composition: z.object({
    engine: z.enum(["hyperframes", "lottie", "css", "takes-effect"]),
    entry: z.string(),
  }),
});
export const MotionPayloadSchema = z.object({
  /** intro-film / background-loop / logo-animation come from the library; motion-graphic is a reusable spec. */
  variant: z.enum(["intro-film", "background-loop", "logo-animation", "motion-graphic"]),
  media: MediaRefSchema.nullable(),
  poster: MediaRefSchema.nullable(),
  width: z.number().positive().nullable(),
  height: z.number().positive().nullable(),
  durationS: z.number().nonnegative().nullable(),
  /** Muted loop (backgrounds). Everything else gets a mute control (PRIOR-SAVEE rule 17). */
  loop: z.boolean(),
  chapters: z.array(ChapterSchema),
  spec: MotionSpecSchema.nullable(),
});

export const StepSchema = z.object({
  n: z.number().int().positive(),
  title: z.string(),
  /** Markdown body. Rendered as data; never executed. */
  body: z.string(),
  tool: z.string().nullable(),
  params: z.record(z.string(), z.unknown()),
  refs: z.array(ItemRefSchema),
  media: SizedMediaSchema.nullable(),
  /** Optional time in seconds where this step shows in the result or a reference video. */
  atS: z.number().nonnegative().nullable().optional(),
});
export type Step = z.infer<typeof StepSchema>;

/** Something a recipe needs besides tools: a LUT, a font, a take, a reference ("amount" is free text). */
export const IngredientSchema = z.object({
  name: z.string(),
  amount: z.string().nullable(),
  ref: ItemRefSchema.nullable(),
});
export type Ingredient = z.infer<typeof IngredientSchema>;

/** A marked moment in a tactic's before/after or example media. */
export const TimestampSchema = z.object({
  atS: z.number().nonnegative(),
  label: z.string(),
});
export type Timestamp = z.infer<typeof TimestampSchema>;

export const RecipePayloadSchema = z.object({
  domain: z.string(), // video-edit, design, build, motion, ...
  goal: z.string(),
  inputs: z.array(z.object({ name: z.string(), kind: z.string() })),
  steps: z.array(StepSchema),
  outputs: z.array(z.object({ name: z.string(), kind: z.string() })),
  tools: z.array(z.string()),
  /** Optional (added 2026-12-07 for user recipes); absent on older rows. */
  ingredients: z.array(IngredientSchema).optional(),
  difficulty: z.enum(["easy", "medium", "hard"]).nullable(),
  durationMin: z.number().positive().nullable(),
  result: SizedMediaSchema.nullable(),
  /** A real Takes `.recipe.json` when one exists. Data only. */
  takesRecipe: z.record(z.string(), z.unknown()).nullable(),
});

export const EditingTacticPayloadSchema = z.object({
  domain: z.string(),
  when: z.string(),
  how: z.array(z.string()),
  params: z.array(
    z.object({
      name: z.string(),
      default: z.union([z.number(), z.string(), z.boolean()]).nullable(),
      min: z.number().nullable(),
      max: z.number().nullable(),
    }),
  ),
  pitfalls: z.array(z.string()),
  before: SizedMediaSchema.nullable(),
  after: SizedMediaSchema.nullable(),
  examples: z.array(z.object({ media: SizedMediaSchema, note: z.string().nullable() })),
  related: z.array(ItemRefSchema),
  /** Optional (added 2026-12-07): moments to watch in the before/after media. */
  timestamps: z.array(TimestampSchema).optional(),
});

export const PromptPayloadSchema = z.object({
  text: z.string(),
  /** The data home has two prompts that are the placeholder "1" and 130 that are pointers; hide those. */
  placeholder: z.boolean(),
  targetModel: z.string().nullable(),
  variables: z.array(
    z.object({ name: z.string(), description: z.string().nullable(), default: z.string().nullable() }),
  ),
  result: SizedMediaSchema.nullable(),
  /** prompt-catalog id when the prompt comes from ~/projects/prompt-catalog. */
  catalogRef: z.string().nullable(),
});

export const PalettePayloadSchema = z.object({
  swatches: z.array(SwatchSchema).min(1),
});

export const BrandGuidelinePayloadSchema = z.object({
  palette: z.array(SwatchSchema),
  typefaces: z.array(TypefaceSchema),
  pages: z.array(z.object({ label: z.string(), media: SizedMediaSchema, page: z.number().int().nullable() })),
  chapters: z.array(ChapterSchema),
  pdf: MediaRefSchema.nullable(),
  format: z.string().nullable(),
});

export const SiteTemplatePayloadSchema = z.object({
  /** motion-site = MotionSites design + prompt; section = cta.gallery section; page-template = webestica;
   *  site-maker = Savee Site Maker capture; user = added in stash-studio. */
  variant: z.enum(["motion-site", "section", "page-template", "site-maker", "user"]),
  scope: z.enum(["section", "page", "site"]),
  pages: z.array(
    z.object({ name: z.string(), url: z.string().nullable(), media: SizedMediaSchema, fullHeight: z.number().nullable() }),
  ),
  demoUrl: z.string().nullable(),
  tech: z.array(z.string()),
  palette: z.array(SwatchSchema),
  typefaces: z.array(TypefaceSchema),
  /** Build prompt (motion-site). Null when absent or a placeholder. Long: 7.8k to 29k characters. */
  prompt: z.string().nullable(),
  /** Hero motion for motion-site templates. */
  motion: SizedMediaSchema.nullable(),
  /** Local source folder when the template's code exists on disk (motionsites-templates). */
  sourceFolder: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// The union
// ---------------------------------------------------------------------------

const item = <K extends ItemKind, P extends z.ZodTypeAny>(kind: K, payload: P) =>
  z.object({ ...envelope, kind: z.literal(kind), payload });

export const ImageItemSchema = item("image", ImagePayloadSchema);
export const VideoItemSchema = item("video", VideoPayloadSchema);
export const GifItemSchema = item("gif", GifPayloadSchema);
export const LinkItemSchema = item("link", LinkPayloadSchema);
export const FontFamilyItemSchema = item("font-family", FontFamilyPayloadSchema);
export const DesignKitItemSchema = item("design-kit", DesignKitPayloadSchema);
export const MotionItemSchema = item("motion", MotionPayloadSchema);
export const RecipeItemSchema = item("recipe", RecipePayloadSchema);
export const EditingTacticItemSchema = item("editing-tactic", EditingTacticPayloadSchema);
export const PromptItemSchema = item("prompt", PromptPayloadSchema);
export const PaletteItemSchema = item("palette", PalettePayloadSchema);
export const BrandGuidelineItemSchema = item("brand-guideline", BrandGuidelinePayloadSchema);
export const SiteTemplateItemSchema = item("site-template", SiteTemplatePayloadSchema);

export const StashItemSchema = z.discriminatedUnion("kind", [
  ImageItemSchema,
  VideoItemSchema,
  GifItemSchema,
  LinkItemSchema,
  FontFamilyItemSchema,
  DesignKitItemSchema,
  MotionItemSchema,
  RecipeItemSchema,
  EditingTacticItemSchema,
  PromptItemSchema,
  PaletteItemSchema,
  BrandGuidelineItemSchema,
  SiteTemplateItemSchema,
]);
export type StashItem = z.infer<typeof StashItemSchema>;
export type ItemOfKind<K extends ItemKind> = Extract<StashItem, { kind: K }>;
export type PayloadOf<K extends ItemKind> = ItemOfKind<K>["payload"];

export type ImageItem = ItemOfKind<"image">;
export type VideoItem = ItemOfKind<"video">;
export type GifItem = ItemOfKind<"gif">;
export type LinkItem = ItemOfKind<"link">;
export type FontFamilyItem = ItemOfKind<"font-family">;
export type DesignKitItem = ItemOfKind<"design-kit">;
export type MotionItem = ItemOfKind<"motion">;
export type RecipeItem = ItemOfKind<"recipe">;
export type EditingTacticItem = ItemOfKind<"editing-tactic">;
export type PromptItem = ItemOfKind<"prompt">;
export type PaletteItem = ItemOfKind<"palette">;
export type BrandGuidelineItem = ItemOfKind<"brand-guideline">;
export type SiteTemplateItem = ItemOfKind<"site-template">;

// ---------------------------------------------------------------------------
// Summary: the cheap grid row (built from library.json alone, no packet read)
// ---------------------------------------------------------------------------

export const ItemSummarySchema = z.object({
  id: z.string().min(1),
  kind: ItemKindSchema,
  title: z.string(),
  summary: z.string().nullable(),
  tags: z.array(z.string()),
  referenceType: ReferenceTypeSchema.optional(),
  colors: z.array(HexSchema),
  boards: z.array(z.string()),
  /** Grid tile media: an image or poster, never a video file. */
  cover: SizedMediaSchema.nullable(),
  /** The playable file for video/motion/gif tiles (autoplay on grid), else null. */
  playable: MediaRefSchema.nullable(),
  source: z.string(),
  sourceUrl: z.string().nullable(),
  packetType: z.enum(PACKET_TYPES).nullable(),
  assetCount: z.number().int().nonnegative(),
  typefaces: z.array(z.string()),
  hasPrompt: z.boolean(),
  commercialUse: z.boolean(),
  origin: z.enum(["library", "user", "derived"]),
});
export type ItemSummary = z.infer<typeof ItemSummarySchema>;
