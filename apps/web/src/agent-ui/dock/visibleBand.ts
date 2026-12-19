export const BAND_MARGIN = 24;
export const toolbarReserve = (toolbar: Pick<DOMRect, "top" | "height"> | null | undefined, h: number) =>
  !toolbar || !(toolbar.height > 0) || toolbar.top >= h ? 0 : Math.max(0, h - toolbar.top);

export function visibleBand(viewport: { x: number; y: number; zoom: number }, w: number, h: number, panel: { top: number; left: number; right: number; bottom: number } | null, bottom = 0, left = 0) {
  h -= Math.max(0, bottom); left = Math.max(0, left);
  const pr = panel ? Math.max(panel.right, left) : left;
  const regions = panel && panel.right > panel.left && panel.bottom > panel.top && panel.left < w && panel.right > left && panel.top < h
    ? [{ x: left, y: 0, w: w - left, h: panel.top }, { x: left, y: 0, w: panel.left - left, h }, { x: pr, y: 0, w: w - pr, h }]
    : [{ x: left, y: 0, w: w - left, h }];
  const best = regions.map((r) => ({ x: r.x + BAND_MARGIN, y: r.y + BAND_MARGIN, w: r.w - 2 * BAND_MARGIN, h: r.h - 2 * BAND_MARGIN })).filter((r) => r.w > 0 && r.h > 0).reduce<{ x: number; y: number; w: number; h: number } | null>((a, r) => (!a || r.w * r.h > a.w * a.h ? r : a), null);
  return best && viewport.zoom > 0 ? { x: (best.x - viewport.x) / viewport.zoom, y: (best.y - viewport.y) / viewport.zoom, width: best.w / viewport.zoom, height: best.h / viewport.zoom } : null;
}
