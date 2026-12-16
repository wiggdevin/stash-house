/**
 * The item-kind renderer contract. Owner: integrator. Builder B implements one KindRenderer per kind in
 * src/kinds/; builder A (grid, detail page) and builder C (canvas) only consume KIND_RENDERERS.
 */
import type { ComponentType } from "react";
import type { CanvasItemNode, ItemKind, ItemOfKind, ItemSummary, StashItem } from "@stash/schema";

/** Tile overlay size from column width (<230 small, <375 medium, else large), as on Savee. */
export type TileSize = "small" | "medium" | "large";

export interface CardProps {
  summary: ItemSummary;
  size: TileSize;
  /** Autoplay limits apply (PRIOR-SAVEE): only the visible tile may play. */
  inView: boolean;
}

export interface DetailProps<K extends ItemKind = ItemKind> {
  item: ItemOfKind<K>;
  /** Select a sub-part (e.g. "palette", "assets[3]"). */
  part?: string | null;
  onPartChange?: (part: string | null) => void;
}

export interface SheetProps<K extends ItemKind = ItemKind> {
  item: ItemOfKind<K>;
  node: CanvasItemNode;
  /** Zoom-adjusted px width of the node on screen (for level of detail). */
  screenWidth: number;
  /** Write flat view* keys through the canvas op (never Y.Doc directly). False when the canvas refused the write. */
  onViewChange: (view: Record<`view${string}`, unknown>) => boolean | void;
}

export interface KindRenderer<K extends ItemKind = ItemKind> {
  kind: K;
  /** Short human label ("Font family"). */
  label: string;
  /** Grid tile. Renders from the summary only (no packet fetch). */
  Card: ComponentType<CardProps>;
  /** Item page / modal body. */
  Detail: ComponentType<DetailProps<K>>;
  /** Canvas "sheet" display (open card on the canvas). */
  Sheet: ComponentType<SheetProps<K>>;
}

export type KindRegistry = { [K in ItemKind]: KindRenderer<K> };

export type { StashItem };
