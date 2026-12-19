import { z } from "zod";
import { HexSchema } from "../primitives";
import { FramePresetIdSchema } from "./makes";
import { MakeTypeSchema, StylePatchSchema, TEXT_NODE_MAX } from "./nodes";
import { PickRoleSchema } from "./picks";
import { framePx, frameSize, itemId, nodeId, part, trimStr } from "./shared";

const world = z.number().min(-1_000_000).max(1_000_000);
export const ADD_ELEMENTS_MAX = 50;
export const ADD_ELEMENTS_TEXT_MAX = 20_000;

export const addElementsTextChars = (elements: readonly { type: string; text?: string }[]): number =>
  elements.reduce((sum, el) => sum + (el.type === "text" ? (el.text?.length ?? 0) : 0), 0);
export const addElementsTextMessage = (chars: number): string =>
  `the texts in this add_elements call total ${chars} characters, more than ${ADD_ELEMENTS_TEXT_MAX}; split the batch into smaller calls`;

const textFields = { text: z.string().min(1).max(TEXT_NODE_MAX), x: framePx.optional(), y: framePx.optional(), width: frameSize.optional(), style: StylePatchSchema.optional() };
const shapeFields = { shape: z.enum(["rect", "ellipse", "line"]), x: framePx, y: framePx, width: frameSize, height: frameSize, style: StylePatchSchema.optional() };

export const CANVAS_MAKER_TOOL_INPUTS = {
  create_frame: z.strictObject({
    makeType: MakeTypeSchema, presetId: FramePresetIdSchema.optional(), width: frameSize.optional(), height: frameSize.optional(),
    name: trimStr(200).optional(), background: HexSchema.nullable().optional(), x: world.optional(), y: world.optional(),
  }),
  add_text: z.strictObject({ frameId: nodeId, ...textFields }),
  add_layer: z.strictObject({
    frameId: nodeId, itemId, part, role: PickRoleSchema.optional(),
    x: framePx.optional(), y: framePx.optional(), width: frameSize.optional(), height: frameSize.optional(),
    fit: z.enum(["cover", "contain", "fill"]).optional(),
  }),
  add_shape: z.strictObject({ frameId: nodeId, ...shapeFields }),
  add_elements: z.strictObject({
    frameId: nodeId,
    elements: z.array(z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("shape"), ...shapeFields }),
      z.strictObject({ type: z.literal("text"), ...textFields }),
    ])).min(1).max(ADD_ELEMENTS_MAX).superRefine((elements, issue) => {
      const chars = addElementsTextChars(elements);
      if (chars > ADD_ELEMENTS_TEXT_MAX) issue.addIssue({ code: "custom", message: addElementsTextMessage(chars) });
    }),
  }),
  reorder_layers: z.strictObject({ nodeId, where: z.enum(["front", "back", "above", "below"]), siblingId: nodeId.optional() })
    .refine(({ where, siblingId }) => (where === "above" || where === "below") === (siblingId !== undefined), { message: "give siblingId for above or below only" }),
  set_style: z.strictObject({ nodeIds: z.array(nodeId).min(1).max(100), style: StylePatchSchema }),
  apply_palette: z.strictObject({ frameId: nodeId, swatches: z.array(HexSchema).min(1).max(12).optional(), paletteItemId: itemId.optional(), addSwatches: z.boolean().optional() }),
  layout_frame: z.strictObject({
    frameId: nodeId, layout: z.enum(["stack-vertical", "stack-horizontal", "grid", "center", "background-cover"]),
    gap: z.number().min(0).max(1000).optional(), padding: z.number().min(0).max(2000).optional(), nodeIds: z.array(nodeId).max(100).optional(),
  }),
} as const;

export const CANVAS_MAKER_PENDING: readonly (keyof typeof CANVAS_MAKER_TOOL_INPUTS)[] = [];

const FontFaceSchema = z.object({ itemId: z.string(), family: z.string(), url: z.string(), weight: z.string(), style: z.enum(["normal", "italic"]) });
export const FontsResponseSchema = z.object({ fonts: z.array(FontFaceSchema) });
export type FontFace = z.infer<typeof FontFaceSchema>;
