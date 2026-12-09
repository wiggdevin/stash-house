/**
 * Raw shapes of stash-library-data (READ-ONLY). Loose on purpose: unknown keys pass through and are kept in
 * provenance.sourceMeta. Traps are encoded here (docs/research/DATA-INVENTORY.md section 7).
 */
import { z } from "zod";
import { PACKET_TYPES, RightsSchema, type Rights } from "@stash/schema";

export const RawBoardSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  description: z.string().nullable().optional(),
  cover: z.string().nullable().optional(),
});

export const RawLibraryItemSchema = z.looseObject({
  id: z.string().min(1),
  source: z.string(),
  boards: z.array(z.string()),
  title: z.string(),
  tags: z.array(z.string()),
  kind: z.enum(["image", "video", "gif"]),
  /** Null on 92 remote-only Rebrand picks. */
  file: z.string().nullable(),
  remote: z.string().nullable(),
  poster: z.string().nullable(),
  width: z.number(),
  height: z.number(),
  sourceUrl: z.string(),
  // Older library manifests lack this block. Missing metadata is not a licence; only
  // absent rights get a restricted default with all usage flags false (even educational use).
  // Leave setAt empty because no rights review occurred. Null, partial or malformed rights still fail.
  rights: RightsSchema.default((): Rights => ({
    use: "educational",
    educationalUse: false,
    commercialUse: false,
    redistribution: false,
    attribution: "Credit the original maker named at the source.",
    note: "No rights recorded in the library manifest. Treat as reference only.",
    basis: "unreviewed",
    setAt: "",
  })),
  note: z.string().optional(),
  colors: z.array(z.string()).optional(),
  /** Tri-state: absent on 426 items. Means "good commercials reference", not a right. */
  commercial: z.boolean().optional(),
  packet: z.string().optional(),
  packetType: z.enum(PACKET_TYPES).optional(),
  assetCount: z.number().optional(),
  typefaces: z.array(z.string()).optional(),
  /** Over-reports: 130 style prompts are pointers, 2 motion-site prompts are "1". */
  hasPrompt: z.boolean().optional(),
  run: z.string().optional(),
  /** int on 237 items, string on 5. */
  year: z.union([z.number(), z.string()]).nullable().optional(),
});
export type RawLibraryItem = z.infer<typeof RawLibraryItemSchema>;

export const RawLibrarySchema = z.object({
  version: z.literal(1),
  generated: z.string(),
  boards: z.array(RawBoardSchema),
  items: z.array(RawLibraryItemSchema),
});
export type RawLibrary = z.infer<typeof RawLibrarySchema>;

/** packets/index.json. Trap: it says `type` (not packetType) and `assets` is a COUNT. */
export const RawPacketIndexSchema = z.object({
  version: z.number(),
  packets: z.array(
    z.looseObject({
      id: z.string(),
      type: z.enum(PACKET_TYPES),
      path: z.string(),
      title: z.string(),
      board: z.string(),
      source: z.string(),
      assets: z.number(),
      rights: RightsSchema,
    }),
  ),
});
export type RawPacketIndex = z.infer<typeof RawPacketIndexSchema>;

export const RawPacketAssetSchema = z.looseObject({
  file: z.string(),
  kind: z.string(),
  role: z.string().optional(),
  label: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  duration: z.number().optional(),
  poster: z.string().optional(),
  sourceUrl: z.string().optional(),
  chapterStart: z.number().optional(),
  tags: z.array(z.string()).optional(),
});

/** packet.json envelope (validator-required keys plus common optional ones). meta stays unknown. */
export const RawPacketSchema = z.looseObject({
  id: z.string(),
  packetType: z.enum(PACKET_TYPES),
  title: z.string(),
  source: z.string(),
  sourceUrl: z.string(),
  board: z.string(),
  tags: z.array(z.string()),
  cover: z.string(),
  summary: z.string(),
  assets: z.array(RawPacketAssetSchema),
  palette: z.array(z.looseObject({ name: z.string().optional(), hex: z.string().optional(), role: z.string().optional() })).optional(),
  typefaces: z.array(z.looseObject({ name: z.string() })).optional(),
  links: z.array(z.looseObject({ label: z.string(), url: z.string() })).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  prompt: z.string().nullable().optional(),
  rights: RightsSchema,
});
export type RawPacket = z.infer<typeof RawPacketSchema>;
