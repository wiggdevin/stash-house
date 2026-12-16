import { z } from "zod";
import { HexSchema } from "../primitives";
import { FramePresetIdSchema } from "./makes";
import { MakeTypeSchema, StylePatchSchema, TEXT_NODE_MAX } from "./nodes";
import { PickRoleSchema } from "./picks";
import { framePx, frameSize, itemId, nodeId, part } from "./shared";

/**
 * Maker-A (doc ops + canvas editing): agent tool inputs for frames and native nodes. x/y/width/height are frame-local
 * px. All are canvas-scope tools; edits are limited to the agent's own nodes or the user's selection.
 */
const AGENT_WORLD_MAX = 1_000_000;
const world = z.number().min(-AGENT_WORLD_MAX).max(AGENT_WORLD_MAX);
/** Most shapes and texts one add_elements call may add. */
export const ADD_ELEMENTS_MAX = 50;
/**
 * Most text characters (all text elements together) one add_elements call may carry. Keeps the call's input, echoed
 * as one runner output line, far under the 256 KiB line limit even with JSON escapes.
 */
export const ADD_ELEMENTS_TEXT_MAX = 20_000;

/** Total text characters in an add_elements batch. */
export function addElementsTextChars(elements: readonly { type: string; text?: string }[]): number {
  return elements.reduce((sum, el) => sum + (el.type === "text" ? (el.text?.length ?? 0) : 0), 0);
}

/** The refusal for a batch over ADD_ELEMENTS_TEXT_MAX (schema and handler share it). */
export function addElementsTextMessage(chars: number): string {
  return `the texts in this add_elements call total ${chars} characters, more than ${ADD_ELEMENTS_TEXT_MAX}; split the batch into smaller calls`;
}

export const CANVAS_MAKER_TOOL_INPUTS = {
  /** A new frame from a preset (or custom size) at world x/y (free spot near the middle when absent). */
  create_frame: z.strictObject({
    makeType: MakeTypeSchema,
    presetId: FramePresetIdSchema.optional(),
    width: frameSize.optional(),
    height: frameSize.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    background: HexSchema.nullable().optional(),
    x: world.optional(),
    y: world.optional(),
  }),
  add_text: z.strictObject({
    frameId: nodeId,
    text: z.string().min(1).max(TEXT_NODE_MAX),
    x: framePx.optional(),
    y: framePx.optional(),
    width: frameSize.optional(),
    style: StylePatchSchema.optional(),
  }),
  /** Draw a library item (image, video, gif, or an image part) in a frame. Local media only. */
  add_layer: z.strictObject({
    frameId: nodeId,
    itemId,
    part,
    role: PickRoleSchema.optional(),
    x: framePx.optional(),
    y: framePx.optional(),
    width: frameSize.optional(),
    height: frameSize.optional(),
    fit: z.enum(["cover", "contain", "fill"]).optional(),
  }),
  add_shape: z.strictObject({
    frameId: nodeId,
    shape: z.enum(["rect", "ellipse", "line"]),
    x: framePx,
    y: framePx,
    width: frameSize,
    height: frameSize,
    style: StylePatchSchema.optional(),
  }),
  /** Many shapes and texts in one frame in one call (one transaction, all or nothing). Same rules as add_shape / add_text. */
  add_elements: z.strictObject({
    frameId: nodeId,
    elements: z
      .array(
        z.discriminatedUnion("type", [
          z.strictObject({
            type: z.literal("shape"),
            shape: z.enum(["rect", "ellipse", "line"]),
            x: framePx,
            y: framePx,
            width: frameSize,
            height: frameSize,
            style: StylePatchSchema.optional(),
          }),
          z.strictObject({
            type: z.literal("text"),
            text: z.string().min(1).max(TEXT_NODE_MAX),
            x: framePx.optional(),
            y: framePx.optional(),
            width: frameSize.optional(),
            style: StylePatchSchema.optional(),
          }),
        ]),
      )
      .min(1)
      .max(ADD_ELEMENTS_MAX)
      .superRefine((elements, issue) => {
        const chars = addElementsTextChars(elements);
        if (chars > ADD_ELEMENTS_TEXT_MAX) issue.addIssue({ code: "custom", message: addElementsTextMessage(chars) });
      }),
  }),
  reorder_layers: z.strictObject({
    nodeId,
    where: z.enum(["front", "back", "above", "below"]),
    siblingId: nodeId.optional(),
  }).refine(({ where, siblingId }) => (where === "above" || where === "below") === (siblingId !== undefined), {
    message: "give siblingId for above or below only",
  }),
  /** Patch style keys on nodes (each key must be valid for the node's type). */
  set_style: z.strictObject({ nodeIds: z.array(nodeId).min(1).max(100), style: StylePatchSchema }),
  /** Recolour a frame from hex swatches or a palette item: background, text and shape fills by role. */
  apply_palette: z.strictObject({
    frameId: nodeId,
    swatches: z.array(HexSchema).min(1).max(12).optional(),
    paletteItemId: itemId.optional(),
    addSwatches: z.boolean().optional(),
  }),
  /** Arrange a frame's children. */
  layout_frame: z.strictObject({
    frameId: nodeId,
    layout: z.enum(["stack-vertical", "stack-horizontal", "grid", "center", "background-cover"]),
    gap: z.number().min(0).max(1000).optional(),
    padding: z.number().min(0).max(2000).optional(),
    nodeIds: z.array(nodeId).max(100).optional(),
  }),
} as const;

/** Tools of this area not built yet: hidden from every run (AGENT_TOOLS_PENDING). Maker-A empties it. */
export const CANVAS_MAKER_PENDING: readonly (keyof typeof CANVAS_MAKER_TOOL_INPUTS)[] = [];

/** GET /api/fonts: library font-family items with a local file the canvas and export can load. */
export const FontFaceSchema = z.object({
  itemId: z.string(),
  family: z.string(),
  /** Served under /media/library/... (woff2/woff/ttf/otf). */
  url: z.string(),
  weight: z.string(),
  style: z.enum(["normal", "italic"]),
});
export const FontsResponseSchema = z.object({ fonts: z.array(FontFaceSchema) });
export type FontFace = z.infer<typeof FontFaceSchema>;
