"use client";
import { MotionPanel } from "../motion/MotionPanel";
import type { MakerPanel } from "../types";

export const Panel: MakerPanel | null = ({ canvasId, doc, frame, selectedNodeIds }) => <MotionPanel key={frame.id} canvasId={canvasId} doc={doc} frame={frame} selectedNodeIds={selectedNodeIds} />;
