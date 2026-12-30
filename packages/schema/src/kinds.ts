import { z } from "zod";
import { GenerationProvenanceSchema } from "./generation";
import { MadeFromSchema } from "./maker/picks";
import { AssetSchema, ChapterSchema, HexSchema, ItemRefSchema, LinkSchema, MediaRefSchema, RightsSchema, SizedMediaSchema, SwatchSchema, TypefaceSchema } from "./primitives";
import { PACKET_TYPES } from "./mapping";
import { FontPickSchema } from "./fonts";

export const ITEM_KINDS = [
  "image", "video", "gif", "link", "font-family", "design-kit", "motion",
  "recipe", "editing-tactic", "prompt", "palette", "brand-guideline", "site-template",
] as const;
export const ItemKindSchema = z.enum(ITEM_KINDS);
export type ItemKind = z.infer<typeof ItemKindSchema>;

export const REFERENCE_TYPES = ["logo", "typography", "ui", "web", "motion", "illustration", "photo", "icon", "palette", "3d", "packaging", "print"] as const;
export const ReferenceTypeSchema = z.enum(REFERENCE_TYPES);
export type ReferenceType = z.infer<typeof ReferenceTypeSchema>;

const str = z.string();
const strNull = str.nullable();
const posNull = z.number().positive().nullable();
const nnNull = z.number().nonnegative().nullable();

export const ProvenanceSchema = z.object({
  origin: z.enum(["library", "user", "derived"]), source: str, sourceUrl: strNull,
  packetPath: strNull, packetType: z.enum(PACKET_TYPES).nullable(), run: strNull,
  derivedFrom: ItemRefSchema.nullable(), generation: GenerationProvenanceSchema.nullable().optional(),
  madeFrom: z.array(MadeFromSchema).max(200).nullable().optional(),
  componentArtifactId: z.string().min(1).max(120).nullable().optional(),
  sourceMeta: z.record(str, z.unknown()),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

export const CanvasDisplaySchema = z.enum(["card", "sheet"]);
const CanvasRepresentationSchema = z.object({
  defaultDisplay: CanvasDisplaySchema, cardWidth: z.number().positive(), cardHeight: z.number().positive(),
  explodable: z.boolean(), parts: z.array(str),
});
export type CanvasRepresentation = z.infer<typeof CanvasRepresentationSchema>;

const envelope = {
  id: str.min(1), title: str, summary: strNull, tags: z.array(str), referenceType: ReferenceTypeSchema.optional(),
  colors: z.array(HexSchema), boards: z.array(str), cover: SizedMediaSchema.nullable(), assets: z.array(AssetSchema),
  links: z.array(LinkSchema), provenance: ProvenanceSchema, rights: RightsSchema, commercialReference: z.boolean().nullable(),
  docPath: strNull, canvas: CanvasRepresentationSchema, createdAt: strNull, updatedAt: strNull,
};

export const FontFamilyPayloadSchema = z.object({
  family: str, classification: strNull, designer: strNull, licence: strNull, variable: z.boolean(),
  weights: z.array(z.number()), styles: z.array(str),
  axes: z.array(z.object({ tag: str, min: z.number(), max: z.number(), default: z.number() })),
  files: z.array(z.object({ label: str, media: MediaRefSchema, style: z.enum(["normal", "italic"]), format: z.enum(["ttf", "otf", "woff", "woff2"]), variable: z.boolean(), /** CSS font-weight, when known: "700", or "300 800" for a variable file. */ weight: str.optional() })),
  specimens: z.array(SizedMediaSchema), pairsWith: z.array(z.object({ family: str, role: strNull })),
  cssFamily: strNull, sampleText: strNull, pick: FontPickSchema.optional(),
});

export const DesignKitPayloadSchema = z.object({
  variant: z.enum(["style-system", "identity", "bento", "collection"]),
  palette: z.array(SwatchSchema), typefaces: z.array(TypefaceSchema),
  tokens: z.array(z.object({ token: str, value: str })),
  members: z.array(z.object({ role: str, ref: ItemRefSchema, note: strNull })),
  spec: z.record(str, z.unknown()).nullable(), film: SizedMediaSchema.nullable(), chapters: z.array(ChapterSchema),
});

const StepSchema = z.object({
  n: z.number().int().positive(), title: str, body: str, tool: strNull, params: z.record(str, z.unknown()),
  refs: z.array(ItemRefSchema), media: SizedMediaSchema.nullable(), atS: nnNull.optional(),
});
export type Step = z.infer<typeof StepSchema>;

const IngredientSchema = z.object({ name: str, amount: strNull, ref: ItemRefSchema.nullable() });
export type Ingredient = z.infer<typeof IngredientSchema>;

const TimestampSchema = z.object({ atS: z.number().nonnegative(), label: str });
export type Timestamp = z.infer<typeof TimestampSchema>;

const item = <K extends ItemKind, P extends z.ZodTypeAny>(kind: K, payload: P) =>
  z.object({ ...envelope, kind: z.literal(kind), payload });

export const StashItemSchema = z.discriminatedUnion("kind", [
  item("image", z.object({ media: MediaRefSchema, width: posNull, height: posNull })),
  item("video", z.object({ media: MediaRefSchema, poster: MediaRefSchema.nullable(), width: posNull, height: posNull, durationS: nnNull, chapters: z.array(ChapterSchema) })),
  item("gif", z.object({ media: MediaRefSchema, poster: MediaRefSchema.nullable(), width: posNull, height: posNull })),
  item("link", z.object({ url: str.url(), domain: str, description: strNull, ogImage: SizedMediaSchema.nullable(), screenshot: SizedMediaSchema.nullable() })),
  item("font-family", FontFamilyPayloadSchema),
  item("design-kit", DesignKitPayloadSchema),
  item("motion", z.object({
    variant: z.enum(["intro-film", "background-loop", "logo-animation", "motion-graphic"]),
    media: MediaRefSchema.nullable(), poster: MediaRefSchema.nullable(), width: posNull, height: posNull,
    durationS: nnNull, loop: z.boolean(), chapters: z.array(ChapterSchema),
    spec: z.object({
      kind: str, lengthS: z.number().positive(), fps: z.number().positive(),
      frame: z.object({ w: z.number().positive(), h: z.number().positive() }),
      timeline: z.array(z.object({ t: z.number(), target: str, prop: str, from: z.unknown(), to: z.unknown(), dur: z.number(), ease: str })),
      params: z.array(z.object({ name: str, type: str, default: z.unknown().optional() })),
      composition: z.object({ engine: z.enum(["hyperframes", "lottie", "css", "takes-effect"]), entry: str }),
    }).nullable(),
  })),
  item("recipe", z.object({
    domain: str, goal: str, inputs: z.array(z.object({ name: str, kind: str })), steps: z.array(StepSchema),
    outputs: z.array(z.object({ name: str, kind: str })), tools: z.array(str),
    ingredients: z.array(IngredientSchema).optional(), difficulty: z.enum(["easy", "medium", "hard"]).nullable(),
    durationMin: posNull, result: SizedMediaSchema.nullable(), takesRecipe: z.record(str, z.unknown()).nullable(),
  })),
  item("editing-tactic", z.object({
    domain: str, when: str, how: z.array(str),
    params: z.array(z.object({ name: str, default: z.union([z.number(), str, z.boolean()]).nullable(), min: z.number().nullable(), max: z.number().nullable() })),
    pitfalls: z.array(str), before: SizedMediaSchema.nullable(), after: SizedMediaSchema.nullable(),
    examples: z.array(z.object({ media: SizedMediaSchema, note: strNull })),
    related: z.array(ItemRefSchema), timestamps: z.array(TimestampSchema).optional(),
  })),
  item("prompt", z.object({
    text: str, placeholder: z.boolean(), targetModel: strNull,
    variables: z.array(z.object({ name: str, description: strNull, default: strNull })),
    result: SizedMediaSchema.nullable(), catalogRef: strNull,
  })),
  item("palette", z.object({ swatches: z.array(SwatchSchema).min(1) })),
  item("brand-guideline", z.object({
    palette: z.array(SwatchSchema), typefaces: z.array(TypefaceSchema),
    pages: z.array(z.object({ label: str, media: SizedMediaSchema, page: z.number().int().nullable() })),
    chapters: z.array(ChapterSchema), pdf: MediaRefSchema.nullable(), format: strNull,
  })),
  item("site-template", z.object({
    variant: z.enum(["motion-site", "section", "page-template", "site-maker", "user"]),
    scope: z.enum(["section", "page", "site"]),
    pages: z.array(z.object({ name: str, url: strNull, media: SizedMediaSchema, fullHeight: z.number().nullable() })),
    demoUrl: strNull, tech: z.array(str), palette: z.array(SwatchSchema), typefaces: z.array(TypefaceSchema),
    prompt: strNull, motion: SizedMediaSchema.nullable(), sourceFolder: strNull,
  })),
]);
export type StashItem = z.infer<typeof StashItemSchema>;
export type ItemOfKind<K extends ItemKind> = Extract<StashItem, { kind: K }>;
export type ImageItem = ItemOfKind<"image">;
export type FontFamilyItem = ItemOfKind<"font-family">;
export type MotionItem = ItemOfKind<"motion">;
export type RecipeItem = ItemOfKind<"recipe">;
export type EditingTacticItem = ItemOfKind<"editing-tactic">;
export type BrandGuidelineItem = ItemOfKind<"brand-guideline">;

/** How far automatic understanding of an item has got (insights, derived on read; never stored in the item). */
export const INSIGHT_STATUSES = ["pending", "ready", "partial", "failed", "unsupported"] as const;
export const InsightStatusSchema = z.enum(INSIGHT_STATUSES);
export type InsightStatus = z.infer<typeof InsightStatusSchema>;
/** Fields a read filled or replaced from insights: the stored item has them blank (or a machine-made title). */
export const AUTOMATIC_FIELDS = ["title", "tags", "colors", "summary", "dimensions"] as const;
export const AutomaticFieldSchema = z.enum(AUTOMATIC_FIELDS);
export type AutomaticField = z.infer<typeof AutomaticFieldSchema>;
export const InsightMarkSchema = z.object({
  status: InsightStatusSchema,
  automatic: z.array(AutomaticFieldSchema),
  /** The generated title, offered even where the stored title is kept. */
  suggestedTitle: strNull,
});
export type InsightMark = z.infer<typeof InsightMarkSchema>;

export const ItemSummarySchema = z.object({
  id: str.min(1), kind: ItemKindSchema, title: str, summary: strNull, tags: z.array(str),
  referenceType: ReferenceTypeSchema.optional(), colors: z.array(HexSchema), boards: z.array(str),
  cover: SizedMediaSchema.nullable(), playable: MediaRefSchema.nullable(), source: str, sourceUrl: strNull,
  packetType: z.enum(PACKET_TYPES).nullable(), assetCount: z.number().int().nonnegative(),
  typefaces: z.array(str), hasPrompt: z.boolean(), commercialUse: z.boolean(), origin: z.enum(["library", "user", "derived"]),
  /** Library fonts only: what the font is for and how good it is. */
  font: FontPickSchema.optional(),
  /** Present only on enriched read projections (listings, search, similar). Absent: no insight is known. */
  insight: InsightMarkSchema.optional(),
});
export type ItemSummary = z.infer<typeof ItemSummarySchema>;
