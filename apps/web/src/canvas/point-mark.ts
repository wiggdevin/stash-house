import { frameChildren, getFrame } from "@stash/doc";
import { MARK_LAYER_LIMIT, type ChatRequest, type FrameNode } from "@stash/schema";
import type { Doc } from "yjs";
import { frameLocalBox } from "@/maker/node-css";

export type PointMark = NonNullable<ChatRequest["mark"]>;
type BoxMark = Extract<PointMark, { kind: "box" }>;
export type MarkBox = Pick<BoxMark, "x" | "y" | "w" | "h">;

export function canPoint(frame: FrameNode | null | undefined): frame is FrameNode {
  return !!frame && frame.visible !== false && (frame.makeType === "ad" || frame.makeType === "motion");
}

/** Same back-to-front layer boxes as the resting frame. This is a layer hint, not glyph detection. */
export function pointAt(doc: Doc, frame: FrameNode, x: number, y: number): Exclude<PointMark, BoxMark> | null {
  const { id: frameId, width, height } = frame;
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  const hit = frameChildren(doc, frameId).reverse().find(n => {
    if (n.locked || n.visible === false || n.opacity === 0) return false;
    const box = frameLocalBox(frame, n);
    const dx = x - box.left - box.width / 2, dy = y - box.top - box.height / 2;
    const a = n.angle * Math.PI / 180;
    const u = (dx * Math.cos(a) + dy * Math.sin(a)) * 2 / box.width;
    const v = (dy * Math.cos(a) - dx * Math.sin(a)) * 2 / box.height;
    return n.type === "shape" && n.shape === "ellipse" ? u * u + v * v <= 1 : Math.abs(u) <= 1 && Math.abs(v) <= 1;
  });
  return { frameId, width, height, x, y, ...(hit && { layerId: hit.id }) };
}

export function markLabel(mark: PointMark | MarkBox) {
  return `${mark.x}, ${mark.y}` + ("w" in mark ? ` · ${mark.w} × ${mark.h}` : "");
}

export function boxAt(doc: Doc, frame: FrameNode, box: MarkBox): BoxMark | null {
  const { x, y, w, h } = box;
  const { id: frameId, width, height } = frame;
  if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height) return null;
  const layerIds: string[] = [];
  for (const n of frameChildren(doc, frameId).reverse()) {
    if (n.locked || n.visible === false || n.opacity === 0) continue;
    const b = frameLocalBox(frame, n);
    // Positive overlap on both rectangles' axes, including a rotated child's own axes.
    const dx = 2 * (x - b.left) + w - b.width, dy = 2 * (y - b.top) + h - b.height;
    const a = n.angle * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    if (Math.abs(dx) >= w + b.width * Math.abs(c) + b.height * Math.abs(s) ||
        Math.abs(dy) >= h + b.width * Math.abs(s) + b.height * Math.abs(c) ||
        Math.abs(dx * c + dy * s) >= b.width + w * Math.abs(c) + h * Math.abs(s) ||
        Math.abs(dy * c - dx * s) >= b.height + w * Math.abs(s) + h * Math.abs(c)) continue;
    layerIds.push(n.id);
    if (layerIds.length === MARK_LAYER_LIMIT) break;
  }
  return { kind: "box", frameId, width, height, x, y, w, h, layerIds };
}

export function pointProblem(doc: Doc, selected: readonly string[], mark: PointMark): string | null {
  const frame = getFrame(doc, mark.frameId);
  const name = mark.kind === "box" ? "box" : "point";
  if (!canPoint(frame)) return `The marked frame is missing or hidden. Remove the ${name} to continue.`;
  if (selected.length !== 1 || selected[0] !== frame.id) return `Select the marked frame again or remove the ${name}.`;
  if (frame.width !== mark.width || frame.height !== mark.height) return `The frame changed size. Remove the ${name} and try again.`;
  if (mark.kind === "box") {
    const current = boxAt(doc, frame, mark);
    if (!current) return "The box must be inside the frame and at least 1 × 1 px.";
    if (current.layerIds.length !== mark.layerIds.length || current.layerIds.some((id, i) => id !== mark.layerIds[i]))
      return "Layers in this box changed. Remove the box and try again.";
    return null;
  }
  const current = pointAt(doc, frame, mark.x, mark.y);
  if (!current) return "The point is outside the frame.";
  if (current.layerId !== mark.layerId) return "The layer at this point changed. Remove the point and try again.";
  return null;
}
