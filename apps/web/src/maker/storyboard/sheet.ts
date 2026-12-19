import { EXPORT_LIMITS, type FontFamilyItem, type FrameNode, type LayerNode, type MediaRef, type NativeNode, type StoryboardSpec } from "@stash/schema";
import { escapeHtml, frameBody, frameFontCss } from "@/library/server/export/frame-html";
import { cameraLabel, shotTypeLabel } from "./labels";
import { boardLayout, formatS, shotOf } from "./model";

export const SHEET = { cellW: 640, pad: 48, gap: 32, headerH: 88, captionH: 104, labelH: 40, paper: "#fafafa", ink: "#151515", muted: "#6b6b6b", rule: "#e4e4e4" } as const;

export function sheetGeometry(o: { n: number; columns: number; aspect: number; showCaptions: boolean; scale?: number }) {
  const columns = Math.max(1, Math.min(o.columns, o.n)), rows = Math.ceil(o.n / columns), scale = o.scale ?? 1;
  let cellW = Math.min(SHEET.cellW, Math.floor((EXPORT_LIMITS.maxEdgePx / scale - SHEET.pad * 2 - (columns - 1) * SHEET.gap) / columns));
  const under = o.showCaptions ? SHEET.captionH : SHEET.labelH;
  const heightFor = (w: number) => SHEET.pad * 2 + SHEET.headerH + rows * (Math.round(w * o.aspect) + under) + (rows - 1) * SHEET.gap;
  while (cellW > 80 && heightFor(cellW) * scale > EXPORT_LIMITS.maxEdgePx) cellW -= 8;
  const cellH = Math.round(cellW * o.aspect);
  const cells = Array.from({ length: o.n }, (_, i) => ({
    x: SHEET.pad + (i % columns) * (cellW + SHEET.gap),
    y: SHEET.pad + SHEET.headerH + Math.floor(i / columns) * (cellH + under + SHEET.gap),
    w: cellW, h: cellH,
  }));
  return { width: SHEET.pad * 2 + columns * cellW + (columns - 1) * SHEET.gap, height: heightFor(cellW), columns, rows, cellW, cellH, cells };
}

export function sheetHtml(input: {
  title: string; frames: readonly { frame: FrameNode; children: readonly NativeNode[] }[];
  spec: StoryboardSpec; fonts: ReadonlyMap<string, FontFamilyItem>; posterOf?: (layer: LayerNode) => MediaRef | null; scale?: number;
}): string {
  const shots = input.frames.map((f, i) => shotOf(f.frame, i));
  const first = input.frames[0]?.frame;
  const g = sheetGeometry({ n: input.frames.length, columns: input.spec.columns, aspect: first ? first.height / first.width : 9 / 16, showCaptions: input.spec.showCaptions, scale: input.scale });
  const total = boardLayout(shots).totalS;
  const cells = input.frames.map(({ frame, children }, i) => {
    const c = g.cells[i]!, shot = shots[i]!, k = Math.min(c.w / frame.width, c.h / frame.height);
    const ox = Math.round((c.w - frame.width * k) / 2), oy = Math.round((c.h - frame.height * k) / 2);
    const label = `<div class="n"><b>${i + 1}</b><span>${escapeHtml(formatS(shot.durationS))}</span></div>` +
      (input.spec.showCaptions ? `<div class="c">${escapeHtml(shot.caption) || "&nbsp;"}</div><div class="m">${escapeHtml(shotTypeLabel(shot.shotType))} · ${escapeHtml(cameraLabel(shot.shotCamera))}${i > 0 && shot.transition === "fade" ? " · Fade in" : ""}</div>` : "");
    return `<section data-shot="${i + 1}" style="left:${c.x}px;top:${c.y}px;width:${c.w}px"><div class="pic" style="width:${c.w}px;height:${c.h}px"><div style="position:absolute;left:${ox}px;top:${oy}px;transform:scale(${k});transform-origin:0 0">${frameBody({ frame, children, posterOf: input.posterOf })}</div></div>${label}</section>`;
  });
  const css = [
    frameFontCss(input.frames.flatMap((f) => f.children), input.fonts),
    `html,body{margin:0;padding:0;background:${SHEET.paper};color:${SHEET.ink};font-family:"Inter Variable",system-ui,sans-serif;-webkit-font-smoothing:antialiased}main{position:relative;width:${g.width}px;height:${g.height}px}`,
    `header{position:absolute;left:${SHEET.pad}px;top:${SHEET.pad}px;right:${SHEET.pad}px;height:${SHEET.headerH - 24}px;display:flex;align-items:baseline;justify-content:space-between;border-bottom:1px solid ${SHEET.rule}}header h1{margin:0;font-size:28px;font-weight:600;letter-spacing:-0.01em}header p{margin:0;font-size:15px;color:${SHEET.muted}}`,
    `section{position:absolute}.pic{position:relative;overflow:hidden;border-radius:6px;background:${SHEET.rule}}.n{display:flex;justify-content:space-between;align-items:baseline;margin-top:10px;font-size:14px;color:${SHEET.muted}}.n b{font-size:16px;font-weight:600;color:${SHEET.ink}}`,
    `.c{margin-top:4px;font-size:15px;line-height:20px;height:40px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}.m{margin-top:4px;font-size:13px;color:${SHEET.muted}}`,
  ].join("\n");
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(input.title)}</title><style>${css}</style></head><body><main><header><h1>${escapeHtml(input.title)}</h1><p>${input.frames.length} ${input.frames.length === 1 ? "shot" : "shots"} · ${escapeHtml(formatS(total))}</p></header>${cells.join("")}</main></body></html>`;
}
