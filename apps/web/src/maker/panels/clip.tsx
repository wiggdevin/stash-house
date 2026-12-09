"use client";
/** Side panel for a clip frame (owner: Maker-E): timeline, preview, text, recipes and the MP4 render. See maker/clip/ClipPanel.tsx. */
import { ClipPanel } from "../clip/ClipPanel";
import type { MakerPanel } from "../types";

export const Panel: MakerPanel | null = function ClipMakerPanel({ canvasId, doc, frame }) {
  return <ClipPanel canvasId={canvasId} doc={doc} frame={frame} />;
};
