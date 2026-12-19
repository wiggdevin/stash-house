import { frameChildren, getFrame } from "@stash/doc";
import { MARK_LAYER_LIMIT, type ChatRequest, type FrameNode } from "@stash/schema";
import type { Doc } from "yjs";
import { frameLocalBox } from "@/maker/node-css";

export type PointMark = NonNullable<ChatRequest["mark"]>;
type BoxMark = Extract<PointMark, { kind: "box" }>;
export type MarkBox = Pick<BoxMark, "x" | "y" | "w" | "h">;

export const canPoint = (frame: FrameNode | null | undefined): frame is FrameNode =>
  !!frame && frame.visible !== false && (frame.makeType === "ad" || frame.makeType === "motion");

const liveChildren = (doc: Doc, frameId: string) =>
  frameChildren(doc, frameId).reverse().filter((n) => !n.locked && n.visible !== false && n.opacity !== 0);

export function pointAt(doc: Doc, frame: FrameNode, x: number, y: number): Exclude<PointMark, BoxMark> | null {
  const { id: frameId, width, height } = frame;
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  const hit = liveChildren(doc, frameId).find((n) => {
    const b = frameLocalBox(frame, n), dx = x - b.left - b.width / 2, dy = y - b.top - b.height / 2, a = (n.angle * Math.PI) / 180;
    const u = ((dx * Math.cos(a) + dy * Math.sin(a)) * 2) / b.width, v = ((dy * Math.cos(a) - dx * Math.sin(a)) * 2) / b.height;
    return n.type === "shape" && n.shape === "ellipse" ? u * u + v * v <= 1 : Math.abs(u) <= 1 && Math.abs(v) <= 1;
  });
  return { frameId, width, height, x, y, ...(hit && { layerId: hit.id }) };
}

export const markLabel = (mark: PointMark | MarkBox) => `${mark.x}, ${mark.y}${"w" in mark ? ` · ${mark.w} × ${mark.h}` : ""}`;

export function boxAt(doc: Doc, frame: FrameNode, { x, y, w, h }: MarkBox): BoxMark | null {
  const { id: frameId, width, height } = frame;
  if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height) return null;
  const layerIds: string[] = [];
  for (const n of liveChildren(doc, frameId)) {
    const b = frameLocalBox(frame, n), dx = 2 * (x - b.left) + w - b.width, dy = 2 * (y - b.top) + h - b.height;
    const a = (n.angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a), ac = Math.abs(c), as = Math.abs(s);
    if (Math.abs(dx) >= w + b.width * ac + b.height * as || Math.abs(dy) >= h + b.width * as + b.height * ac ||
        Math.abs(dx * c + dy * s) >= b.width + w * ac + h * as || Math.abs(dy * c - dx * s) >= b.height + w * as + h * ac) continue;
    if (layerIds.push(n.id) === MARK_LAYER_LIMIT) break;
  }
  return { kind: "box", frameId, width, height, x, y, w, h, layerIds };
}

export function pointProblem(doc: Doc, selected: readonly string[], mark: PointMark): string | null {
  const frame = getFrame(doc, mark.frameId), name = mark.kind === "box" ? "box" : "point";
  if (!canPoint(frame)) return `The marked frame is missing or hidden. Remove the ${name} to continue.`;
  if (selected.length !== 1 || selected[0] !== frame.id) return `Select the marked frame again or remove the ${name}.`;
  if (frame.width !== mark.width || frame.height !== mark.height) return `The frame changed size. Remove the ${name} and try again.`;
  if (mark.kind === "box") {
    const current = boxAt(doc, frame, mark);
    if (!current) return "The box must be inside the frame and at least 1 × 1 px.";
    return current.layerIds.length !== mark.layerIds.length || current.layerIds.some((id, i) => id !== mark.layerIds[i])
      ? "Layers in this box changed. Remove the box and try again." : null;
  }
  const current = pointAt(doc, frame, mark.x, mark.y);
  return !current ? "The point is outside the frame." : current.layerId !== mark.layerId ? "The layer at this point changed. Remove the point and try again." : null;
}
