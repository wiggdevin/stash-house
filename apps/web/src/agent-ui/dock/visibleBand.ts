/**
 * The world rectangle the person can see clear of the open dock (slice 2G). The browser sends it as `context.visible`
 * so `place_item` with no position lands where it is seen, not behind the chat or the pinned column. `w` is the canvas
 * width the pinned column leaves; `panel` is the dock panel's settled screen rect (null when closed). `bottom` is the
 * screen height the canvas toolbar takes at the foot of the screen, kept out of the band (review NIT 21).
 */
export interface ScreenRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

/**
 * The screen height the canvas toolbar takes at the foot of a `h`-tall screen: 0 when it is hidden (a hidden toolbar
 * measures all zeros) or off screen.
 */
export function toolbarReserve(toolbar: Pick<DOMRect, "top" | "height"> | null | undefined, h: number): number {
  if (!toolbar || !(toolbar.height > 0) || toolbar.top >= h) return 0;
  return Math.max(0, h - toolbar.top);
}

/** Screen pixels kept free at every edge (toolbar, chips, the pill's shadow). */
export const BAND_MARGIN = 24;

export function visibleBand(
  viewport: { x: number; y: number; zoom: number },
  w: number,
  h: number,
  panel: ScreenRect | null,
  bottom = 0,
  left = 0,
): { x: number; y: number; width: number; height: number } | null {
  h -= Math.max(0, bottom);
  // `left`: the screen width the canvas sidebar column takes on the left (W2-4a fix 1, W6).
  left = Math.max(0, left);
  let regions = [{ x: left, y: 0, w: w - left, h }];
  if (panel && panel.right > panel.left && panel.bottom > panel.top && panel.left < w && panel.right > left && panel.top < h) {
    const pr = Math.max(panel.right, left);
    regions = [
      { x: left, y: 0, w: w - left, h: panel.top },
      { x: left, y: 0, w: panel.left - left, h },
      { x: pr, y: 0, w: w - pr, h },
    ];
  }
  const best = regions
    .map((r) => ({ x: r.x + BAND_MARGIN, y: r.y + BAND_MARGIN, w: r.w - 2 * BAND_MARGIN, h: r.h - 2 * BAND_MARGIN }))
    .filter((r) => r.w > 0 && r.h > 0)
    .reduce<{ x: number; y: number; w: number; h: number } | null>((a, r) => (!a || r.w * r.h > a.w * a.h ? r : a), null);
  if (!best || !(viewport.zoom > 0)) return null;
  const z = viewport.zoom;
  return { x: (best.x - viewport.x) / z, y: (best.y - viewport.y) / z, width: best.w / z, height: best.h / z };
}
