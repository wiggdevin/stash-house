import { z } from "zod";
import { ItemKindSchema } from "../kinds";
import { HexSchema, MediaRefSchema, isSafeMediaPath } from "../primitives";
import { WORLD_LIMIT } from "../canvas";
import { PickRoleSchema } from "./picks";
import { referenceKeys } from "../reference";
import { GenPanelSourceFields, GenPanelStateSchema, GenPanelTargetIdsSchema } from "../genui";
import { MotionDurationSchema, MotionFpsSchema, NodeAnimSchema } from "./motion";
import { itemId, nodeId, str } from "./shared";

export const MAKE_TYPES = ["ad", "brand-kit", "site", "clip", "board", "storyboard", "app-screen", "motion"] as const;
export const MakeTypeSchema = z.enum(MAKE_TYPES);
export type MakeType = z.infer<typeof MakeTypeSchema>;

export const NATIVE_NODE_TYPES = ["text", "layer", "shape", "swatch"] as const;
export const FRAME_NO_FILL = "#ffffff";
export const FRAME_NEW_FILL = FRAME_NO_FILL;
export const STORYBOARD_FILL = "#151515";
export const SHOT_CAPTION_BAND = 180;
export type NativeNodeType = (typeof NATIVE_NODE_TYPES)[number];
export const isNativeNodeType = (t: unknown): t is NativeNodeType => (NATIVE_NODE_TYPES as readonly unknown[]).includes(t);

export const TEXT_NODE_MAX = 10_000;
export const FRAME_EDGE_MAX = 8192;
export const FRAME_CHILDREN_MAX = 400;

export const SHOT_TYPES = ["wide", "medium", "close", "insert", "ots", "pov"] as const;
export const ShotTypeSchema = z.enum(SHOT_TYPES);
export const SHOT_CAMERAS = ["static", "pan", "tilt", "push-in", "pull-out", "handheld"] as const;
export const ShotCameraSchema = z.enum(SHOT_CAMERAS);
export const ShotTransitionSchema = z.enum(["cut", "fade"]);
export const ShotDurationSchema = z.number().min(0.5).max(15);
export const SHOT_DEFAULTS = { shotCaption: "", shotType: "wide", shotCamera: "static", shotDurationS: 2, shotTransition: "cut" } as const;
export const ShotKeysSchema = z.strictObject({
  shotCaption: str(300), shotType: ShotTypeSchema, shotCamera: ShotCameraSchema,
  shotDurationS: ShotDurationSchema, shotTransition: ShotTransitionSchema,
});
export const ShotPatchSchema = ShotKeysSchema.partial();
export type ShotPatch = z.infer<typeof ShotPatchSchema>;

export const APP_DEVICES = ["iphone", "android", "tablet", "desktop"] as const;
export const AppDeviceSchema = z.enum(APP_DEVICES);
export type AppDevice = z.infer<typeof AppDeviceSchema>;
export const SitePagePathSchema = z.string().regex(/^(index|[a-z0-9][a-z0-9-]{0,39})$/);

export const PLACED_FIELDS = {
  id: nodeId, name: str(200), orderIndex: z.string().min(1),
  left: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT), top: z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT),
  width: z.number().positive().max(WORLD_LIMIT), height: z.number().positive().max(WORLD_LIMIT),
  scaleX: z.number(), scaleY: z.number(), angle: z.number(),
  visible: z.boolean(), locked: z.boolean(), createdBy: z.string().nullable().optional(),
};
const opacity = z.number().min(0).max(1);
const strokeRange = "Stroke width must be between 0 and 200 px";
const strokeWidth = z.number().min(0, strokeRange).max(200, strokeRange);
const radius = z.number().min(0).max(4096);

const textStyle = {
  fontFamily: z.string().min(1).max(120), fontItemId: str(200).nullable(),
  fontSize: z.number().min(4).max(800), fontWeight: z.number().int().min(100).max(900),
  fontStyle: z.enum(["normal", "italic"]), lineHeight: z.number().min(0.5).max(4),
  letterSpacing: z.number().min(-0.5).max(2), color: HexSchema, align: z.enum(["left", "center", "right"]),
};
const textTransform = z.enum(["none", "uppercase", "lowercase"]);
const fit = z.enum(["cover", "contain", "fill"]);
const child = { ...PLACED_FIELDS, parentId: nodeId, opacity: opacity.optional(), anim: NodeAnimSchema.optional(), linkTo: nodeId.optional() };

export const FrameNodeSchema = z.object({
  ...PLACED_FIELDS, type: z.literal("frame"), parentId: z.string().nullable(),
  makeType: MakeTypeSchema, presetId: z.string().min(1).max(60),
  width: z.number().positive().max(FRAME_EDGE_MAX), height: z.number().positive().max(FRAME_EDGE_MAX),
  background: HexSchema.nullable(), makeId: z.string().regex(/^m_[0-9a-f]{32}$/).nullable(),
  page: z.number().int().min(0).max(99), sitePage: SitePagePathSchema.optional(),
  ...ShotKeysSchema.partial().shape, durationS: MotionDurationSchema.optional(), fps: MotionFpsSchema.optional(), device: AppDeviceSchema.optional(),
}).catchall(z.unknown());
export type FrameNode = z.infer<typeof FrameNodeSchema>;

export const TextNodeSchema = z.object({
  ...child, type: z.literal("text"), text: str(TEXT_NODE_MAX), ...textStyle,
  stroke: HexSchema.nullable().optional(), strokeWidth: strokeWidth.optional(),
  noFill: z.boolean().optional(), textTransform: textTransform.optional(),
}).catchall(z.unknown());
export type TextNode = z.infer<typeof TextNodeSchema>;

const LocalMediaSchema = MediaRefSchema
  .refine((m) => m.root !== "remote", "layer media must be local (library or store)")
  .refine((m) => ("path" in m ? isSafeMediaPath(m.path) : false), "layer media path must stay inside its root (no .., no absolute path)");

export const LayerNodeSchema = z.object({
  ...child, type: z.literal("layer"), itemId, itemKind: ItemKindSchema, part: str(100).nullable(),
  media: LocalMediaSchema, mediaKind: z.enum(["image", "video"]), fit, role: PickRoleSchema.nullable(),
  radius: radius.optional(), trimIn: z.number().min(0).optional(), trimOut: z.number().min(0).optional(),
  ...referenceKeys,
}).catchall(z.unknown());
export type LayerNode = z.infer<typeof LayerNodeSchema>;

export const ShapeNodeSchema = z.object({
  ...child, type: z.literal("shape"), shape: z.enum(["rect", "ellipse", "line"]),
  fill: HexSchema.nullable(), stroke: HexSchema.nullable(), strokeWidth, radius,
}).catchall(z.unknown());
export type ShapeNode = z.infer<typeof ShapeNodeSchema>;

export const SwatchNodeSchema = z.object({
  ...child, type: z.literal("swatch"), hex: HexSchema, label: str(80).nullable(), swatchRole: str(40).nullable(),
}).catchall(z.unknown());
export type SwatchNode = z.infer<typeof SwatchNodeSchema>;

export type NativeNode = TextNode | LayerNode | ShapeNode | SwatchNode;
export type MakerNode = FrameNode | NativeNode;

export const MAKER_NODE_SCHEMAS = { frame: FrameNodeSchema, text: TextNodeSchema, layer: LayerNodeSchema, shape: ShapeNodeSchema, swatch: SwatchNodeSchema } as const;
export type MakerNodeType = keyof typeof MAKER_NODE_SCHEMAS;
export const isMakerNodeType = (t: unknown): t is MakerNodeType => typeof t === "string" && Object.hasOwn(MAKER_NODE_SCHEMAS, t);

export const LIVE_PANEL_NODE_TYPE = "live-panel" as const;
export const LivePanelNodeSchema = z.strictObject({
  ...PLACED_FIELDS, type: z.literal(LIVE_PANEL_NODE_TYPE), parentId: nodeId.nullable(),
  ...GenPanelSourceFields, targetIds: GenPanelTargetIdsSchema, state: GenPanelStateSchema,
  artifactId: z.string().min(1).max(120).optional(),
  props: z.record(z.string(), z.unknown()).optional(),
  title: str(200).optional(),
});
export type LivePanelNode = z.infer<typeof LivePanelNodeSchema>;

export const STYLE_KEYS: Record<NativeNodeType | "frame", readonly string[]> = {
  frame: ["background"],
  text: ["fontFamily", "fontItemId", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "color", "stroke", "strokeWidth", "noFill", "align", "textTransform", "opacity"],
  layer: ["fit", "role", "radius", "opacity", "trimIn", "trimOut"],
  shape: ["fill", "stroke", "strokeWidth", "radius", "opacity"],
  swatch: ["hex", "label", "swatchRole"],
};

export const StylePatchSchema = z.strictObject({
  background: HexSchema.nullable(), ...textStyle, textTransform, opacity, fit,
  role: PickRoleSchema.nullable(), radius, trimIn: z.number().min(0), trimOut: z.number().min(0),
  fill: HexSchema.nullable(), noFill: z.boolean(), stroke: HexSchema.nullable(), strokeWidth,
  hex: HexSchema, label: str(80).nullable(), swatchRole: str(40).nullable(),
}).partial();
export type StylePatch = z.infer<typeof StylePatchSchema>;

export const TEXT_STROKE_PX = 1;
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
