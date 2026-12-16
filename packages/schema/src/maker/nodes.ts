import { z } from "zod";
import { ItemKindSchema } from "../kinds";
import { HexSchema, MediaRefSchema, isSafeMediaPath } from "../primitives";
import { WORLD_LIMIT } from "../canvas";
import { PickRoleSchema } from "./picks";
import { referenceKeys } from "../reference";
import { GenPanelSourceFields, GenPanelStateSchema, GenPanelTargetIdsSchema } from "../genui";
import { MotionDurationSchema, MotionFpsSchema, NodeAnimSchema } from "./motion";

/**
 * Maker layer canvas nodes (contract: docs/CONTRACT.md "Maker layer"). Owner: integrator; Maker-A may add optional
 * flat keys. All live in the Yjs `artboards` map next to item nodes, so moves, locks, undo and sync work unchanged.
 *
 * - A `frame` is a fixed-size canvas (ad, brand-kit page, site, clip, board). parentId: null or a section id.
 * - Native nodes (`text`, `layer`, `shape`, `swatch`) always have a frame as parentId. Coordinates are world units
 *   (node centre), like every other node; the frame clips them. Frame px = world units (1:1).
 * - Style keys are FLAT (fontSize, fill, ...): nested objects are replaced whole and two peers would overwrite each other.
 * - `createdBy` is the op origin that made the node; an agent edits only its own nodes or nodes the user selected.
 */

export const MAKE_TYPES = ["ad", "brand-kit", "site", "clip", "board", "storyboard", "app-screen", "motion"] as const;
export const MakeTypeSchema = z.enum(MAKE_TYPES);
export type MakeType = z.infer<typeof MakeTypeSchema>;

export const NATIVE_NODE_TYPES = ["text", "layer", "shape", "swatch"] as const;
/**
 * What a frame with no fill (`background: null`) exports on: white, as a JPG cannot be transparent. The canvas still
 * draws such a frame on its dark gray, as it did in wave 2 (verify R2: an older document must look as it did).
 */
export const FRAME_NO_FILL = "#ffffff";
/**
 * The fill every new frame gets (verify R2): explicit, so the canvas, the previews and the export draw the same
 * background for new work. White, the colour a no-fill frame always exported on.
 */
export const FRAME_NEW_FILL = FRAME_NO_FILL;
/**
 * The fill a new storyboard frame gets when the caller passes none (W1-A): the dark of a storyboard frame made by
 * hand (the toolbar's `newFrame`), so a board the chat makes looks like one made by hand. A passed fill wins.
 */
export const STORYBOARD_FILL = "#151515";
/**
 * World px under each storyboard shot kept for its card (the web overlay draws it there) and kept free of other work.
 * A panel pinned to the shots sits below it. 3z BLOCK 2; shared with the agent's row check (W1-A fix batch 1).
 */
export const SHOT_CAPTION_BAND = 180;
export type NativeNodeType = (typeof NATIVE_NODE_TYPES)[number];
export const isNativeNodeType = (t: unknown): t is NativeNodeType => (NATIVE_NODE_TYPES as readonly unknown[]).includes(t);

/** Longest text one text node may hold. */
export const TEXT_NODE_MAX = 10_000;
/** Largest frame edge in px (world units). Export renders at most 2x this. */
export const FRAME_EDGE_MAX = 8192;
/** Most native nodes one frame may hold. */
export const FRAME_CHILDREN_MAX = 400;

// ---------- wave 3 frame and child keys (make-types spec, W3-0) ----------
// All optional and flat. Frame and child schemas keep `.catchall`, so a release before wave 3 still reads them.

export const SHOT_TYPES = ["wide", "medium", "close", "insert", "ots", "pov"] as const;
export const ShotTypeSchema = z.enum(SHOT_TYPES);
export const SHOT_CAMERAS = ["static", "pan", "tilt", "push-in", "pull-out", "handheld"] as const;
export const ShotCameraSchema = z.enum(SHOT_CAMERAS);
export const ShotTransitionSchema = z.enum(["cut", "fade"]);
export const ShotDurationSchema = z.number().min(0.5).max(15);
/** What a storyboard shot reads when its key is unset. */
export const SHOT_DEFAULTS = { shotCaption: "", shotType: "wide", shotCamera: "static", shotDurationS: 2, shotTransition: "cut" } as const;
/** Shot keys on a storyboard frame. `page` is the shot order; every shot shares one makeId. */
export const ShotKeysSchema = z.strictObject({
  shotCaption: z.string().max(300),
  shotType: ShotTypeSchema,
  shotCamera: ShotCameraSchema,
  shotDurationS: ShotDurationSchema,
  shotTransition: ShotTransitionSchema,
});
export const ShotPatchSchema = ShotKeysSchema.partial();
export type ShotPatch = z.infer<typeof ShotPatchSchema>;

/** App screen device, set from the `app-*` preset. */
export const APP_DEVICES = ["iphone", "android", "tablet", "desktop"] as const;
export const AppDeviceSchema = z.enum(APP_DEVICES);
export type AppDevice = z.infer<typeof AppDeviceSchema>;

/** A site page path: "index" or a slug. The page builder and page-view frames share it. */
export const SitePagePathSchema = z.string().regex(/^(index|[a-z0-9][a-z0-9-]{0,39})$/);

const frameWave3Keys = {
  ...ShotKeysSchema.partial().shape,
  /** Motion frame length (s) and frame rate; unset reads MOTION_DEFAULTS. */
  durationS: MotionDurationSchema.optional(),
  fps: MotionFpsSchema.optional(),
  device: AppDeviceSchema.optional(),
};
const childWave3Keys = {
  /** Motion steps on this node (whole array replaced). */
  anim: NodeAnimSchema.optional(),
  /** Hotspot: the app-screen frame this node links to. Shape only here: a dangling link is valid (setLink checks targets). */
  linkTo: z.string().min(1).max(100).optional(),
};

export const PLACED_FIELDS = {
  id: z.string().min(1).max(100),
  name: z.string().max(200),
  orderIndex: z.string().min(1),
  left: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT),
  top: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT),
  width: z.number().positive().max(WORLD_LIMIT),
  height: z.number().positive().max(WORLD_LIMIT),
  scaleX: z.number(),
  scaleY: z.number(),
  angle: z.number(),
  visible: z.boolean(),
  locked: z.boolean(),
  createdBy: z.string().nullable().optional(),
};
const opacity = z.number().min(0).max(1);
const strokeRange = "Stroke width must be between 0 and 200 px";
const strokeWidth = z.number().min(0, strokeRange).max(200, strokeRange);

export const FrameNodeSchema = z
  .object({
    ...PLACED_FIELDS,
    type: z.literal("frame"),
    parentId: z.string().nullable(),
    makeType: MakeTypeSchema,
    /** FRAME_PRESETS id, or "custom". */
    presetId: z.string().min(1).max(60),
    width: z.number().positive().max(FRAME_EDGE_MAX),
    height: z.number().positive().max(FRAME_EDGE_MAX),
    background: HexSchema.nullable(),
    /** The make record this frame belongs to (`m_<32 hex>`); null until the first save or export. */
    makeId: z.string().regex(/^m_[0-9a-f]{32}$/).nullable(),
    /** Order inside a multi-frame make (brand-kit pages, storyboard shots, app screens); 0 otherwise. */
    page: z.number().int().min(0).max(99),
    /**
     * Page view (S3a-2a): this site frame shows one page of the site make named by makeId, owned by another frame.
     * Presentation only: never a build source, never a make owner, no layers. Cleared with makeId on copy.
     */
    sitePage: SitePagePathSchema.optional(),
    ...frameWave3Keys,
  })
  .catchall(z.unknown());
export type FrameNode = z.infer<typeof FrameNodeSchema>;

const child = { ...PLACED_FIELDS, parentId: z.string().min(1).max(100), opacity: opacity.optional(), ...childWave3Keys };

export const TextNodeSchema = z
  .object({
    ...child,
    type: z.literal("text"),
    text: z.string().max(TEXT_NODE_MAX),
    /** CSS family name. A library font-family item supplies the file through fontItemId; else a system stack. */
    fontFamily: z.string().min(1).max(120),
    fontItemId: z.string().max(200).nullable(),
    fontSize: z.number().min(4).max(800),
    fontWeight: z.number().int().min(100).max(900),
    fontStyle: z.enum(["normal", "italic"]),
    lineHeight: z.number().min(0.5).max(4),
    letterSpacing: z.number().min(-0.5).max(2),
    color: HexSchema,
    stroke: HexSchema.nullable().optional(),
    strokeWidth: strokeWidth.optional(),
    noFill: z.boolean().optional(),
    align: z.enum(["left", "center", "right"]),
    textTransform: z.enum(["none", "uppercase", "lowercase"]).optional(),
  })
  .catchall(z.unknown());
export type TextNode = z.infer<typeof TextNodeSchema>;

const LocalMediaSchema = MediaRefSchema.refine((m) => m.root !== "remote", "layer media must be local (library or store)").refine(
  (m) => ("path" in m ? isSafeMediaPath(m.path) : false),
  "layer media path must stay inside its root (no .., no absolute path)",
);

/** A library item (image, video, gif, a part) drawn inside a frame. Local media only: export blocks remote fetches. */
export const LayerNodeSchema = z
  .object({
    ...child,
    type: z.literal("layer"),
    itemId: z.string().min(1).max(200),
    itemKind: ItemKindSchema,
    part: z.string().max(100).nullable(),
    media: LocalMediaSchema,
    mediaKind: z.enum(["image", "video"]),
    fit: z.enum(["cover", "contain", "fill"]),
    role: PickRoleSchema.nullable(),
    radius: z.number().min(0).max(4096).optional(),
    /** Video layers in clip frames: trims in seconds. */
    trimIn: z.number().min(0).optional(),
    trimOut: z.number().min(0).optional(),
    /** Reference note and role (2026-12-12): the same keys as a card's, kept on the node through a card <-> layer move. */
    ...referenceKeys,
  })
  .catchall(z.unknown());
export type LayerNode = z.infer<typeof LayerNodeSchema>;

export const ShapeNodeSchema = z
  .object({
    ...child,
    type: z.literal("shape"),
    shape: z.enum(["rect", "ellipse", "line"]),
    fill: HexSchema.nullable(),
    stroke: HexSchema.nullable(),
    strokeWidth,
    radius: z.number().min(0).max(4096),
  })
  .catchall(z.unknown());
export type ShapeNode = z.infer<typeof ShapeNodeSchema>;

export const SwatchNodeSchema = z
  .object({
    ...child,
    type: z.literal("swatch"),
    hex: HexSchema,
    label: z.string().max(80).nullable(),
    /** Palette role (primary, accent, ...). Named apart from LayerNode.role (a pick role). */
    swatchRole: z.string().max(40).nullable(),
  })
  .catchall(z.unknown());
export type SwatchNode = z.infer<typeof SwatchNodeSchema>;

export type NativeNode = TextNode | LayerNode | ShapeNode | SwatchNode;
export type MakerNode = FrameNode | NativeNode;

/** Schema per maker node type; the sync server's entity check uses it (packages/doc/src/validate.ts). */
export const MAKER_NODE_SCHEMAS = {
  frame: FrameNodeSchema,
  text: TextNodeSchema,
  layer: LayerNodeSchema,
  shape: ShapeNodeSchema,
  swatch: SwatchNodeSchema,
} as const;
export type MakerNodeType = keyof typeof MAKER_NODE_SCHEMAS;
export const isMakerNodeType = (t: unknown): t is MakerNodeType => typeof t === "string" && Object.hasOwn(MAKER_NODE_SCHEMAS, t);

/**
 * A pinned generated panel on the canvas (roadmap 2026-12-08 "Settled design" 4; docs/CONTRACT.md "Generated UI").
 * `source`, `libraryId` and `version` never change after the pin; `targetIds` are the frames it controls (set at pin
 * time); `state` is the small typed map peers share. parentId: null or a section id (checked in @stash/doc validate).
 * Not a maker node: maker ops, frame child counts and export do not see it. Wave 0 only accepts it; wave 2 draws it.
 */
export const LIVE_PANEL_NODE_TYPE = "live-panel" as const;
// Strict: an undeclared key would carry unbounded data past the source and state limits (review 2026-12-08).
export const LivePanelNodeSchema = z.strictObject({
  ...PLACED_FIELDS,
  type: z.literal(LIVE_PANEL_NODE_TYPE),
  parentId: z.string().min(1).max(100).nullable(),
  ...GenPanelSourceFields,
  targetIds: GenPanelTargetIdsSchema,
  state: GenPanelStateSchema,
});
export type LivePanelNode = z.infer<typeof LivePanelNodeSchema>;

/** Style keys set_style may change, per node type (flat). */
export const STYLE_KEYS: Record<NativeNodeType | "frame", readonly string[]> = {
  frame: ["background"],
  text: ["fontFamily", "fontItemId", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "color", "stroke", "strokeWidth", "noFill", "align", "textTransform", "opacity"],
  layer: ["fit", "role", "radius", "opacity", "trimIn", "trimOut"],
  shape: ["fill", "stroke", "strokeWidth", "radius", "opacity"],
  swatch: ["hex", "label", "swatchRole"],
};

/** A partial style patch (set_style, the inspector). Keys outside STYLE_KEYS[type] are refused by the op. */
export const StylePatchSchema = z
  .strictObject({
    background: HexSchema.nullable(),
    fontFamily: z.string().min(1).max(120),
    fontItemId: z.string().max(200).nullable(),
    fontSize: z.number().min(4).max(800),
    fontWeight: z.number().int().min(100).max(900),
    fontStyle: z.enum(["normal", "italic"]),
    lineHeight: z.number().min(0.5).max(4),
    letterSpacing: z.number().min(-0.5).max(2),
    color: HexSchema,
    align: z.enum(["left", "center", "right"]),
    textTransform: z.enum(["none", "uppercase", "lowercase"]),
    opacity,
    fit: z.enum(["cover", "contain", "fill"]),
    role: PickRoleSchema.nullable(),
    radius: z.number().min(0).max(4096),
    trimIn: z.number().min(0),
    trimOut: z.number().min(0),
    fill: HexSchema.nullable(),
    noFill: z.boolean(),
    stroke: HexSchema.nullable(),
    strokeWidth,
    hex: HexSchema,
    label: z.string().max(80).nullable(),
    swatchRole: z.string().max(40).nullable(),
  })
  .partial();
export type StylePatch = z.infer<typeof StylePatchSchema>;

export const TEXT_STROKE_PX = 1;

/**
 * Extra fields for a text edit. An explicit zero clears even when the patch also sets a colour. Hollow text needs a
 * live stroke (a colour and a width): without one it renders filled, so noFill does not stay on.
 */
export function textStrokeAdjustment(node: Pick<TextNode, "stroke" | "strokeWidth" | "noFill">, patch: StylePatch): StylePatch | undefined {
  if (patch.stroke === undefined && patch.strokeWidth === undefined && patch.noFill === undefined) return;
  const hollow = patch.noFill ?? node.noFill;
  const width = patch.strokeWidth ?? node.strokeWidth ?? 0;
  const stroke = patch.stroke === undefined ? (node.stroke ?? null) : patch.stroke;
  if (patch.stroke === null || patch.strokeWidth === 0) return hollow ? { noFill: false } : undefined;
  if (patch.stroke && width === 0) return { strokeWidth: TEXT_STROKE_PX };
  if (hollow && (!stroke || width === 0)) return { noFill: false };
  if (hollow && width > 0 && width < TEXT_STROKE_PX) return { strokeWidth: TEXT_STROKE_PX };
}
