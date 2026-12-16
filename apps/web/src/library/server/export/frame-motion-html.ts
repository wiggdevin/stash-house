/**
 * The static page headless Chromium screenshots for a frame motion sheet
 * (`GET /export/frame-motion/[canvasId]/[nodeId]`): one motion frame drawn at several times, tiles in time order, row by
 * row, each under a caption with its time. Pure, no scripts. Each tile is the frame page's own `frameBody` at one time.
 * `sheetLayout` is the one source of the sheet's size: the server asks for exactly these pixels and reports them.
 */
import { frameBody, frameFontCss, type FramePageInput } from "./frame-html";

/** Chat and observer captures both render one held snapshot with times expressed in seconds on the export page. */
export function frameMotionPageUrl(origin: string, canvasId: string, frameId: string, timesMs: readonly number[], token: string): string {
  const url = new URL(`/export/frame-motion/${encodeURIComponent(canvasId)}/${encodeURIComponent(frameId)}`, origin);
  url.searchParams.set("snap", token);
  url.searchParams.set("t", timesMs.map((ms) => ms / 1000).join(","));
  return url.toString();
}

/** CSS px. `maxSide` is the observer view cap (VIEW_MAX_SIDE; a test holds them equal). `caption` sits above each tile. */
export const SHEET = { maxSide: 1024, pad: 8, gap: 8, caption: 16 } as const;

export interface SheetLayout {
  cols: number;
  rows: number;
  tile: { width: number; height: number };
  width: number;
  height: number;
}

/**
 * The columns and rows that give `count` tiles the largest scale (at most 1) with the whole sheet inside `maxSide` on
 * both sides; on a tie the fewest empty cells, then the squarer sheet. Whole pixels. A tile side can come out under any
 * useful size for an extreme frame: the caller refuses that.
 */
export function sheetLayout(frame: { width: number; height: number }, count: number): SheetLayout {
  const { maxSide, pad, gap, caption } = SHEET;
  const fw = Math.round(frame.width), fh = Math.round(frame.height);
  const options = Array.from({ length: count }, (_, i) => {
    const cols = i + 1, rows = Math.ceil(count / cols);
    const scale = Math.min(1, (maxSide - 2 * pad - (cols - 1) * gap) / (cols * fw), (maxSide - 2 * pad - (rows - 1) * gap - rows * caption) / (rows * fh));
    const tile = { width: Math.max(1, Math.floor(fw * scale)), height: Math.max(1, Math.floor(fh * scale)) };
    const width = 2 * pad + cols * tile.width + (cols - 1) * gap;
    const height = 2 * pad + rows * (tile.height + caption) + (rows - 1) * gap;
    return { scale, empty: cols * rows - count, layout: { cols, rows, tile, width, height } };
  });
  options.sort((a, b) => (Math.abs(a.scale - b.scale) > 1e-9 ? b.scale - a.scale : a.empty - b.empty || Math.abs(a.layout.width - a.layout.height) - Math.abs(b.layout.width - b.layout.height)));
  return options[0]!.layout;
}

/** The whole sheet page; `times` in seconds. */
export function frameMotionHtml({ times, ...input }: Omit<FramePageInput, "t"> & { times: readonly number[] }): string {
  const { frame, children, fonts } = input;
  const { cols, tile, width, height } = sheetLayout(frame, times.length);
  const { pad, gap, caption } = SHEET;
  const scale = `scale(${tile.width / Math.round(frame.width)},${tile.height / Math.round(frame.height)})`;
  const tiles = times.map((t, i) => {
    const left = pad + (i % cols) * (tile.width + gap);
    const top = pad + Math.floor(i / cols) * (tile.height + caption + gap);
    const body = frameBody({ frame, children, posterOf: input.posterOf, t });
    return `<div data-tile="${i}" style="left:${left}px;top:${top}px;width:${tile.width}px"><p>${Math.round(t * 1000)} ms</p>`
      + `<div class="view" style="width:${tile.width}px;height:${tile.height}px"><div class="fit" style="transform:${scale}">${body}</div></div></div>`;
  });
  return [
    "<!doctype html>",
    `<html lang="en"><head><meta charset="utf-8"><title>Frame motion</title>`,
    `<style>${frameFontCss(children, fonts)}
html,body{margin:0;padding:0;background:#111;-webkit-font-smoothing:antialiased}
main{position:relative;width:${width}px;height:${height}px;overflow:hidden}
[data-tile]{position:absolute}
p{margin:0;height:${caption}px;overflow:hidden;white-space:nowrap;font:11px/${caption}px "Inter Variable",system-ui,sans-serif;color:#fff}
.view{position:relative;overflow:hidden}
video::-webkit-media-controls{display:none!important}
.fit{transform-origin:0 0}</style>`,
    "</head><body><main>",
    ...tiles,
    "</main></body></html>",
  ].join("\n");
}
