/**
 * App flow sheet (A1): the layout and the static page `GET /export/app-flow/[canvasId]/[makeId]` renders. Pure.
 * Screens go left to right in page order, each with a simple bezel and its name above it; a state variant
 * ("Sign up · empty") stacks under its parent screen, as on the canvas. Rows wrap so the page edge stays within
 * EXPORT_LIMITS.maxEdgePx. Arrows come from `flowLinks` over copies of the frames moved to their sheet place, so the
 * numbers are the same ones the canvas order gives; a legend under the screens says what each number does.
 * Everything is laid out at screen size and the whole page is scaled by `k` (≤ 1) when it would pass the edge cap.
 */
import { EXPORT_LIMITS } from "@stash/schema";
import type { FontFamilyItem, FrameNode, LayerNode, MediaRef, NativeNode } from "@stash/schema";
import { escapeHtml, frameBody, frameFontCss } from "@/library/server/export/frame-html";
import { frameDecor } from "@/maker-canvas/frame-decor";
import { flowLinks, pathOf, rectOf, splitStateName, type FlowLink } from "./flow";

export const FLOW_SHEET = {
  pad: 64,
  headerH: 96,
  /** Screen name line above each bezel. */
  labelH: 36,
  /** Between columns: room for an arrow lane and its number. */
  colGap: 160,
  /** Between a screen and the variant under it. */
  stackGap: 72,
  rowGap: 96,
  legendLineH: 30,
  legendTop: 56,
  paper: "#fafafa",
  ink: "#151515",
  muted: "#6b6b6b",
  rule: "#e4e4e4",
  bezel: "#111111",
  arrow: "rgb(62 70 255)",
} as const;

export type SheetScreen = { frame: FrameNode; children: readonly NativeNode[] };

export interface FlowSheetLayout {
  /** Page size in CSS px (after `k`). */
  width: number;
  height: number;
  /** Scale applied to the laid-out content (1 unless the page would pass the edge cap). */
  k: number;
  columns: number;
  /** Screen boxes (the bare screen, not the bezel), unscaled, keyed by frame id, page order. */
  boxes: { frameId: string; x: number; y: number; w: number; h: number; bezel: number; radius: number }[];
  links: FlowLink[];
  /** Unscaled top of the legend. */
  legendY: number;
}

const decorOf = (f: FrameNode) => frameDecor(f) ?? { radius: 0, bezel: 0 };

/** Columns: each base screen with its state variants under it, in page order. A variant with no parent is a column. */
function columnsOf(frames: readonly FrameNode[]): FrameNode[][] {
  const sorted = [...frames].sort((a, b) => a.page - b.page || (a.id < b.id ? -1 : 1));
  const cols: FrameNode[][] = [];
  const byBase = new Map<string, FrameNode[]>();
  for (const f of sorted) {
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

/** The sheet for these screens at export scale `scale` (1 or 2). */
export function flowSheetLayout(screens: readonly SheetScreen[], scale = 1): FlowSheetLayout {
  const S = FLOW_SHEET;
  const frames = screens.map((s) => s.frame);
  const cols = columnsOf(frames);
  const outer = (f: FrameNode) => ({ w: f.width + 2 * decorOf(f).bezel, h: f.height + 2 * decorOf(f).bezel });
  const colW = cols.map((c) => Math.max(...c.map((f) => outer(f).w)));
  const colH = cols.map((c) => c.reduce((h, f, i) => h + S.labelH + outer(f).h + (i ? S.stackGap : 0), 0));
  const cap = EXPORT_LIMITS.maxEdgePx / scale;
  // As many columns per row as fit the edge at full size (at least one); a single wide screen is scaled instead.
  let perRow = cols.length;
  const rowWidth = (from: number, n: number) => colW.slice(from, from + n).reduce((a, w) => a + w, 0) + (n - 1) * S.colGap + 2 * S.pad;
  while (perRow > 1 && cols.some((_, i) => i % perRow === 0 && rowWidth(i, perRow) > cap)) perRow--;

  const boxes: FlowSheetLayout["boxes"] = [];
  const placed = new Map<string, FrameNode>();
  const movedKids = new Map<string, NativeNode[]>();
  const kidsOf = new Map(screens.map((s) => [s.frame.id, s.children]));
  let y = S.pad + S.headerH;
  let width = 0;
  for (let r = 0; r * perRow < cols.length; r++) {
    let x = S.pad;
    let rowH = 0;
    for (let c = r * perRow; c < Math.min(cols.length, (r + 1) * perRow); c++) {
      let cy = y;
      for (const f of cols[c]!) {
        const d = decorOf(f);
        const o = outer(f);
        const bx = x + Math.round((colW[c]! - o.w) / 2) + d.bezel;
        const by = cy + S.labelH + d.bezel;
        boxes.push({ frameId: f.id, x: bx, y: by, w: f.width, h: f.height, bezel: d.bezel, radius: d.radius });
        // flowLinks reads world centres: a copy of the frame moved to its sheet place gives sheet-space arrows.
        // Nodes hold world centres too, so they move by the same offset (the HTML draws the originals frame-local).
        const dx = bx + f.width / 2 - f.left,
          dy = by + f.height / 2 - f.top;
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
  const legendY = y - S.rowGap + S.legendTop;
  const height = legendY + (links.length ? links.length * S.legendLineH : S.legendLineH) + S.pad;
  const k = Math.min(1, cap / width, cap / height);
  boxes.sort((a, b) => frames.findIndex((f) => f.id === a.frameId) - frames.findIndex((f) => f.id === b.frameId));
  return { width: Math.ceil(width * k), height: Math.ceil(height * k), k, columns: perRow, boxes, links, legendY };
}

/**
 * What a hotspot is called in the legend: its text; for a shape, the text drawn on it (a button's label); else its
 * layer name.
 */
function nodeLabel(n: NativeNode | undefined, siblings: readonly NativeNode[]): string {
  const clip = (t: string) => (t.length > 40 ? `${t.slice(0, 39)}…` : t);
  if (!n) return "A layer";
  if (n.type === "text" && n.text.trim()) return clip(n.text.trim().split("\n")[0]!);
  const r = rectOf(n);
  const on = siblings.find((t) => t.type === "text" && t.visible !== false && t.text.trim() && t.left > r.l && t.left < r.r && t.top > r.t && t.top < r.b);
  if (on?.type === "text") return clip(on.text.trim().split("\n")[0]!);
  return n.name?.trim() || "A layer";
}

export interface FlowSheetInput {
  title: string;
  screens: readonly SheetScreen[];
  fonts: ReadonlyMap<string, FontFamilyItem>;
  posterOf?: (layer: LayerNode) => MediaRef | null;
  scale?: number;
}

/** The whole flow sheet page. No scripts. */
export function flowSheetHtml(input: FlowSheetInput): string {
  const S = FLOW_SHEET;
  const L = flowSheetLayout(input.screens, input.scale);
  const byId = new Map(input.screens.map((s) => [s.frame.id, s]));
  const screens = L.boxes.map((b, i) => {
    const s = byId.get(b.frameId)!;
    return (
      `<div class="name" style="left:${b.x - b.bezel}px;top:${b.y - b.bezel - S.labelH}px;width:${b.w + 2 * b.bezel}px"><b>${i + 1}</b>${escapeHtml(s.frame.name)}</div>` +
      `<section data-screen="${escapeHtml(b.frameId)}" style="left:${b.x - b.bezel}px;top:${b.y - b.bezel}px;padding:${b.bezel}px;border-radius:${b.radius + b.bezel}px">` +
      `<div class="scr" style="width:${b.w}px;height:${b.h}px;border-radius:${b.radius}px">${frameBody({ frame: s.frame, children: s.children, posterOf: input.posterOf })}</div>` +
      `</section>`
    );
  });
  const bezelOf = new Map(L.boxes.map((b) => [b.frameId, b.bezel]));
  const arrows = L.links.map((link) => {
    // The head stops at the bezel's outer edge, not under it.
    const tail = link.points.at(-1)!;
    const l = { ...link, points: [...link.points.slice(0, -1), { x: tail.x - (bezelOf.get(link.toFrameId) ?? 0), y: tail.y }] };
    const end = l.points.at(-1)!;
    const prev = l.points.at(-2) ?? l.points[0]!;
    const ang = Math.atan2(end.y - prev.y, end.x - prev.x);
    const head = [0.5, -0.5].map((d) => `${(end.x - 14 * Math.cos(ang + d)).toFixed(1)},${(end.y - 14 * Math.sin(ang + d)).toFixed(1)}`);
    return (
      `<g data-arrow="${l.index}">` +
      `<path d="${pathOf(l.points)}" fill="none" stroke="${S.paper}" stroke-width="8" stroke-linejoin="round"/>` +
      `<path d="${pathOf(l.points)}" fill="none" stroke="${S.arrow}" stroke-width="3" stroke-linejoin="round"/>` +
      `<circle cx="${l.from.x}" cy="${l.from.y}" r="5" fill="${S.arrow}"/>` +
      `<polygon points="${end.x},${end.y} ${head.join(" ")}" fill="${S.arrow}"/>` +
      `<circle cx="${l.label.x}" cy="${l.label.y}" r="15" fill="${S.arrow}" stroke="${S.paper}" stroke-width="3"/>` +
      `<text x="${l.label.x}" y="${l.label.y}" text-anchor="middle" dominant-baseline="central">${l.index}</text>` +
      `</g>`
    );
  });
  const legend = L.links.length
    ? L.links.map((l) => {
        const from = byId.get(l.fromFrameId)!;
        const node = from.children.find((n) => n.id === l.nodeId);
        return `<li><b>${l.index}</b>${escapeHtml(from.frame.name)}: “${escapeHtml(nodeLabel(node, from.children))}” goes to ${escapeHtml(byId.get(l.toFrameId)?.frame.name ?? "")}</li>`;
      })
    : ["<li class=\"none\">No links yet. Link a button to a screen to see the flow here.</li>"];
  const contentW = Math.round(L.width / L.k);
  const contentH = Math.round(L.height / L.k);
  const n = input.screens.length;
  const css = [
    frameFontCss(
      input.screens.flatMap((s) => s.children),
      input.fonts,
    ),
    `html,body{margin:0;padding:0;background:${S.paper};color:${S.ink};font-family:"Inter Variable",system-ui,sans-serif;-webkit-font-smoothing:antialiased}`,
    `main{position:relative;width:${L.width}px;height:${L.height}px;overflow:hidden}`,
    `.k{position:absolute;left:0;top:0;width:${contentW}px;height:${contentH}px;transform:scale(${L.k});transform-origin:0 0}`,
    `header{position:absolute;left:${S.pad}px;top:${S.pad}px;right:${S.pad}px;height:${S.headerH - 32}px;display:flex;align-items:baseline;justify-content:space-between;border-bottom:1px solid ${S.rule}}`,
    `header h1{margin:0;font-size:28px;font-weight:600;letter-spacing:-0.01em}`,
    `header p{margin:0;font-size:15px;color:${S.muted}}`,
    `.name{position:absolute;height:${S.labelH}px;display:flex;align-items:center;gap:10px;font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`,
    `.name b{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;border-radius:11px;background:${S.rule};color:${S.muted};font-size:12px}`,
    `section{position:absolute;background:${S.bezel};box-shadow:0 1px 2px rgb(0 0 0/.12),0 12px 32px rgb(0 0 0/.12)}`,
    `.scr{position:relative;overflow:hidden}`,
    `svg{position:absolute;left:0;top:0;overflow:visible}`,
    `svg text{fill:#fff;font-size:14px;font-weight:700;font-family:"Inter Variable",system-ui,sans-serif}`,
    `ol{position:absolute;left:${S.pad}px;top:${L.legendY}px;margin:0;padding:0;list-style:none;font-size:15px}`,
    `li{height:${S.legendLineH}px;display:flex;align-items:center;gap:12px}`,
    `li b{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:12px;background:${S.arrow};color:#fff;font-size:13px}`,
    `li.none{color:${S.muted}}`,
  ].join("\n");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(input.title)}</title>`,
    `<style>${css}</style>`,
    `</head><body><main data-k="${L.k}"><div class="k">`,
    `<header><h1>${escapeHtml(input.title)}</h1><p>${n} ${n === 1 ? "screen" : "screens"} · ${L.links.length} ${L.links.length === 1 ? "link" : "links"}</p></header>`,
    ...screens,
    `<svg width="${contentW}" height="${contentH}" viewBox="0 0 ${contentW} ${contentH}" aria-hidden="true">${arrows.join("")}</svg>`,
    `<ol>${legend.join("")}</ol>`,
    "</div></main></body></html>",
  ].join("\n");
}
