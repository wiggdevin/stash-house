import { z } from "zod";
import { GenErrorCodeSchema, GenJobStatusSchema } from "./generation";
import { CanvasDisplaySchema, ItemKindSchema, type CanvasRepresentation, type ItemKind } from "./kinds";
import { SwatchSchema } from "./primitives";
import { referenceKeys } from "./reference";

/**
 * Bounds of a detached part's canvas-owned copy (`embedded`). Above the library's largest (2026-12-11: 106 swatches,
 * a 77,721-character prompt, 166-character swatch fields) with room to grow, and far below the sync message cap.
 */
export const PART_SNAPSHOT_SWATCHES_MAX = 512;
export const PART_SNAPSHOT_TEXT_MAX = 200_000;
/** Each swatch's name, role and usage. */
const SNAPSHOT_FIELD_MAX = 1_000;

/**
 * The canvas-owned copy a detached palette or prompt keeps in its node's `embedded` key (canvas audit W07; C2 review
 * WARN 5): `{palette: Swatch[]}` or `{prompt: string}`, bounded, no other keys. Checked when a detach or an update writes
 * or changes it. The node schema keeps `embedded` open, so a document that already holds another shape still loads and
 * its node can still be moved.
 */
export const PartSnapshotSchema = z.union([
  z
    .object({
      palette: z
        .array(
          SwatchSchema.extend({
            name: z.string().max(SNAPSHOT_FIELD_MAX),
            role: z.string().max(SNAPSHOT_FIELD_MAX).nullable(),
            usage: z.string().max(SNAPSHOT_FIELD_MAX).nullable(),
          }).strict(),
        )
        .min(1)
        .max(PART_SNAPSHOT_SWATCHES_MAX),
    })
    .strict(),
  z.object({ prompt: z.string().max(PART_SNAPSHOT_TEXT_MAX).refine((t) => t.trim().length > 0, "prompt is empty") }).strict(),
]);
export type PartSnapshot = z.infer<typeof PartSnapshotSchema>;

/**
 * Canvas node that points at a library item. Stored in the Yjs `artboards` map of a canvas doc
 * (docs/research/CANVAS-MODEL.md 4.1), so every ported Morphic op (move, bounds, lock, delete,
 * duplicate, reorder, paste, sections, undo) works unchanged.
 *
 * Per-node presentation settings are FLAT top-level keys named `view<Name>` (viewTrimIn,
 * viewSampleText, ...): nested objects are replaced whole and two peers would overwrite each other.
 */
export const CanvasItemNodeSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal("item"),
    name: z.string(),
    orderIndex: z.string().min(1),
    parentId: z.string().nullable(),
    /** Node centre in world units (Morphic convention). */
    left: z.number(),
    top: z.number(),
    width: z.number().positive(),
    height: z.number().positive(),
    scaleX: z.number(),
    scaleY: z.number(),
    angle: z.number(),
    visible: z.boolean(),
    locked: z.boolean(),
    /** Stable library id. Never named `assetId` (renewSubdocs renames that field on copy). */
    itemId: z.string().min(1),
    itemKind: ItemKindSchema,
    part: z.string().nullable(),
    display: CanvasDisplaySchema,
    /** Draw-before-load cache; the node draws from this with a "missing" badge if the item is gone. */
    cache: z.object({
      title: z.string(),
      cover: z.string().nullable(),
      width: z.number().positive(),
      height: z.number().positive(),
      colors: z.array(z.string()).optional(),
    }),
    subdocGuid: z.string().nullable().optional(),
    embedded: z.record(z.string(), z.unknown()).nullable().optional(),
    detachedFrom: z.string().nullable().optional(),
    /**
     * Agent layer (flat keys, written only through @stash/doc agent-ops): `createdBy` is the op origin that placed the
     * node (`agent:<name>` for agent nodes; absent on older nodes). An agent may remove only nodes it created.
     */
    createdBy: z.string().nullable().optional(),
    /**
     * Generation placeholder: `genJobId` + `genStatus` while a job runs; the node already carries the job's
     * pre-allocated `itemId` (kind image), so on success the server clears these keys and the node is the result in place.
     */
    genJobId: z.string().nullable().optional(),
    genStatus: GenJobStatusSchema.nullable().optional(),
    genError: GenErrorCodeSchema.nullable().optional(),
    /**
     * Reference note and role (2026-12-12): what this placement is for, pinned to it. Flat optional keys; a cleared key
     * is deleted. Written only by `setReference` (@stash/doc). A frame layer carries the same keys (LayerNodeSchema).
     */
    ...referenceKeys,
  })
  .catchall(z.unknown());
export type CanvasItemNode = z.infer<typeof CanvasItemNodeSchema>;

export const VIEW_KEY_PATTERN = /^view[A-Z][A-Za-z0-9]*$/;

export interface CanvasKindSpec {
  defaultDisplay: "card" | "sheet";
  explodable: boolean;
  /** Parts a builder may detach into `embedded` or a subdoc. */
  detachable: readonly string[];
  /** Allowed flat view keys for this kind. */
  viewKeys: readonly string[];
}

/** Per-kind canvas rules (CANVAS-MODEL.md 4.4). Builder C implements them; builder B renders them. */
export const CANVAS_SPEC: Record<ItemKind, CanvasKindSpec> = {
  image: { defaultDisplay: "card", explodable: false, detachable: [], viewKeys: ["viewCrop"] },
  video: {
    defaultDisplay: "card",
    explodable: false,
    detachable: [],
    viewKeys: ["viewTrimIn", "viewTrimOut", "viewLoop", "viewMuted", "viewPosterTime"],
  },
  gif: { defaultDisplay: "card", explodable: false, detachable: [], viewKeys: [] },
  link: { defaultDisplay: "card", explodable: false, detachable: [], viewKeys: ["viewTitle", "viewNote"] },
  "font-family": {
    defaultDisplay: "card",
    explodable: false,
    detachable: [],
    viewKeys: ["viewSampleText", "viewFontSize", "viewFontWeight", "viewFontStyle", "viewAxes"],
  },
  "design-kit": {
    defaultDisplay: "card",
    explodable: true,
    detachable: ["palette", "prompt"],
    viewKeys: [],
  },
  motion: {
    defaultDisplay: "card",
    explodable: false,
    detachable: ["prompt"],
    viewKeys: ["viewTrimIn", "viewTrimOut", "viewLoop", "viewMuted", "viewPosterTime"],
  },
  recipe: { defaultDisplay: "card", explodable: false, detachable: ["body"], viewKeys: ["viewStep"] },
  "editing-tactic": { defaultDisplay: "card", explodable: false, detachable: ["body"], viewKeys: [] },
  prompt: { defaultDisplay: "card", explodable: false, detachable: ["text"], viewKeys: [] },
  palette: { defaultDisplay: "card", explodable: false, detachable: ["swatches"], viewKeys: [] },
  "brand-guideline": { defaultDisplay: "card", explodable: true, detachable: ["palette"], viewKeys: ["viewPage"] },
  "site-template": {
    defaultDisplay: "card",
    explodable: true,
    detachable: ["palette", "prompt"],
    viewKeys: ["viewPage", "viewScroll"],
  },
};

/** Longest card edge in world units at placement. */
export const CARD_MAX_EDGE = 320;

/** Fit a media size into the card box, keeping aspect. Falls back to a 4:5 card. */
export function cardSize(width: number | null, height: number | null): { cardWidth: number; cardHeight: number } {
  if (!width || !height) return { cardWidth: 256, cardHeight: CARD_MAX_EDGE };
  const scale = CARD_MAX_EDGE / Math.max(width, height);
  return {
    cardWidth: Math.max(1, Math.round(width * scale)),
    cardHeight: Math.max(1, Math.round(height * scale)),
  };
}

export function canvasRepresentation(
  kind: ItemKind,
  size: { width: number | null; height: number | null },
  parts: string[],
): CanvasRepresentation {
  const spec = CANVAS_SPEC[kind];
  return {
    defaultDisplay: spec.defaultDisplay,
    ...cardSize(size.width, size.height),
    explodable: spec.explodable && parts.length > 0,
    parts,
  };
}

/** Largest absolute world coordinate or size a canvas node may have (audit 2026-12-08). Far past any real canvas. */
export const WORLD_LIMIT = 1e7;
const worldCoord = z.number().min(-WORLD_LIMIT).max(WORLD_LIMIT);
const worldSize = z.number().positive().max(WORLD_LIMIT);
/** Bounds every placed node (item or section) must keep. Checked on peer updates by the sync server. */
export const PlacedBoundsSchema = z
  .object({
    left: worldCoord,
    top: worldCoord,
    width: worldSize,
    height: worldSize,
    scaleX: z.number().min(-1e4).max(1e4),
    scaleY: z.number().min(-1e4).max(1e4),
    angle: z.number(),
  })
  .catchall(z.unknown());

/**
 * A section (a group) entry in the `sections` map. Sections do not nest: `parentId` is always null (the sync gate refuses
 * another value). The name cap (GROUP_NAME_MAX) is checked by the ops and by the sync gate when a name changes, so a
 * legacy section with a longer name still loads and moves.
 */
export const CanvasSectionSchema = z
  .object({
    id: z.string().min(1),
    type: z.literal("section"),
    name: z.string(),
    orderIndex: z.string().min(1),
    parentId: z.string().nullable(),
    visible: z.boolean(),
    locked: z.boolean(),
    autoFitEnabled: z.boolean().optional(),
  })
  .catchall(z.unknown());
