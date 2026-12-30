import { z } from "zod";
import { PACKET_TYPES, RightsSchema, type Rights } from "@stash/schema";

const RawBoardSchema = z.object({ id: z.string().min(1), title: z.string(), description: z.string().nullable().optional(), cover: z.string().nullable().optional() });

const DEFAULT_RIGHTS = (): Rights => ({
  use: "educational", educationalUse: false, commercialUse: false, redistribution: false,
  attribution: "Credit the original maker named at the source.",
  note: "No rights recorded in the library manifest. Treat as reference only.", basis: "unreviewed", setAt: "",
});

const RawLibraryItemSchema = z.looseObject({
  id: z.string().min(1), source: z.string(), boards: z.array(z.string()), title: z.string(), tags: z.array(z.string()),
  kind: z.enum(["image", "video", "gif"]), file: z.string().nullable(), remote: z.string().nullable(), poster: z.string().nullable(),
  width: z.number(), height: z.number(), sourceUrl: z.string(), rights: RightsSchema.default(DEFAULT_RIGHTS),
  note: z.string().optional(), colors: z.array(z.string()).optional(), commercial: z.boolean().optional(),
  packet: z.string().optional(), packetType: z.enum(PACKET_TYPES).optional(), assetCount: z.number().optional(),
  typefaces: z.array(z.string()).optional(), hasPrompt: z.boolean().optional(), run: z.string().optional(),
  year: z.union([z.number(), z.string()]).nullable().optional(),
  font: z.unknown().optional(),
});
export type RawLibraryItem = z.infer<typeof RawLibraryItemSchema>;

export const RawLibrarySchema = z.object({ version: z.literal(1), generated: z.string(), boards: z.array(RawBoardSchema), items: z.array(RawLibraryItemSchema) });
export type RawLibrary = z.infer<typeof RawLibrarySchema>;

const RawPacketAssetSchema = z.looseObject({
  file: z.string(), kind: z.string(), role: z.string().optional(), label: z.string().optional(),
  width: z.number().optional(), height: z.number().optional(), duration: z.number().optional(),
  poster: z.string().optional(), sourceUrl: z.string().optional(), chapterStart: z.number().optional(), tags: z.array(z.string()).optional(),
  weight: z.union([z.number(), z.string()]).nullable().optional(), style: z.string().nullable().optional(), variable: z.boolean().optional(),
});

export const RawPacketSchema = z.looseObject({
  id: z.string(), packetType: z.enum(PACKET_TYPES), title: z.string(), source: z.string(), sourceUrl: z.string(),
  board: z.string(), tags: z.array(z.string()), cover: z.string(), summary: z.string(), assets: z.array(RawPacketAssetSchema),
  palette: z.array(z.looseObject({ name: z.string().optional(), hex: z.string().optional(), role: z.string().optional() })).optional(),
  typefaces: z.array(z.looseObject({ name: z.string() })).optional(),
  links: z.array(z.looseObject({ label: z.string(), url: z.string() })).optional(),
  meta: z.record(z.string(), z.unknown()).optional(), prompt: z.string().nullable().optional(), rights: RightsSchema,
});
export type RawPacket = z.infer<typeof RawPacketSchema>;
