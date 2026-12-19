import { z } from "zod";

/** "#RRGGBB" or "#RRGGBBAA" (5 palette entries in the data home carry alpha). */
export const HexSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/, "expected #RRGGBB or #RRGGBBAA");
export type Hex = z.infer<typeof HexSchema>;
/** "#RRGGBB" only: inputs that compare or send a colour (web-reference filters) take no alpha (review 1z W16). */
export const Hex6Schema = z.string().regex(/^#[0-9a-fA-F]{6}$/, "expected #RRGGBB");

/**
 * Where a file lives. Bytes are never embedded in items or canvas docs.
 * - library: path relative to STASH_DATA_HOME (read-only data home)
 * - store:   path relative to the Stash House store folder (data/store/, gitignored)
 * - remote:  absolute https URL (92 Rebrand picks have no local file)
 */
/**
 * A media path that stays inside its root: no leading slash, no backslash, no control character, no `.`, `..` or empty
 * segment. The browser turns it into /media/<root>/<path>, and it would normalise dot segments away (audit 2026-12-09 #20, #77).
 */
export function isSafeMediaPath(path: string): boolean {
  if (path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}
const safePath = z.string().min(1).refine(isSafeMediaPath, "media path must stay inside its root");

export const MediaRefSchema = z.discriminatedUnion("root", [
  z.object({ root: z.literal("library"), path: safePath }),
  z.object({ root: z.literal("store"), path: safePath }),
  z.object({ root: z.literal("remote"), url: z.string().url() }),
]);
export type MediaRef = z.infer<typeof MediaRefSchema>;

/** A media ref with its pixel size, when known. Used for covers and grid tiles. */
export const SizedMediaSchema = z.object({
  media: MediaRefSchema,
  width: z.number().positive().nullable(),
  height: z.number().positive().nullable(),
});
export type SizedMedia = z.infer<typeof SizedMediaSchema>;

export const ASSET_KINDS = ["image", "video", "gif", "svg", "pdf", "font", "file"] as const;
export const AssetKindSchema = z.enum(ASSET_KINDS);
export type AssetKind = z.infer<typeof AssetKindSchema>;

/** One file belonging to an item (packet `assets[]`, normalised). */
export const AssetSchema = z.object({
  label: z.string(),
  role: z.string(), // cover, preview, shot, tile, page, logo, specimen, font, background, entry, guideline-pdf, cover-frame, ...
  kind: AssetKindSchema,
  media: MediaRefSchema,
  /** Video poster, or the `.svg.png` render of an svg. SVG is never served raw. */
  poster: MediaRefSchema.nullable(),
  width: z.number().positive().nullable(),
  height: z.number().positive().nullable(),
  durationS: z.number().nonnegative().nullable(),
  sourceUrl: z.string().nullable(),
  chapterStart: z.number().nullable(),
  tags: z.array(z.string()),
});
export type Asset = z.infer<typeof AssetSchema>;

/**
 * Rights block. Same keys as stash-library-data (tools/stamp_rights.py, 2026-12-01).
 * An owner stamp, not legal clearance. Read `commercialUse`; never guess.
 * `owned` is a Stash House addition for the user's own items (recipes, tactics, prompts he wrote).
 */
export const RightsSchema = z.object({
  use: z.enum(["educational", "open-licence", "owned"]),
  educationalUse: z.boolean(),
  commercialUse: z.boolean(),
  redistribution: z.boolean(),
  licence: z.string().optional(),
  attribution: z.string(),
  note: z.string(),
  basis: z.string(),
  setAt: z.string(),
});
export type Rights = z.infer<typeof RightsSchema>;

/** Default rights for a new user item whose rights nobody has reviewed. */
export function unreviewedRights(setAt: string): Rights {
  return {
    use: "educational",
    educationalUse: true,
    commercialUse: false,
    redistribution: false,
    attribution: "Credit the maker named in the source.",
    note: "Added in Stash House; rights not reviewed. Treat as reference only.",
    basis: "unreviewed",
    setAt,
  };
}

export const SwatchSchema = z.object({
  name: z.string(),
  hex: HexSchema,
  role: z.string().nullable(),
  usage: z.string().nullable(),
});
export type Swatch = z.infer<typeof SwatchSchema>;

export const TypefaceSchema = z.object({
  name: z.string(),
  role: z.string().nullable(),
  foundry: z.string().nullable(),
  /** Free text in the data home ("ofl", "OFL 1.1", ...). Not normalised. */
  licence: z.string().nullable(),
  url: z.string().nullable(),
  classification: z.string().nullable(),
  substitute: z.string().nullable(),
});
export type Typeface = z.infer<typeof TypefaceSchema>;

/**
 * One chapter. The data home has three shapes (intro `meta.chapters`, brand-guidelines
 * `meta.chapters {name,pdfPage}`, brand `meta.film.chapters`); the adapter folds them into this.
 */
export const ChapterSchema = z.object({
  title: z.string(),
  label: z.string().nullable(),
  startS: z.number().nonnegative().nullable(),
  page: z.number().int().nonnegative().nullable(),
});
export type Chapter = z.infer<typeof ChapterSchema>;

export const LinkSchema = z.object({ label: z.string(), url: z.string() });
export type Link = z.infer<typeof LinkSchema>;

/** Pointer to an item, or to one part of a composite item ("palette", "prompt", "typefaces[0]", "assets[3]"). */
export const ItemRefSchema = z.object({
  itemId: z.string().min(1),
  part: z.string().nullable(),
});
export type ItemRef = z.infer<typeof ItemRefSchema>;
