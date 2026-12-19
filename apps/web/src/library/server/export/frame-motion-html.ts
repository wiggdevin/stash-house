import { frameBody, frameFontCss, type FramePageInput } from "./frame-html";

export function frameMotionPageUrl(origin: string, canvasId: string, frameId: string, timesMs: readonly number[], token: string): string {
  const url = new URL(`/export/frame-motion/${encodeURIComponent(canvasId)}/${encodeURIComponent(frameId)}`, origin);
  url.searchParams.set("snap", token);
  url.searchParams.set("t", timesMs.map((ms) => ms / 1000).join(","));
  return url.toString();
}

export const SHEET = { maxSide: 1024, pad: 8, gap: 8, caption: 16 } as const;
export interface SheetLayout { cols: number; rows: number; tile: { width: number; height: number }; width: number; height: number; }

export function sheetLayout(frame: { width: number; height: number }, count: number): SheetLayout {
  const { maxSide, pad, gap, caption } = SHEET;
  const fw = Math.round(frame.width), fh = Math.round(frame.height);
  const options = Array.from({ length: count }, (_, i) => {
    const cols = i + 1, rows = Math.ceil(count / cols);
    const scale = Math.min(1, (maxSide - 2 * pad - (cols - 1) * gap) / (cols * fw), (maxSide - 2 * pad - (rows - 1) * gap - rows * caption) / (rows * fh));
    const tile = { width: Math.max(1, Math.floor(fw * scale)), height: Math.max(1, Math.floor(fh * scale)) };
    return { scale, empty: cols * rows - count, layout: { cols, rows, tile, width: 2 * pad + cols * tile.width + (cols - 1) * gap, height: 2 * pad + rows * (tile.height + caption) + (rows - 1) * gap } };
  });
  options.sort((a, b) => (Math.abs(a.scale - b.scale) > 1e-9 ? b.scale - a.scale : a.empty - b.empty || Math.abs(a.layout.width - a.layout.height) - Math.abs(b.layout.width - b.layout.height)));
  return options[0]!.layout;
}

export function frameMotionHtml({ times, ...input }: Omit<FramePageInput, "t"> & { times: readonly number[] }): string {
  const { frame, children, fonts } = input;
  const { cols, tile, width, height } = sheetLayout(frame, times.length);
  const { pad, gap, caption } = SHEET;
  const scale = `scale(${tile.width / Math.round(frame.width)},${tile.height / Math.round(frame.height)})`;
  const tiles = times.map((t, i) => {
    const left = pad + (i % cols) * (tile.width + gap), top = pad + Math.floor(i / cols) * (tile.height + caption + gap);
    return `<div data-tile="${i}" style="left:${left}px;top:${top}px;width:${tile.width}px"><p>${Math.round(t * 1000)} ms</p><div class="view" style="width:${tile.width}px;height:${tile.height}px"><div class="fit" style="transform:${scale}">${frameBody({ frame, children, posterOf: input.posterOf, t })}</div></div></div>`;
  });
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Frame motion</title>\n<style>${frameFontCss(children, fonts)}\nhtml,body{margin:0;padding:0;background:#111;-webkit-font-smoothing:antialiased}\nmain{position:relative;width:${width}px;height:${height}px;overflow:hidden}\n[data-tile]{position:absolute}\np{margin:0;height:${caption}px;overflow:hidden;white-space:nowrap;font:11px/${caption}px "Inter Variable",system-ui,sans-serif;color:#fff}\n.view{position:relative;overflow:hidden}\nvideo::-webkit-media-controls{display:none!important}\n.fit{transform-origin:0 0}</style>\n</head><body><main>\n${tiles.join("\n")}\n</main></body></html>`;
}
