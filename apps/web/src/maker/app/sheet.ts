import { EXPORT_LIMITS, type FontFamilyItem, type FrameNode, type LayerNode, type MediaRef, type NativeNode } from "@stash/schema";
import { escapeHtml, frameBody, frameFontCss } from "@/library/server/export/frame-html";
import { frameDecor } from "@/maker-canvas/frame-decor";
import { flowLinks, pathOf, rectOf, splitStateName } from "./flow";

export const FLOW_SHEET = {
  pad: 64, headerH: 96, labelH: 36, colGap: 160, stackGap: 72, rowGap: 96, legendLineH: 30, legendTop: 56,
  paper: "#fafafa", ink: "#151515", muted: "#6b6b6b", rule: "#e4e4e4", bezel: "#111111", arrow: "rgb(62 70 255)",
} as const;

type SheetScreen = { frame: FrameNode; children: readonly NativeNode[] };
const decorOf = (f: FrameNode) => frameDecor(f) ?? { radius: 0, bezel: 0 };

function columnsOf(frames: readonly FrameNode[]): FrameNode[][] {
  const cols: FrameNode[][] = [], byBase = new Map<string, FrameNode[]>();
  for (const f of [...frames].sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : 1))) {
    const { base, state } = splitStateName(f.name);
    const parent = state ? byBase.get(base) : undefined;
    if (parent) parent.push(f);
    else {
      const col = [f];
      cols.push(col);
      if (!state && !byBase.has(f.name)) byBase.set(f.name, col);
    }
  }
  return cols;
}

export function flowSheetLayout(screens: readonly SheetScreen[], scale = 1) {
  const S = FLOW_SHEET, frames = screens.map((s) => s.frame), cols = columnsOf(frames);
  const outer = (f: FrameNode) => ({ w: f.width + 2 * decorOf(f).bezel, h: f.height + 2 * decorOf(f).bezel });
  const colW = cols.map((c) => Math.max(...c.map((f) => outer(f).w)));
  const colH = cols.map((c) => c.reduce((h, f, i) => h + S.labelH + outer(f).h + (i ? S.stackGap : 0), 0));
  const cap = EXPORT_LIMITS.maxEdgePx / scale;
  let perRow = cols.length;
  const rowW = (i: number, n: number) => colW.slice(i, i + n).reduce((a, w) => a + w, 0) + (n - 1) * S.colGap + 2 * S.pad;
  while (perRow > 1 && cols.some((_, i) => i % perRow === 0 && rowW(i, perRow) > cap)) perRow--;

  const boxes: { frameId: string; x: number; y: number; w: number; h: number; bezel: number; radius: number }[] = [];
  const placed = new Map<string, FrameNode>(), movedKids = new Map<string, NativeNode[]>();
  const kidsOf = new Map(screens.map((s) => [s.frame.id, s.children]));
  let y = S.pad + S.headerH, width = 0;
  for (let r = 0; r * perRow < cols.length; r++) {
    let x = S.pad, rowH = 0;
    for (let c = r * perRow; c < Math.min(cols.length, (r + 1) * perRow); c++) {
      let cy = y;
      for (const f of cols[c]!) {
        const d = decorOf(f), o = outer(f), bx = x + Math.round((colW[c]! - o.w) / 2) + d.bezel, by = cy + S.labelH + d.bezel;
        boxes.push({ frameId: f.id, x: bx, y: by, w: f.width, h: f.height, bezel: d.bezel, radius: d.radius });
        const dx = bx + f.width / 2 - f.left, dy = by + f.height / 2 - f.top;
        placed.set(f.id, { ...f, left: f.left + dx, top: f.top + dy });
        movedKids.set(f.id, (kidsOf.get(f.id) ?? []).map((n) => ({ ...n, left: n.left + dx, top: n.top + dy })));
        cy += S.labelH + o.h + S.stackGap;
      }
      rowH = Math.max(rowH, colH[c]!);
      x += colW[c]! + S.colGap;
    }
    width = Math.max(width, x - S.colGap + S.pad);
    y += rowH + S.rowGap;
  }
  const { links } = flowLinks([...placed.values()], movedKids);
  const legendY = y - S.rowGap + S.legendTop, height = legendY + Math.max(1, links.length) * S.legendLineH + S.pad;
  const k = Math.min(1, cap / width, cap / height);
  boxes.sort((a, b) => frames.findIndex((f) => f.id === a.frameId) - frames.findIndex((f) => f.id === b.frameId));
  return { width: Math.ceil(width * k), height: Math.ceil(height * k), k, columns: perRow, boxes, links, legendY };
}

function nodeLabel(n: NativeNode | undefined, siblings: readonly NativeNode[]): string {
  const clip = (t: string) => (t.length > 40 ? `${t.slice(0, 39)}…` : t);
  if (!n) return "A layer";
  if (n.type === "text" && n.text.trim()) return clip(n.text.trim().split("\n")[0]!);
  const r = rectOf(n);
  const on = siblings.find((t) => t.type === "text" && t.visible !== false && t.text.trim() && t.left > r.l && t.left < r.r && t.top > r.t && t.top < r.b);
  return on?.type === "text" ? clip(on.text.trim().split("\n")[0]!) : n.name?.trim() || "A layer";
}

export function flowSheetHtml(input: { title: string; screens: readonly SheetScreen[]; fonts: ReadonlyMap<string, FontFamilyItem>; posterOf?: (layer: LayerNode) => MediaRef | null; scale?: number }): string {
  const S = FLOW_SHEET, L = flowSheetLayout(input.screens, input.scale);
  const byId = new Map(input.screens.map((s) => [s.frame.id, s])), bezelOf = new Map(L.boxes.map((b) => [b.frameId, b.bezel]));
  const screens = L.boxes.map((b, i) => {
    const s = byId.get(b.frameId)!;
    return `<div class="name" style="left:${b.x - b.bezel}px;top:${b.y - b.bezel - S.labelH}px;width:${b.w + 2 * b.bezel}px"><b>${i + 1}</b>${escapeHtml(s.frame.name)}</div>` +
      `<section data-screen="${escapeHtml(b.frameId)}" style="left:${b.x - b.bezel}px;top:${b.y - b.bezel}px;padding:${b.bezel}px;border-radius:${b.radius + b.bezel}px">` +
      `<div class="scr" style="width:${b.w}px;height:${b.h}px;border-radius:${b.radius}px">${frameBody({ frame: s.frame, children: s.children, posterOf: input.posterOf })}</div></section>`;
  });
  const arrows = L.links.map((link) => {
    const tail = link.points.at(-1)!, pts = [...link.points.slice(0, -1), { x: tail.x - (bezelOf.get(link.toFrameId) ?? 0), y: tail.y }];
    const end = pts.at(-1)!, prev = pts.at(-2) ?? pts[0]!, ang = Math.atan2(end.y - prev.y, end.x - prev.x);
    const head = [0.5, -0.5].map((d) => `${(end.x - 14 * Math.cos(ang + d)).toFixed(1)},${(end.y - 14 * Math.sin(ang + d)).toFixed(1)}`);
    return `<g data-arrow="${link.index}"><path d="${pathOf(pts)}" fill="none" stroke="${S.paper}" stroke-width="8" stroke-linejoin="round"/><path d="${pathOf(pts)}" fill="none" stroke="${S.arrow}" stroke-width="3" stroke-linejoin="round"/><circle cx="${link.from.x}" cy="${link.from.y}" r="5" fill="${S.arrow}"/><polygon points="${end.x},${end.y} ${head.join(" ")}" fill="${S.arrow}"/><circle cx="${link.label.x}" cy="${link.label.y}" r="15" fill="${S.arrow}" stroke="${S.paper}" stroke-width="3"/><text x="${link.label.x}" y="${link.label.y}" text-anchor="middle" dominant-baseline="central">${link.index}</text></g>`;
  });
  const legend = L.links.length
    ? L.links.map((l) => {
        const from = byId.get(l.fromFrameId)!;
        return `<li><b>${l.index}</b>${escapeHtml(from.frame.name)}: “${escapeHtml(nodeLabel(from.children.find((n) => n.id === l.nodeId), from.children))}” goes to ${escapeHtml(byId.get(l.toFrameId)?.frame.name ?? "")}</li>`;
      })
    : ['<li class="none">No links yet. Link a button to a screen to see the flow here.</li>'];
  const contentW = Math.round(L.width / L.k), contentH = Math.round(L.height / L.k), n = input.screens.length;
  const css = [
    frameFontCss(input.screens.flatMap((s) => s.children), input.fonts),
    `html,body{margin:0;padding:0;background:${S.paper};color:${S.ink};font-family:"Inter Variable",system-ui,sans-serif;-webkit-font-smoothing:antialiased}main{position:relative;width:${L.width}px;height:${L.height}px;overflow:hidden}`,
    `.k{position:absolute;left:0;top:0;width:${contentW}px;height:${contentH}px;transform:scale(${L.k});transform-origin:0 0}header{position:absolute;left:${S.pad}px;top:${S.pad}px;right:${S.pad}px;height:${S.headerH - 32}px;display:flex;align-items:baseline;justify-content:space-between;border-bottom:1px solid ${S.rule}}`,
    `header h1{margin:0;font-size:28px;font-weight:600;letter-spacing:-0.01em}header p{margin:0;font-size:15px;color:${S.muted}}.name{position:absolute;height:${S.labelH}px;display:flex;align-items:center;gap:10px;font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
    `.name b{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;border-radius:11px;background:${S.rule};color:${S.muted};font-size:12px}section{position:absolute;background:${S.bezel};box-shadow:0 1px 2px rgb(0 0 0/.12),0 12px 32px rgb(0 0 0/.12)}.scr{position:relative;overflow:hidden}`,
    `svg{position:absolute;left:0;top:0;overflow:visible}svg text{fill:#fff;font-size:14px;font-weight:700;font-family:"Inter Variable",system-ui,sans-serif}ol{position:absolute;left:${S.pad}px;top:${L.legendY}px;margin:0;padding:0;list-style:none;font-size:15px}li{height:${S.legendLineH}px;display:flex;align-items:center;gap:12px}`,
    `li b{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:12px;background:${S.arrow};color:#fff;font-size:13px}li.none{color:${S.muted}}`,
  ].join("\n");
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(input.title)}</title><style>${css}</style></head><body><main data-k="${L.k}"><div class="k"><header><h1>${escapeHtml(input.title)}</h1><p>${n} ${n === 1 ? "screen" : "screens"} · ${L.links.length} ${L.links.length === 1 ? "link" : "links"}</p></header>${screens.join("")}<svg width="${contentW}" height="${contentH}" viewBox="0 0 ${contentW} ${contentH}" aria-hidden="true">${arrows.join("")}</svg><ol>${legend.join("")}</ol></div></main></body></html>`;
}
