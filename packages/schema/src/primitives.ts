import { z } from "zod";

export const HexSchema = z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/, "expected #RRGGBB or #RRGGBBAA");
export type Hex = z.infer<typeof HexSchema>;
export const Hex6Schema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB");

export function isSafeMediaPath(path: string): boolean {
  if (path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}
const safePath = z.string().min(1).refine(isSafeMediaPath, "media path must stay inside its root");
const posNull = z.number().positive().nullable();
const strNull = z.string().nullable();

export const MediaRefSchema = z.discriminatedUnion("root", [
  z.object({ root: z.literal("library"), path: safePath }),
  z.object({ root: z.literal("store"), path: safePath }),
  z.object({ root: z.literal("remote"), url: z.string().url() }),
]);
export type MediaRef = z.infer<typeof MediaRefSchema>;

export const SizedMediaSchema = z.object({ media: MediaRefSchema, width: posNull, height: posNull });
export type SizedMedia = z.infer<typeof SizedMediaSchema>;

const AssetKindSchema = z.enum(["image", "video", "gif", "svg", "pdf", "font", "file"]);
export type AssetKind = z.infer<typeof AssetKindSchema>;

export const AssetSchema = z.object({
  label: z.string(), role: z.string(), kind: AssetKindSchema, media: MediaRefSchema,
  poster: MediaRefSchema.nullable(), width: posNull, height: posNull,
  durationS: z.number().nonnegative().nullable(), sourceUrl: strNull,
  chapterStart: z.number().nullable(), tags: z.array(z.string()),
});
export type Asset = z.infer<typeof AssetSchema>;

export const RightsSchema = z.object({
  use: z.enum(["educational", "open-licence", "owned"]), educationalUse: z.boolean(),
  commercialUse: z.boolean(), redistribution: z.boolean(), licence: z.string().optional(),
  attribution: z.string(), note: z.string(), basis: z.string(), setAt: z.string(),
});
export type Rights = z.infer<typeof RightsSchema>;

export const unreviewedRights = (setAt: string): Rights => ({
  use: "educational", educationalUse: true, commercialUse: false, redistribution: false,
  attribution: "Credit the maker named in the source.",
  note: "Added in Stash House; rights not reviewed. Treat as reference only.",
  basis: "unreviewed", setAt,
});

export const SwatchSchema = z.object({ name: z.string(), hex: HexSchema, role: strNull, usage: strNull });
export type Swatch = z.infer<typeof SwatchSchema>;

export const TypefaceSchema = z.object({
  name: z.string(), role: strNull, foundry: strNull, licence: strNull,
  url: strNull, classification: strNull, substitute: strNull,
});
export type Typeface = z.infer<typeof TypefaceSchema>;

export const ChapterSchema = z.object({
  title: z.string(), label: strNull, startS: z.number().nonnegative().nullable(), page: z.number().int().nonnegative().nullable(),
});
export type Chapter = z.infer<typeof ChapterSchema>;

export const LinkSchema = z.object({ label: z.string(), url: z.string() });
export type Link = z.infer<typeof LinkSchema>;
export const ItemRefSchema = z.object({ itemId: z.string().min(1), part: strNull });
