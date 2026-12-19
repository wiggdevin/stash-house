import { z } from "zod";
import { GenErrorCodeSchema, GenJobStatusSchema } from "./generation";
import { CanvasDisplaySchema, ItemKindSchema, type CanvasRepresentation, type ItemKind } from "./kinds";
import { SwatchSchema } from "./primitives";
import { referenceKeys } from "./reference";

export const PART_SNAPSHOT_SWATCHES_MAX = 512;
export const PART_SNAPSHOT_TEXT_MAX = 200_000;
const SNAPSHOT_FIELD_MAX = 1_000;

export const PartSnapshotSchema = z.union([
  z.strictObject({
    palette: z.array(SwatchSchema.extend({
      name: z.string().max(SNAPSHOT_FIELD_MAX), role: z.string().max(SNAPSHOT_FIELD_MAX).nullable(), usage: z.string().max(SNAPSHOT_FIELD_MAX).nullable(),
    }).strict()).min(1).max(PART_SNAPSHOT_SWATCHES_MAX),
  }),
  z.strictObject({ prompt: z.string().max(PART_SNAPSHOT_TEXT_MAX).refine((t) => t.trim().length > 0, "prompt is empty") }),
]);

export const CanvasItemNodeSchema = z.object({
  id: z.string().min(1), type: z.literal("item"), name: z.string(), orderIndex: z.string().min(1), parentId: z.string().nullable(),
  left: z.number(), top: z.number(), width: z.number().positive(), height: z.number().positive(),
  scaleX: z.number(), scaleY: z.number(), angle: z.number(), visible: z.boolean(), locked: z.boolean(),
  itemId: z.string().min(1), itemKind: ItemKindSchema, part: z.string().nullable(), display: CanvasDisplaySchema,
  cache: z.object({ title: z.string(), cover: z.string().nullable(), width: z.number().positive(), height: z.number().positive(), colors: z.array(z.string()).optional() }),
  subdocGuid: z.string().nullable().optional(), embedded: z.record(z.string(), z.unknown()).nullable().optional(),
  detachedFrom: z.string().nullable().optional(), createdBy: z.string().nullable().optional(),
  genJobId: z.string().nullable().optional(), genStatus: GenJobStatusSchema.nullable().optional(),
  genError: GenErrorCodeSchema.nullable().optional(), ...referenceKeys,
}).catchall(z.unknown());
export type CanvasItemNode = z.infer<typeof CanvasItemNodeSchema>;

export const VIEW_KEY_PATTERN = /^view[A-Z][A-Za-z0-9]*$/;
export interface CanvasKindSpec {
  defaultDisplay: "card" | "sheet";
  explodable: boolean;
  detachable: readonly string[];
  viewKeys: readonly string[];
}

const videoKeys = ["viewTrimIn", "viewTrimOut", "viewLoop", "viewMuted", "viewPosterTime"] as const;
const spec = (explodable: boolean, detachable: readonly string[], viewKeys: readonly string[]): CanvasKindSpec =>
  ({ defaultDisplay: "card", explodable, detachable, viewKeys });

export const CANVAS_SPEC: Record<ItemKind, CanvasKindSpec> = {
  image: spec(false, [], ["viewCrop"]),
  video: spec(false, [], videoKeys),
  gif: spec(false, [], []),
  link: spec(false, [], ["viewTitle", "viewNote"]),
  "font-family": spec(false, [], ["viewSampleText", "viewFontSize", "viewFontWeight", "viewFontStyle", "viewAxes"]),
  "design-kit": spec(true, ["palette", "prompt"], []),
  motion: spec(false, ["prompt"], videoKeys),
  recipe: spec(false, ["body"], ["viewStep"]),
  "editing-tactic": spec(false, ["body"], []),
  prompt: spec(false, ["text"], []),
  palette: spec(false, ["swatches"], []),
  "brand-guideline": spec(true, ["palette"], ["viewPage"]),
  "site-template": spec(true, ["palette", "prompt"], ["viewPage", "viewScroll"]),
};

export const CARD_MAX_EDGE = 320;
export function cardSize(width: number | null, height: number | null): { cardWidth: number; cardHeight: number } {
  if (!width || !height) return { cardWidth: 256, cardHeight: CARD_MAX_EDGE };
  const scale = CARD_MAX_EDGE / Math.max(width, height);
  return { cardWidth: Math.max(1, Math.round(width * scale)), cardHeight: Math.max(1, Math.round(height * scale)) };
}

export function canvasRepresentation(kind: ItemKind, size: { width: number | null; height: number | null }, parts: string[]): CanvasRepresentation {
  const s = CANVAS_SPEC[kind];
  return { defaultDisplay: s.defaultDisplay, ...cardSize(size.width, size.height), explodable: s.explodable && parts.length > 0, parts };
}

export const WORLD_LIMIT = 1e7;
const worldCoord = z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT);
const worldSize = z.number().positive().max(WORLD_LIMIT);
export const PlacedBoundsSchema = z.object({
  left: worldCoord, top: worldCoord, width: worldSize, height: worldSize,
  scaleX: z.number().min(-1e4).max(1e4), scaleY: z.number().min(-1e4).max(1e4), angle: z.number(),
}).catchall(z.unknown());

export const CanvasSectionSchema = z.object({
  id: z.string().min(1), type: z.literal("section"), name: z.string(), orderIndex: z.string().min(1),
  parentId: z.string().nullable(), visible: z.boolean(), locked: z.boolean(), autoFitEnabled: z.boolean().optional(),
}).catchall(z.unknown());
