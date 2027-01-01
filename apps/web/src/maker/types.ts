import type { FrameNode, NativeNode } from "@stash/schema";
import type { ComponentType, PointerEvent as ReactPointerEvent } from "react";
import type * as Y from "yjs";

export type MakerPanelProps = {
  canvasId: string; doc: Y.Doc; frame: FrameNode; selectedNodeIds: string[];
  focusNodes?: (ids: readonly string[]) => void;
};
export type MakerPanel = ComponentType<MakerPanelProps>;

export type MakerOverlayProps = {
  canvasId: string; doc: Y.Doc; frames: readonly FrameNode[]; childrenOf: ReadonlyMap<string, NativeNode[]>;
  selected: ReadonlySet<string>; zoom: number;
  view?: { left: number; top: number; right: number; bottom: number };
  select?: (ids: string[]) => void; undo?: Y.UndoManager | null;
  onNodeDown?: (e: ReactPointerEvent, id: string) => void;
};
export type MakerOverlay = ComponentType<MakerOverlayProps>;
export type MakerActResult = { ok: true; status: string } | { ok: false; reason: string };
