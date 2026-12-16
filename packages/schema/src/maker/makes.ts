import { z } from "zod";
import type { ItemKind } from "../kinds";
import { MediaRefSchema, type Rights } from "../primitives";
import { MakeTypeSchema, type AppDevice, type MakeType } from "./nodes";
import { MadeFromSchema } from "./picks";

/**
 * Make records, presets, save-back and rights (contract: docs/CONTRACT.md "Maker layer"). Owner: integrator.
 * A make is one thing the user made on a canvas (an ad, a brand kit, a site, a clip, a board). It lives in SQLite
 * (`makes`, `make_versions`) and its files under `<STASH_STORE_MEDIA>/makes/<makeId>/`.
 */

export const MAKE_ID_PATTERN = /^m_[0-9a-f]{32}$/;
export const MakeIdSchema = z.string().regex(MAKE_ID_PATTERN);

export interface FramePreset {
  id: string;
  makeType: MakeType;
  label: string;
  width: number;
  height: number;
  /** App screens: the frame's `device` key. */
  device?: AppDevice;
}

/** Frame presets per make type (plan 2026-12-07 frame table + addendum: tablet 820). "custom" takes any size. */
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
  { id: "clip-wide", makeType: "clip", label: "Wide 1920 × 1080", width: 1920, height: 1080 },
  { id: "clip-vertical", makeType: "clip", label: "Vertical 1080 × 1920", width: 1080, height: 1920 },
  { id: "clip-square", makeType: "clip", label: "Square 1080 × 1080", width: 1080, height: 1080 },
  { id: "board-free", makeType: "board", label: "Board 2400 × 1600", width: 2400, height: 1600 },
  // Wave 3 (make-types spec W3-0).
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
export const FRAME_PRESET_IDS = FRAME_PRESETS.map((p) => p.id) as unknown as readonly [FramePresetId, ...FramePresetId[]];
export const FramePresetIdSchema = z.enum([...FRAME_PRESET_IDS, "custom"]);
export const framePreset = (id: string): FramePreset | undefined => FRAME_PRESETS.find((p) => p.id === id);

/** Make types whose make spans several frames (same makeId, order = `page`). */
export const MULTI_FRAME_MAKE_TYPES: readonly MakeType[] = ["brand-kit", "storyboard", "app-screen"];

/** Site device frames, shown side by side and updated together. */
export const SITE_DEVICES = [
  { id: "desktop", width: 1440, height: 900 },
  { id: "tablet", width: 820, height: 1180 },
  { id: "phone", width: 390, height: 844 },
] as const;
export const SiteDeviceSchema = z.enum(["desktop", "tablet", "phone"]);
export type SiteDevice = z.infer<typeof SiteDeviceSchema>;

/** Library kind a saved make becomes (plan: "Saved item kind"). */
export const SAVED_KIND: Record<MakeType, ItemKind> = {
  ad: "image",
  "brand-kit": "design-kit",
  site: "site-template",
  clip: "video",
  board: "image",
  storyboard: "image",
  "app-screen": "image",
  motion: "video",
};

export const MAKE_OUTPUT_KINDS = ["png", "jpg", "pdf", "mp4", "site", "design-md", "tokens-css"] as const;
export const MakeOutputKindSchema = z.enum(MAKE_OUTPUT_KINDS);
export type MakeOutputKind = z.infer<typeof MakeOutputKindSchema>;

/** One file a make produced. `media.root` is always "store", path `makes/<makeId>/...`. */
export const MakeOutputSchema = z.object({
  kind: MakeOutputKindSchema,
  media: MediaRefSchema,
  /** Rendered frame and layers for PNG/JPG fallback. Older exports have no fingerprint. */
  frameFingerprint: z.string().regex(/^[0-9a-f]{8}$/).optional(),
  width: z.number().positive().nullable(),
  height: z.number().positive().nullable(),
  bytes: z.number().int().nonnegative(),
  rev: z.number().int().min(1),
  createdAt: z.string(),
  /**
   * What this file was made from, recorded at export (3z B1): a hash of the frames it shows and their library sources.
   * Sheets carry it; save refuses a sheet without it or whose frames changed since. Optional and additive, so an
   * older release reads (and drops) it.
   */
  provenance: z.object({ fingerprint: z.string().min(1).max(64), madeFrom: z.array(MadeFromSchema).max(200) }).optional(),
});
export type MakeOutput = z.infer<typeof MakeOutputSchema>;

/**
 * A contact sheet or flow sheet is a png/pdf output like a frame export (no new output kind, so older releases still
 * read the make). It is told apart by its file name: `makes/<makeId>/sheet-<stamp>.<ext>` (W3-0; S1 and A1 write it).
 */
export const SHEET_OUTPUT_PREFIX = "sheet-";
export const isSheetOutput = (o: Pick<MakeOutput, "media">): boolean =>
  "path" in o.media && (o.media.path.split("/").pop() ?? "").startsWith(SHEET_OUTPUT_PREFIX);

export const MakeStatusSchema = z.enum(["draft", "saved"]);

export const MakeSchema = z.object({
  id: MakeIdSchema,
  canvasId: z.string().min(1).max(64),
  /**
   * The frame that minted the make. Brand kits, storyboards and app screens have more frames that share this makeId
   * (order = their `page`); after a reorder this frame need not be page 0.
   */
  frameId: z.string().min(1).max(100),
  makeType: MakeTypeSchema,
  title: z.string().min(1).max(200),
  status: MakeStatusSchema,
  /** Library item id after save-back (`u_<32 hex>`); null while a draft. */
  itemId: z.string().nullable(),
  /** Increases on every export, site build or edit, and render. Site edits check it (409 on mismatch). */
  rev: z.number().int().min(0),
  outputs: z.array(MakeOutputSchema),
  madeFrom: z.array(MadeFromSchema),
  /** Per-type data (site spec, clip timeline, brand kit spec), validated by the owning area's schema. */
  spec: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Make = z.infer<typeof MakeSchema>;

/** POST /api/makes */
export const CreateMakeInputSchema = z.strictObject({
  canvasId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  frameId: z.string().min(1).max(100),
  makeType: MakeTypeSchema,
  title: z.string().trim().min(1).max(200),
});
export type CreateMakeInput = z.infer<typeof CreateMakeInputSchema>;

/** POST /api/makes/:makeId/save: save back to the library as SAVED_KIND[makeType]. */
export const SaveMakeInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  /** Add the saved item to these user boards too (the Made board always gets it). */
  boardIds: z.array(z.string().min(1).max(200)).max(20).optional(),
});
export const MakeResponseSchema = z.object({ make: MakeSchema });
export const MakesResponseSchema = z.object({ makes: z.array(MakeSchema) });

/** The virtual board that lists every saved make, newest first. */
export const MADE_BOARD_ID = "made";

/** Export (PNG/JPG/PDF of a frame). */
export const ExportFormatSchema = z.enum(["png", "jpg", "pdf"]);
export type ExportFormat = z.infer<typeof ExportFormatSchema>;
export const ExportFrameInputSchema = z.strictObject({
  format: ExportFormatSchema,
  scale: z.union([z.literal(1), z.literal(2)]).default(1),
  /** jpg only. */
  quality: z.number().int().min(40).max(100).optional(),
  /** Any frame of this make (its node `makeId` is this make); default the make's own frame. */
  frameId: z.string().min(1).max(100).optional(),
  /** Motion poster: the pose at t seconds (0..15, 3 decimals). */
  t: z.number().min(0).max(15).optional(),
});
export type ExportFrameInput = z.infer<typeof ExportFrameInputSchema>;

/** Hard limits of the headless Chromium export route. */
export const EXPORT_LIMITS = {
  /** Whole render (launch, load, fonts, screenshot). */
  timeoutMs: 30_000,
  /** Page load and font wait inside it. */
  loadTimeoutMs: 15_000,
  /** Largest output edge in px (frame edge × scale). */
  maxEdgePx: 8192,
  /** Largest output file. */
  maxBytes: 50 * 1024 * 1024,
  /** Exports running at once on this machine. */
  concurrency: 2,
} as const;

/**
 * Rights of a saved make (plan: "owned only when every source allows it"). A source allows it when it is the user's
 * own work or an open licence, and its own `commercialUse` is true (a generated remix of a reference-only image is
 * owned but not commercial). Anything else makes the make reference-only, with the reasons.
 */
export function makeRights(sources: { itemId: string; rights: Rights }[], setAt: string): Rights {
  const blocked = sources.filter((s) => !((s.rights.use === "owned" || s.rights.use === "open-licence") && s.rights.commercialUse));
  if (blocked.length === 0) {
    return {
      use: "owned",
      educationalUse: true,
      commercialUse: true,
      redistribution: false,
      attribution: "Stash owner (own work).",
      note: sources.length ? "Made in Stash House from own or openly licensed sources." : "Made in Stash House from scratch.",
      basis: "maker: every source allows it",
      setAt,
    };
  }
  const ids = blocked.slice(0, 10).map((s) => s.itemId);
  return {
    use: "educational",
    educationalUse: true,
    commercialUse: false,
    redistribution: false,
    attribution: "Credit the makers of the source items.",
    note: `Reference only: ${blocked.length} source item(s) do not allow commercial use (${ids.join(", ")}${blocked.length > 10 ? ", ..." : ""}).`,
    basis: "maker: reference-only source",
    setAt,
  };
}
