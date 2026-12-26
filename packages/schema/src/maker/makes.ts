import { z } from "zod";
import type { ItemKind } from "../kinds";
import { MediaRefSchema, type Rights } from "../primitives";
import { MakeTypeSchema, type AppDevice, type MakeType } from "./nodes";
import { MadeFromSchema } from "./picks";
import { itemId, nnInt, nodeId, posInt, trimStr } from "./shared";

export const MAKE_ID_PATTERN = /^m_[0-9a-f]{32}$/;
export const MakeIdSchema = z.string().regex(MAKE_ID_PATTERN);

export interface FramePreset {
  id: string;
  makeType: MakeType;
  label: string;
  width: number;
  height: number;
  device?: AppDevice;
}

export const FRAME_PRESETS = [
  { id: "ad-square", makeType: "ad", label: "Square 1080 × 1080", width: 1080, height: 1080 },
  { id: "ad-portrait", makeType: "ad", label: "Portrait 1080 × 1350", width: 1080, height: 1350 },
  { id: "ad-story", makeType: "ad", label: "Story 1080 × 1920", width: 1080, height: 1920 },
  { id: "ad-link", makeType: "ad", label: "Link 1200 × 628", width: 1200, height: 628 },
  { id: "ad-wide", makeType: "ad", label: "Wide 1920 × 1080", width: 1920, height: 1080 },
  { id: "brand-page", makeType: "brand-kit", label: "Page 1920 × 1080", width: 1920, height: 1080 },
  { id: "site-desktop", makeType: "site", label: "Desktop 1440", width: 1440, height: 900 },
  { id: "site-tablet", makeType: "site", label: "Tablet 820", width: 820, height: 1180 },
  { id: "site-phone", makeType: "site", label: "Phone 390", width: 390, height: 844 },
  { id: "site-iphone", makeType: "site", label: "iPhone app 390", width: 390, height: 844, device: "iphone" },
  { id: "clip-wide", makeType: "clip", label: "Wide 1920 × 1080", width: 1920, height: 1080 },
  { id: "clip-vertical", makeType: "clip", label: "Vertical 1080 × 1920", width: 1080, height: 1920 },
  { id: "clip-square", makeType: "clip", label: "Square 1080 × 1080", width: 1080, height: 1080 },
  { id: "board-free", makeType: "board", label: "Board 2400 × 1600", width: 2400, height: 1600 },
  { id: "sb-wide", makeType: "storyboard", label: "Wide 1920 × 1080", width: 1920, height: 1080 },
  { id: "sb-scope", makeType: "storyboard", label: "Scope 1920 × 804", width: 1920, height: 804 },
  { id: "sb-vertical", makeType: "storyboard", label: "Vertical 1080 × 1920", width: 1080, height: 1920 },
  { id: "sb-square", makeType: "storyboard", label: "Square 1080 × 1080", width: 1080, height: 1080 },
  { id: "app-iphone", makeType: "app-screen", label: "iPhone 393 × 852", width: 393, height: 852, device: "iphone" },
  { id: "app-android", makeType: "app-screen", label: "Android 412 × 915", width: 412, height: 915, device: "android" },
  { id: "app-tablet", makeType: "app-screen", label: "Tablet 820 × 1180", width: 820, height: 1180, device: "tablet" },
  { id: "app-desktop", makeType: "app-screen", label: "Desktop 1440 × 900", width: 1440, height: 900, device: "desktop" },
  { id: "motion-wide", makeType: "motion", label: "Wide 1920 × 1080", width: 1920, height: 1080 },
  { id: "motion-vertical", makeType: "motion", label: "Vertical 1080 × 1920", width: 1080, height: 1920 },
  { id: "motion-square", makeType: "motion", label: "Square 1080 × 1080", width: 1080, height: 1080 },
] as const satisfies readonly FramePreset[];
export type FramePresetId = (typeof FRAME_PRESETS)[number]["id"];
const FRAME_PRESET_IDS = FRAME_PRESETS.map((p) => p.id) as unknown as readonly [FramePresetId, ...FramePresetId[]];
export const FramePresetIdSchema = z.enum([...FRAME_PRESET_IDS, "custom"]);
export const framePreset = (id: string): FramePreset | undefined => FRAME_PRESETS.find((p) => p.id === id);

export const MULTI_FRAME_MAKE_TYPES: readonly MakeType[] = ["brand-kit", "storyboard", "app-screen"];
export const SITE_DEVICES = [
  { id: "desktop", width: 1440, height: 900 },
  { id: "tablet", width: 820, height: 1180 },
  { id: "phone", width: 390, height: 844 },
] as const;

export const SAVED_KIND: Record<MakeType, ItemKind> = {
  ad: "image", "brand-kit": "design-kit", site: "site-template", clip: "video",
  board: "image", storyboard: "image", "app-screen": "image", motion: "video",
};

const MakeOutputKindSchema = z.enum(["png", "jpg", "pdf", "mp4", "site", "design-md", "tokens-css"]);
export const MakeOutputSchema = z.object({
  kind: MakeOutputKindSchema, media: MediaRefSchema,
  frameFingerprint: z.string().regex(/^[0-9a-f]{8}$/).optional(),
  width: z.number().positive().nullable(), height: z.number().positive().nullable(),
  bytes: nnInt, rev: posInt, createdAt: z.string(),
  provenance: z.object({ fingerprint: z.string().min(1).max(64), madeFrom: z.array(MadeFromSchema).max(200) }).optional(),
});
export type MakeOutput = z.infer<typeof MakeOutputSchema>;

export const SHEET_OUTPUT_PREFIX = "sheet-";
export const isSheetOutput = (o: Pick<MakeOutput, "media">): boolean =>
  "path" in o.media && (o.media.path.split("/").pop() ?? "").startsWith(SHEET_OUTPUT_PREFIX);

export const MakeStatusSchema = z.enum(["draft", "saved"]);
export const MakeSchema = z.object({
  id: MakeIdSchema, canvasId: z.string().min(1).max(64), frameId: nodeId, makeType: MakeTypeSchema,
  title: itemId, status: MakeStatusSchema, itemId: z.string().nullable(), rev: nnInt,
  outputs: z.array(MakeOutputSchema), madeFrom: z.array(MadeFromSchema),
  spec: z.record(z.string(), z.unknown()).nullable(), createdAt: z.string(), updatedAt: z.string(),
});
export type Make = z.infer<typeof MakeSchema>;

export const CreateMakeInputSchema = z.strictObject({
  canvasId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), frameId: nodeId, makeType: MakeTypeSchema, title: trimStr(200),
});
export type CreateMakeInput = z.infer<typeof CreateMakeInputSchema>;
export const SaveMakeInputSchema = z.strictObject({ title: trimStr(200).optional(), boardIds: z.array(itemId).max(20).optional() });
export const MakeResponseSchema = z.object({ make: MakeSchema });
export const MakesResponseSchema = z.object({ makes: z.array(MakeSchema) });
export const MADE_BOARD_ID = "made";

export const ExportFormatSchema = z.enum(["png", "jpg", "pdf"]);
export type ExportFormat = z.infer<typeof ExportFormatSchema>;
export const ExportFrameInputSchema = z.strictObject({
  format: ExportFormatSchema, scale: z.union([z.literal(1), z.literal(2)]).default(1),
  quality: z.number().int().min(40).max(100).optional(), frameId: nodeId.optional(), t: z.number().min(0).max(15).optional(),
});
export type ExportFrameInput = z.infer<typeof ExportFrameInputSchema>;

export const EXPORT_LIMITS = { timeoutMs: 30_000, loadTimeoutMs: 15_000, maxEdgePx: 8192, maxBytes: 50 * 1024 * 1024, concurrency: 2 } as const;

export function makeRights(sources: { itemId: string; rights: Rights }[], setAt: string): Rights {
  const blocked = sources.filter((s) => !((s.rights.use === "owned" || s.rights.use === "open-licence") && s.rights.commercialUse));
  if (blocked.length === 0) {
    return {
      use: "owned", educationalUse: true, commercialUse: true, redistribution: false,
      attribution: "Stash owner (own work).",
      note: sources.length ? "Made in Stash House from own or openly licensed sources." : "Made in Stash House from scratch.",
      basis: "maker: every source allows it", setAt,
    };
  }
  const ids = blocked.slice(0, 10).map((s) => s.itemId);
  return {
    use: "educational", educationalUse: true, commercialUse: false, redistribution: false,
    attribution: "Credit the makers of the source items.",
    note: `Reference only: ${blocked.length} source item(s) do not allow commercial use (${ids.join(", ")}${blocked.length > 10 ? ", ..." : ""}).`,
    basis: "maker: reference-only source", setAt,
  };
}
