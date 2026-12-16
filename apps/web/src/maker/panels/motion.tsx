"use client";
/** Side panel for a motion frame (owner: M1): transport, presets, timing rows and the MP4 render. See maker/motion/MotionPanel.tsx. */
import { MotionPanel } from "../motion/MotionPanel";
import type { MakerPanel } from "../types";

export const Panel: MakerPanel | null = function MotionMakerPanel({ canvasId, doc, frame, selectedNodeIds }) {
  // Keyed by frame: another frame gets a fresh panel, not the last one's error, poster, preset and status (audit 2026-12-15).
  return <MotionPanel key={frame.id} canvasId={canvasId} doc={doc} frame={frame} selectedNodeIds={selectedNodeIds} />;
};
