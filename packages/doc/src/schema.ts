// Canvas document schema for Stash. Ported from morphic-studio-clone/packages/doc/src/schema.ts (Placed, Section,
// BEHAVIOUR) and trimmed: no generation params, tasks, layers, tracks, screenplay or Morphic colours.
// Every entity is a Y.Map inside a root Y.Map keyed by id; field values are plain JSON.
import type { CanvasItemNode } from "@stash/schema";

/** Root maps of a canvas doc. Item nodes live in `artboards` (CANVAS-MODEL.md 4.1); `sections` are frames. */
export const ROOT_MAPS = ["meta", "artboards", "sections"] as const;
export type RootMap = (typeof ROOT_MAPS)[number];

export interface Placed {
  id: string;
  name: string;
  /** Fractional index ("a0", "a1", "a0V"). Artboards and sections share one sequence. */
  orderIndex: string;
  /** Section id, or the source item node for an exploded part; null at the canvas root. */
  parentId: string | null;
  /** World units, centre of the node. */
  left: number;
  top: number;
  width: number;
  height: number;
  scaleX: number;
  scaleY: number;
  angle: number;
  visible: boolean;
  locked: boolean;
}

export interface Section extends Placed {
  type: "section";
  sectionType: "default";
  autoFitEnabled: boolean;
}

export type ItemNode = CanvasItemNode & {
  /** Part names of the item (from StashItem.canvas.parts), stored so explode works without a library read. */
  parts?: string[];
};

export const BEHAVIOUR = {
  sectionSize: { width: 6000, height: 5000 },
  duplicateOffset: 50,
  /** Gap between exploded parts, world units. */
  explodeGap: 24,
  /** Smallest node edge after a resize, world units. */
  minNodeEdge: 16,
} as const;
