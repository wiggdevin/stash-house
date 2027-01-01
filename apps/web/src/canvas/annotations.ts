import {
  CANVAS_ANNOTATIONS_MAX,
  MARK_LAYER_LIMIT,
  cardLabel,
  type CanvasAnnotation,
  type CanvasCardNode,
  type CanvasItemNode,
  type FrameNode,
} from "@stash/schema";
import type { Doc } from "yjs";
import { boxAt, pointAt } from "./point-mark";
import { boxOf, type Box } from "./resize";
import { scaledSize } from "./utils";

export { CANVAS_ANNOTATIONS_MAX };
export const CANVAS_NOTE_MAX = 1000;

export type CanvasRegionDraft =
  | { kind: "point"; x: number; y: number }
  | { kind: "box"; x: number; y: number; w: number; h: number };

export interface CanvasNote {
  id: string;
  rev: number;
  kind: "point" | "box";
  world: { x: number; y: number; w?: number; h?: number };
  frameId?: string;
  frameName?: string;
  makeType?: string;
  makeId?: string;
  local?: { x: number; y: number; w?: number; h?: number; frameWidth: number; frameHeight: number };
  nodeIds?: string[];
  layerIds?: string[];
  targetLabel: string;
  note: string;
}

function scaledBoxOf(n: { left: number; top: number; width: number; height: number; scaleX?: number; scaleY?: number }): Box {
  const { w, h } = scaledSize(n);
  return { x: n.left - w / 2, y: n.top - h / 2, w, h };
}

const MAKE_TYPE_LABELS: Record<string, string> = {
  site: "Site",
  motion: "Motion",
  storyboard: "Storyboard",
  "brand-kit": "Brand kit",
  "app-screen": "App screen",
  board: "Board",
  clip: "Clip",
  ad: "Ad",
};

function intersects(a: Box, b: Box): number {
  const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

function containsPoint(b: Box, x: number, y: number): boolean {
  return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
}

export function resolveCanvasAnnotation(
  doc: Doc | null,
  draft: CanvasRegionDraft,
  frames: readonly FrameNode[],
  items: readonly CanvasItemNode[],
  cards: readonly CanvasCardNode[],
): Omit<CanvasNote, "id" | "rev" | "note"> {
  const areaBox: Box = draft.kind === "box"
    ? { x: draft.x, y: draft.y, w: Math.max(1, draft.w), h: Math.max(1, draft.h) }
    : { x: draft.x, y: draft.y, w: 1, h: 1 };
  const cx = draft.kind === "box" ? draft.x + draft.w / 2 : draft.x;
  const cy = draft.kind === "box" ? draft.y + draft.h / 2 : draft.y;

  // Pick the frame that owns this region: prefer the topmost frame containing the center, else greatest overlap.
  let bestFrame: FrameNode | null = null;
  let bestScore = 0;
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!;
    if (f.visible === false) continue;
    const fb = boxOf(f);
    const hit = draft.kind === "point" ? (containsPoint(fb, cx, cy) ? 1 : 0) : intersects(areaBox, fb);
    if (!hit) continue;
    const centerBonus = containsPoint(fb, cx, cy) ? 1e12 : 0;
    const score = centerBonus + hit;
    if (score > bestScore) {
      bestScore = score;
      bestFrame = f;
    }
  }

  let local: CanvasNote["local"];
  let layerIds: string[] | undefined;
  if (bestFrame) {
    const fb = boxOf(bestFrame);
    const fw = Math.max(1, Math.round(bestFrame.width));
    const fh = Math.max(1, Math.round(bestFrame.height));
    if (draft.kind === "box") {
      const lx1 = Math.max(0, Math.min(fw - 1, Math.round(draft.x - fb.x)));
      const ly1 = Math.max(0, Math.min(fh - 1, Math.round(draft.y - fb.y)));
      const lx2 = Math.max(lx1 + 1, Math.min(fw, Math.round(draft.x + draft.w - fb.x)));
      const ly2 = Math.max(ly1 + 1, Math.min(fh, Math.round(draft.y + draft.h - fb.y)));
      const lw = Math.max(1, lx2 - lx1);
      const lh = Math.max(1, ly2 - ly1);
      local = { x: lx1, y: ly1, w: lw, h: lh, frameWidth: fw, frameHeight: fh };
      if (doc) {
        const hit = boxAt(doc, bestFrame, { x: lx1, y: ly1, w: lw, h: lh });
        if (hit?.layerIds.length) layerIds = hit.layerIds;
      }
    } else {
      const lx = Math.max(0, Math.min(fw - 1, Math.round(draft.x - fb.x)));
      const ly = Math.max(0, Math.min(fh - 1, Math.round(draft.y - fb.y)));
      local = { x: lx, y: ly, frameWidth: fw, frameHeight: fh };
      if (doc) {
        const hit = pointAt(doc, bestFrame, lx, ly);
        if (hit?.layerId) layerIds = [hit.layerId];
      }
    }
  }

  // Collect intersecting canvas nodes (frames, item cards, note/checklist cards), topmost first.
  const nodeIds: string[] = [];
  const pushNode = (id: string) => {
    if (nodeIds.length < MARK_LAYER_LIMIT && !nodeIds.includes(id)) nodeIds.push(id);
  };
  if (bestFrame) pushNode(bestFrame.id);

  const hitItemNames: string[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (it.visible === false) continue;
    const ib = scaledBoxOf(it);
    const touched = draft.kind === "point" ? containsPoint(ib, cx, cy) : intersects(areaBox, ib) > 0;
    if (!touched) continue;
    pushNode(it.id);
    const name = it.cache.title?.trim();
    if (name && hitItemNames.length < 2) hitItemNames.push(name);
  }
  for (let i = cards.length - 1; i >= 0; i--) {
    const c = cards[i]!;
    if (c.visible === false) continue;
    const cb = boxOf(c);
    const touched = draft.kind === "point" ? containsPoint(cb, cx, cy) : intersects(areaBox, cb) > 0;
    if (!touched) continue;
    pushNode(c.id);
    const name = cardLabel(c).trim();
    if (name && hitItemNames.length < 2) hitItemNames.push(name);
  }
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!;
    if (f.visible === false || f.id === bestFrame?.id) continue;
    const fb = boxOf(f);
    const touched = draft.kind === "point" ? containsPoint(fb, cx, cy) : intersects(areaBox, fb) > 0;
    if (touched) pushNode(f.id);
  }

  const sizeSuffix = draft.kind === "box" ? `${Math.max(1, Math.round(draft.w))} × ${Math.max(1, Math.round(draft.h))}` : "Point";
  let targetLabel: string;
  if (bestFrame) {
    const name = bestFrame.name?.trim() || MAKE_TYPE_LABELS[bestFrame.makeType] || "Frame";
    targetLabel = `${name} · ${sizeSuffix}`;
  } else if (hitItemNames.length === 1) {
    targetLabel = `${hitItemNames[0]} · ${sizeSuffix}`;
  } else if (hitItemNames.length > 1) {
    targetLabel = `${hitItemNames[0]} + ${nodeIds.length - 1} more · ${sizeSuffix}`;
  } else {
    targetLabel = draft.kind === "box" ? `Canvas area · ${sizeSuffix}` : "Canvas point";
  }

  return {
    kind: draft.kind,
    world: draft.kind === "box"
      ? { x: Math.round(draft.x), y: Math.round(draft.y), w: Math.max(1, Math.round(draft.w)), h: Math.max(1, Math.round(draft.h)) }
      : { x: Math.round(draft.x), y: Math.round(draft.y) },
    ...(bestFrame ? {
      frameId: bestFrame.id,
      ...(bestFrame.name?.trim() ? { frameName: bestFrame.name.trim().slice(0, 200) } : {}),
      makeType: bestFrame.makeType,
      ...(bestFrame.makeId ? { makeId: bestFrame.makeId } : {}),
    } : {}),
    ...(local ? { local } : {}),
    ...(nodeIds.length ? { nodeIds } : {}),
    ...(layerIds?.length ? { layerIds } : {}),
    targetLabel: targetLabel.slice(0, 200),
  };
}

export function toAgentAnnotations(notes: readonly CanvasNote[]): CanvasAnnotation[] {
  return notes.slice(0, CANVAS_ANNOTATIONS_MAX).map((item, idx) => ({
    index: idx + 1,
    note: item.note.trim().slice(0, CANVAS_NOTE_MAX),
    kind: item.kind,
    world: item.world,
    ...(item.frameId ? { frameId: item.frameId } : {}),
    ...(item.frameName ? { frameName: item.frameName } : {}),
    ...(item.makeType ? { makeType: item.makeType } : {}),
    ...(item.makeId ? { makeId: item.makeId } : {}),
    ...(item.local ? { local: item.local } : {}),
    ...(item.nodeIds?.length ? { nodeIds: item.nodeIds } : {}),
    ...(item.layerIds?.length ? { layerIds: item.layerIds } : {}),
    ...(item.targetLabel ? { targetLabel: item.targetLabel } : {}),
  }));
}

export function formatAnnotationsMessage(notes: readonly CanvasNote[], extraText = ""): string {
  const lead = extraText.trim();
  // Keep untrusted item/frame titles inside context.annotations (<untrusted_context>), not the trusted user message.
  const lines = notes.slice(0, CANVAS_ANNOTATIONS_MAX).map((item, idx) => {
    const kindTag = item.frameId
      ? item.kind === "box" ? `Frame area ${Math.round(item.local?.w ?? item.world.w ?? 1)}×${Math.round(item.local?.h ?? item.world.h ?? 1)}` : "Frame point"
      : item.kind === "box" ? `Canvas area ${Math.round(item.world.w ?? 1)}×${Math.round(item.world.h ?? 1)}` : "Canvas point";
    return `${idx + 1}. [${kindTag}]: ${item.note.trim().slice(0, CANVAS_NOTE_MAX)}`;
  });
  if (!lines.length) return lead;
  if (lead) return `${lead}\n\nCanvas notes:\n${lines.join("\n")}`;
  return lines.length === 1
    ? `Apply this canvas note:\n${lines[0]}`
    : `Apply these ${lines.length} canvas notes:\n${lines.join("\n")}`;
}
