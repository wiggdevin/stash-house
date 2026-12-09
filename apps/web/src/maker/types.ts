import type { FrameNode, NativeNode } from "@stash/schema";
import type { ComponentType } from "react";
import type * as Y from "yjs";

/** What every maker panel receives. Writes go through @stash/doc maker ops with origin `local-user`. */
export type MakerPanelProps = {
  canvasId: string;
  doc: Y.Doc;
  frame: FrameNode;
  selectedNodeIds: string[];
  /** Selects these nodes and fits the view to them (CanvasHost's focusNodes); absent outside a canvas host. */
  focusNodes?: (ids: readonly string[]) => void;
};
export type MakerPanel = ComponentType<MakerPanelProps>;

/**
 * What a canvas overlay receives (MAKER_OVERLAYS): it renders in world space above the frames, so 1 unit = 1 world px
 * and chrome divides by `zoom` to keep a screen size. Read-only view props; writes go through @stash/doc ops.
 */
export type MakerOverlayProps = {
  canvasId: string;
  doc: Y.Doc;
  frames: readonly FrameNode[];
  childrenOf: ReadonlyMap<string, NativeNode[]>;
  selected: ReadonlySet<string>;
  zoom: number;
  /** The world rect on screen; an overlay draws status only for frames in it (absent: everything is in view). */
  view?: { left: number; top: number; right: number; bottom: number };
  /** Selects these canvas nodes (CanvasHost's selection). A view drawn beside a frame selects the frame with it. */
  select?: (ids: string[]) => void;
  /** The canvas's undo manager (CanvasHost): an overlay command that writes is one undo step (`beginGesture`). */
  undo?: Y.UndoManager | null;
};
export type MakerOverlay = ComponentType<MakerOverlayProps>;

/** What a wave-3 panel intent handler answers (like CampaignActResult): a status line, or why nothing changed. */
export type MakerActResult = { ok: true; status: string } | { ok: false; reason: string };
