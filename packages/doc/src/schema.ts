import type { CanvasItemNode } from "@stash/schema";

export const ROOT_MAPS = ["meta", "artboards", "sections"] as const;
export interface Placed {
  id: string;
  name: string;
  orderIndex: string;
  parentId: string | null;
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
export type ItemNode = CanvasItemNode & { parts?: string[] };
export const BEHAVIOUR = {
  sectionSize: { width: 6000, height: 5000 },
  duplicateOffset: 50,
  explodeGap: 24,
  minNodeEdge: 16,
} as const;
