import { addShape, addSwatch, addText, createFrame, defaultTextColor, findFreeCentre, frameChildren, LOCAL, type OpOrigin } from "@stash/doc";
import { FRAME_PRESETS, type FrameNode, type MakeType } from "@stash/schema";
import type * as Y from "yjs";

export type InsertKind = "text" | "rect" | "ellipse" | "line" | "swatch";
export const MAKE_LABEL: Record<MakeType, string> = { ad: "Ad", "brand-kit": "Brand kit", site: "Site", clip: "Clip", board: "Board", storyboard: "Storyboard", "app-screen": "App screen", motion: "Motion" };

const short = (f: Pick<FrameNode, "width" | "height">) => Math.min(f.width, f.height);
export const headlineSize = (f: Pick<FrameNode, "width" | "height">) => Math.round(Math.min(160, Math.max(16, short(f) * 0.07)));

export function insertIntoFrame(doc: Y.Doc, frame: FrameNode, kind: InsertKind, origin: OpOrigin = LOCAL): string {
  const pad = Math.round(short(frame) * 0.06), s = Math.round(short(frame) / 3);
  const cx = Math.round((frame.width - s) / 2), cy = Math.round((frame.height - s) / 2);
  const ink = defaultTextColor(frame.background);
  if (kind === "text") {
    const size = headlineSize(frame);
    return addText(doc, { frameId: frame.id, text: "Headline", x: pad, y: pad, width: frame.width - 2 * pad, height: Math.ceil(size * 1.2), style: { fontSize: size, color: ink } }, origin);
  }
  if (kind === "rect") return addShape(doc, { frameId: frame.id, shape: "rect", x: cx, y: cy, width: s, height: s, name: "Rectangle", style: { radius: Math.round(s / 12) } }, origin);
  if (kind === "ellipse") return addShape(doc, { frameId: frame.id, shape: "ellipse", x: cx, y: cy, width: s, height: s, name: "Ellipse" }, origin);
  if (kind === "line") {
    return addShape(doc, { frameId: frame.id, shape: "line", x: pad, y: Math.round(frame.height / 2) - 12, width: frame.width - 2 * pad, height: 24, name: "Line", style: { stroke: ink, strokeWidth: Math.max(2, Math.round(short(frame) / 270)), fill: null } }, origin);
  }
  const size = Math.max(1, Math.floor(Math.min(Math.max(24, Math.round(short(frame) / 8)), frame.width - 2 * pad, frame.height - 2 * pad)));
  const n = frameChildren(doc, frame.id).filter((c) => c.type === "swatch").length;
  const stride = Math.round(size * 1.2);
  const perRow = Math.max(1, Math.min(8, Math.floor((frame.width - 2 * pad - size) / stride) + 1));
  return addSwatch(doc, { frameId: frame.id, hex: "#3e46ff", label: "#3e46ff", x: pad + (n % perRow) * stride, y: Math.max(0, frame.height - pad - size - Math.floor(n / perRow) * stride), width: size, height: size, name: "Swatch" }, origin);
}

export function newFrame(doc: Y.Doc, makeType: MakeType, presetId: string, near: { x: number; y: number }, origin: OpOrigin = LOCAL): string {
  const preset = FRAME_PRESETS.find((p) => p.id === presetId && p.makeType === makeType);
  if (!preset) throw new Error(`unknown preset ${presetId} for ${makeType}`);
  const at = findFreeCentre(doc, { near, width: preset.width, height: preset.height, gap: 80 });
  const label = preset.label.replace(/\s*\d+\s*×\s*\d+$/, "");
  const name = label && label !== MAKE_LABEL[makeType] ? `${MAKE_LABEL[makeType]} · ${label}` : MAKE_LABEL[makeType];
  return createFrame(doc, { makeType, presetId, x: Math.round(at.x), y: Math.round(at.y), name, background: makeType === "site" ? "#fdfdfd" : "#151515" }, origin);
}
