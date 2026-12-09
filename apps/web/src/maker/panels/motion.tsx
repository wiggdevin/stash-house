"use client";
/** Side panel for a motion frame (owner: M1): transport, presets, timing rows and the MP4 render. See maker/motion/MotionPanel.tsx. */
import { MotionPanel } from "../motion/MotionPanel";
import type { MakerPanel } from "../types";

export const Panel: MakerPanel | null = function MotionMakerPanel({ canvasId, doc, frame, selectedNodeIds }) {
  return <MotionPanel canvasId={canvasId} doc={doc} frame={frame} selectedNodeIds={selectedNodeIds} />;
};
