import { z } from "zod";
import { HexSchema, ItemRefSchema } from "./primitives";
import { ReferenceTypeSchema, StashItemSchema } from "./kinds";

/**
 * User-made items: the input shapes of POST /api/items, PATCH /api/items/:id and POST /api/uploads.
 * Inputs are strict: server-owned fields (id, provenance, rights, canvas, timestamps, boards, cover)
 * are rejected, and so are kinds a user cannot make (font-family, design-kit, motion, ...).
 */

/** Kinds a user can create in Stash House. */
export const CREATABLE_KINDS = ["link", "prompt", "recipe", "editing-tactic", "palette", "image", "video", "site-template"] as const;
export type CreatableKind = (typeof CREATABLE_KINDS)[number];
export const CreatableKindSchema = z.enum(CREATABLE_KINDS);

/** Uploads land under `<store media>/uploads/` with a server-made name. */
export const UPLOAD_IMAGE_EXTS = ["jpg", "jpeg", "png", "webp", "gif", "avif"] as const;
export const UPLOAD_VIDEO_EXTS = ["mp4", "webm", "mov"] as const;
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
export const UPLOAD_PATH_PATTERN = /^uploads\/u_[0-9a-f]{32}\.(jpg|jpeg|png|webp|gif|avif|mp4|webm|mov)$/;

/** http(s) only: `z.string().url()` also accepts `javascript:`. */
export const HttpUrlSchema = z.url({ protocol: /^https?$/ }).max(2048);

/** Media a user item may point at: one of their uploads, or a remote http(s) file. Never a library path. */
export const InputMediaRefSchema = z.discriminatedUnion("root", [
  z.strictObject({ root: z.literal("store"), path: z.string().regex(UPLOAD_PATH_PATTERN, "expected an uploads/ path from POST /api/uploads") }),
  z.strictObject({ root: z.literal("remote"), url: HttpUrlSchema }),
]);
export type InputMediaRef = z.infer<typeof InputMediaRefSchema>;

const dim = z.number().positive().max(100_000).nullable().optional();
export const InputSizedMediaSchema = z.strictObject({ media: InputMediaRefSchema, width: dim, height: dim });
export type InputSizedMedia = z.infer<typeof InputSizedMediaSchema>;

const short = z.string().trim().min(1).max(200);
const opt = (max: number) => z.string().trim().max(max).nullable().optional();
const seconds = z.number().nonnegative().max(86_400);

// ---------------------------------------------------------------------------
// Payload inputs, one per creatable kind (server fills derived fields)
// ---------------------------------------------------------------------------

export const LinkInputSchema = z.strictObject({
  url: HttpUrlSchema,
  description: opt(2000),
});

export const PromptInputSchema = z.strictObject({
  text: z.string().trim().min(1).max(60_000),
  targetModel: opt(100),
  variables: z
    .array(z.strictObject({ name: short, description: opt(500), default: opt(500) }))
    .max(50)
    .optional(),
});

export const PaletteInputSchema = z.strictObject({
  swatches: z
    .array(z.strictObject({ name: z.string().trim().max(100).optional(), hex: HexSchema, role: opt(100), usage: opt(300) }))
    .min(1)
    .max(64),
});

export const StepInputSchema = z.strictObject({
  title: short,
  body: z.string().max(20_000).optional(),
  tool: opt(100),
  params: z
    .record(z.string().max(100), z.union([z.string().max(500), z.number(), z.boolean(), z.null()]))
    .refine((p) => Object.keys(p).length <= 50, "at most 50 params per step")
    .optional(),
  refs: z.array(ItemRefSchema).max(20).optional(),
  media: InputSizedMediaSchema.nullable().optional(),
  atS: seconds.nullable().optional(),
});

const namedKind = z.strictObject({ name: short, kind: z.string().trim().min(1).max(60) });

export const RecipeInputSchema = z.strictObject({
  domain: z.string().trim().min(1).max(60),
  goal: z.string().trim().min(1).max(500),
  steps: z.array(StepInputSchema).min(1).max(100),
  inputs: z.array(namedKind).max(30).optional(),
  outputs: z.array(namedKind).max(30).optional(),
  tools: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  ingredients: z.array(z.strictObject({ name: short, amount: opt(100), ref: ItemRefSchema.nullable().optional() })).max(50).optional(),
  difficulty: z.enum(["easy", "medium", "hard"]).nullable().optional(),
  durationMin: z.number().positive().max(100_000).nullable().optional(),
  result: InputSizedMediaSchema.nullable().optional(),
});

export const EditingTacticInputSchema = z.strictObject({
  domain: z.string().trim().min(1).max(60),
  when: z.string().trim().min(1).max(1000),
  how: z.array(z.string().trim().min(1).max(2000)).min(1).max(50),
  params: z
    .array(
      z.strictObject({
        name: short,
        default: z.union([z.number(), z.string().max(200), z.boolean()]).nullable().optional(),
        min: z.number().nullable().optional(),
        max: z.number().nullable().optional(),
      }),
    )
    .max(30)
    .optional(),
  pitfalls: z.array(z.string().trim().min(1).max(1000)).max(30).optional(),
  before: InputSizedMediaSchema.nullable().optional(),
  after: InputSizedMediaSchema.nullable().optional(),
  examples: z.array(z.strictObject({ media: InputSizedMediaSchema, note: opt(500) })).max(20).optional(),
  related: z.array(ItemRefSchema).max(30).optional(),
  timestamps: z.array(z.strictObject({ atS: seconds, label: short })).max(50).optional(),
});

export const ImageInputSchema = z.strictObject({
  media: InputMediaRefSchema,
  width: dim,
  height: dim,
});

export const VideoInputSchema = z.strictObject({
  media: InputMediaRefSchema,
  poster: InputMediaRefSchema.nullable().optional(),
  width: dim,
  height: dim,
  durationS: seconds.nullable().optional(),
});

/** A website kept as a reference: its address, one or more page screenshots, and what it is built with. */
export const SiteTemplateInputSchema = z.strictObject({
  demoUrl: HttpUrlSchema,
  pages: z
    .array(z.strictObject({ name: short, url: HttpUrlSchema.nullable().optional(), media: InputSizedMediaSchema }))
    .min(1)
    .max(20),
  tech: z.array(z.string().trim().min(1).max(60)).max(40).optional(),
  palette: z.array(z.strictObject({ name: z.string().trim().max(100).optional(), hex: HexSchema })).max(32).optional(),
});

export const CREATE_PAYLOAD_SCHEMAS = {
  link: LinkInputSchema,
  prompt: PromptInputSchema,
  recipe: RecipeInputSchema,
  "editing-tactic": EditingTacticInputSchema,
  palette: PaletteInputSchema,
  image: ImageInputSchema,
  video: VideoInputSchema,
  "site-template": SiteTemplateInputSchema,
} as const satisfies Record<CreatableKind, z.ZodTypeAny>;
export type CreatePayloadInput<K extends CreatableKind> = z.infer<(typeof CREATE_PAYLOAD_SCHEMAS)[K]>;

// ---------------------------------------------------------------------------
// POST /api/items, PATCH /api/items/:id
// ---------------------------------------------------------------------------

const envelopeInput = {
  title: short,
  summary: opt(2000),
  tags: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
  referenceType: ReferenceTypeSchema.optional(),
  colors: z.array(HexSchema).max(16).optional(),
  /** true = the user made it (rights `use: "owned"`); otherwise rights are "unreviewed". */
  owned: z.boolean().optional(),
};

const createOf = <K extends CreatableKind>(kind: K) =>
  z.strictObject({
    kind: z.literal(kind),
    ...envelopeInput,
    /** Optional user board to save the new item to, in the same request. */
    boardId: z.string().min(1).nullable().optional(),
    payload: CREATE_PAYLOAD_SCHEMAS[kind],
  });

/** POST /api/items body. */
export const CreateItemInputSchema = z.discriminatedUnion("kind", [
  createOf("link"),
  createOf("prompt"),
  createOf("recipe"),
  createOf("editing-tactic"),
  createOf("palette"),
  /** An image may carry the web address the person gave for it (Spec 3E); it becomes `provenance.sourceUrl`. */
  createOf("image").extend({ sourceUrl: HttpUrlSchema.optional() }),
  createOf("video"),
  createOf("site-template"),
]);
export type CreateItemInput = z.infer<typeof CreateItemInputSchema>;

/**
 * PATCH /api/items/:id body. Every field optional; `kind` cannot change. `payload`, when sent, is the whole
 * create-payload of the item's kind (validated against CREATE_PAYLOAD_SCHEMAS[kind] by the server).
 */
export const UpdateItemInputSchema = z
  .strictObject({
    title: short.optional(),
    summary: opt(2000),
    tags: envelopeInput.tags,
    referenceType: ReferenceTypeSchema.nullable().optional(),
    colors: envelopeInput.colors,
    owned: z.boolean().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "empty patch");
export type UpdateItemInput = z.infer<typeof UpdateItemInputSchema>;

/** POST /api/items -> 201 { item, saves }; PATCH -> 200 { item }. */
export const ItemMutationResponseSchema = z.object({
  item: StashItemSchema,
  saves: z.array(z.object({ id: z.string(), boardId: z.string() })).optional(),
});

/** DELETE /api/items/:id -> { deleted, removedSaves } */
export const DeleteItemResponseSchema = z.object({ deleted: z.string(), removedSaves: z.number().int().nonnegative() });

/** POST /api/uploads (multipart field `file`) -> 201 */
export const UploadResponseSchema = z.object({
  media: z.object({ root: z.literal("store"), path: z.string().regex(UPLOAD_PATH_PATTERN) }),
  kind: z.enum(["image", "video"]),
  bytes: z.number().int().nonnegative(),
  mime: z.string(),
});
export type UploadResponse = z.infer<typeof UploadResponseSchema>;

