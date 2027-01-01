import { z } from "zod";
import { HexSchema, ItemRefSchema } from "./primitives";
import { ReferenceTypeSchema, StashItemSchema } from "./kinds";
import { nnInt, str, trimStr } from "./maker/shared";

export const CREATABLE_KINDS = ["link", "prompt", "recipe", "editing-tactic", "palette", "image", "video", "site-template"] as const;
export type CreatableKind = (typeof CREATABLE_KINDS)[number];
export const CreatableKindSchema = z.enum(CREATABLE_KINDS);

export const UPLOAD_IMAGE_EXTS = ["jpg", "jpeg", "png", "webp", "gif", "avif"] as const;
export const UPLOAD_VIDEO_EXTS = ["mp4", "webm", "mov"] as const;
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
export const UPLOAD_PATH_PATTERN = /^uploads\/u_[0-9a-f]{32}\.(jpg|jpeg|png|webp|gif|avif|mp4|webm|mov)$/;
/** A link to a file on somebody's own computer is told apart from a mistyped one: nothing here can open it, but the file itself can be added. */
const LOCAL_FILE_LINK = "this link points to a file on the person's own computer, which cannot be opened from here. Ask them to drop its pictures or videos, or a screenshot of it, onto the canvas";
export const HttpUrlSchema = z.url({ protocol: /^https?$/, error: (issue) => (typeof issue.input === "string" && /^\s*file:/i.test(issue.input) ? LOCAL_FILE_LINK : undefined) }).max(2048);

const InputMediaRefSchema = z.discriminatedUnion("root", [
  z.strictObject({ root: z.literal("store"), path: z.string().regex(UPLOAD_PATH_PATTERN, "expected an uploads/ path from POST /api/uploads") }),
  z.strictObject({ root: z.literal("remote"), url: HttpUrlSchema }),
]);
const dim = z.number().positive().max(100_000).nullable().optional();
const InputSizedMediaSchema = z.strictObject({ media: InputMediaRefSchema, width: dim, height: dim });
export type InputSizedMedia = z.infer<typeof InputSizedMediaSchema>;

const short = trimStr(200);
const tag60 = trimStr(60);
const opt = (max: number) => z.string().trim().max(max).nullable().optional();
const seconds = z.number().nonnegative().max(86_400);
const namedKind = z.strictObject({ name: short, kind: tag60 });

export const StepInputSchema = z.strictObject({
  title: short, body: str(20_000).optional(), tool: opt(100),
  params: z.record(str(100), z.union([str(500), z.number(), z.boolean(), z.null()])).refine((p) => Object.keys(p).length <= 50, "at most 50 params per step").optional(),
  refs: z.array(ItemRefSchema).max(20).optional(), media: InputSizedMediaSchema.nullable().optional(), atS: seconds.nullable().optional(),
});

export const CREATE_PAYLOAD_SCHEMAS = {
  link: z.strictObject({ url: HttpUrlSchema, description: opt(2000) }),
  prompt: z.strictObject({
    text: trimStr(60_000), targetModel: opt(100),
    variables: z.array(z.strictObject({ name: short, description: opt(500), default: opt(500) })).max(50).optional(),
  }),
  recipe: z.strictObject({
    domain: tag60, goal: trimStr(500), steps: z.array(StepInputSchema).min(1).max(100),
    inputs: z.array(namedKind).max(30).optional(), outputs: z.array(namedKind).max(30).optional(),
    tools: z.array(tag60).max(30).optional(),
    ingredients: z.array(z.strictObject({ name: short, amount: opt(100), ref: ItemRefSchema.nullable().optional() })).max(50).optional(),
    difficulty: z.enum(["easy", "medium", "hard"]).nullable().optional(), durationMin: dim, result: InputSizedMediaSchema.nullable().optional(),
  }),
  "editing-tactic": z.strictObject({
    domain: tag60, when: trimStr(1000), how: z.array(trimStr(2000)).min(1).max(50),
    params: z.array(z.strictObject({ name: short, default: z.union([z.number(), str(200), z.boolean()]).nullable().optional(), min: z.number().nullable().optional(), max: z.number().nullable().optional() })).max(30).optional(),
    pitfalls: z.array(trimStr(1000)).max(30).optional(),
    before: InputSizedMediaSchema.nullable().optional(), after: InputSizedMediaSchema.nullable().optional(),
    examples: z.array(z.strictObject({ media: InputSizedMediaSchema, note: opt(500) })).max(20).optional(),
    related: z.array(ItemRefSchema).max(30).optional(), timestamps: z.array(z.strictObject({ atS: seconds, label: short })).max(50).optional(),
  }),
  palette: z.strictObject({
    swatches: z.array(z.strictObject({ name: z.string().trim().max(100).optional(), hex: HexSchema, role: opt(100), usage: opt(300) })).min(1).max(64),
  }),
  image: z.strictObject({ media: InputMediaRefSchema, width: dim, height: dim }),
  video: z.strictObject({ media: InputMediaRefSchema, poster: InputMediaRefSchema.nullable().optional(), width: dim, height: dim, durationS: seconds.nullable().optional() }),
  "site-template": z.strictObject({
    demoUrl: HttpUrlSchema,
    pages: z.array(z.strictObject({ name: short, url: HttpUrlSchema.nullable().optional(), media: InputSizedMediaSchema })).min(1).max(20),
    tech: z.array(tag60).max(40).optional(),
    palette: z.array(z.strictObject({ name: z.string().trim().max(100).optional(), hex: HexSchema })).max(32).optional(),
  }),
} as const satisfies Record<CreatableKind, z.ZodTypeAny>;
export type CreatePayloadInput<K extends CreatableKind> = z.infer<(typeof CREATE_PAYLOAD_SCHEMAS)[K]>;

const envelopeInput = {
  title: short, summary: opt(2000), tags: z.array(tag60).max(30).optional(),
  referenceType: ReferenceTypeSchema.optional(), colors: z.array(HexSchema).max(16).optional(), owned: z.boolean().optional(),
};
const createOf = <K extends CreatableKind>(kind: K) =>
  z.strictObject({ kind: z.literal(kind), ...envelopeInput, boardId: z.string().min(1).nullable().optional(), payload: CREATE_PAYLOAD_SCHEMAS[kind] });

export const CreateItemInputSchema = z.discriminatedUnion("kind", [
  createOf("link"), createOf("prompt"), createOf("recipe"), createOf("editing-tactic"), createOf("palette"),
  createOf("image").extend({ sourceUrl: HttpUrlSchema.optional() }),
  createOf("video"), createOf("site-template"),
]);
export type CreateItemInput = z.infer<typeof CreateItemInputSchema>;

export const UpdateItemInputSchema = z.strictObject({
  title: short.optional(), summary: opt(2000), tags: envelopeInput.tags,
  referenceType: ReferenceTypeSchema.nullable().optional(), colors: envelopeInput.colors,
  owned: z.boolean().optional(), payload: z.record(z.string(), z.unknown()).optional(),
}).refine((v) => Object.keys(v).length > 0, "empty patch");
export type UpdateItemInput = z.infer<typeof UpdateItemInputSchema>;

export const ItemMutationResponseSchema = z.object({
  item: StashItemSchema, saves: z.array(z.object({ id: z.string(), boardId: z.string() })).optional(),
});
export const UploadResponseSchema = z.object({
  media: z.object({ root: z.literal("store"), path: z.string().regex(UPLOAD_PATH_PATTERN) }),
  kind: z.enum(["image", "video"]), bytes: nnInt, mime: z.string(),
});
export type UploadResponse = z.infer<typeof UploadResponseSchema>;
