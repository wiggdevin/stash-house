import { overlaps, rectOf, type Rect } from "../app/flow";
export { overlaps, rectOf };
export type Box = Rect;
export type Size = { w: number; h: number };
type CompactSide = "above" | "above-start" | "right" | "below" | "below-start" | "left";
const box = (l: number, t: number, s: Size): Box => ({ l, t, r: l + s.w, b: t + s.h });
export const FULL_CARD_H = 357, CARD_W = 340;

export function placeCompact(frame: Box, size: Size, px: number, others: readonly Box[]): { side: CompactSide; box: Box } {
  const g = 12 * px, s = { w: size.w * px, h: size.h * px };
  const spots: { side: CompactSide; box: Box }[] = [
    { side: "above", box: box(frame.r - s.w, frame.t - g - s.h, s) },
    { side: "above-start", box: box(frame.l, frame.t - g - s.h, s) },
    { side: "right", box: box(frame.r + g, frame.t, s) },
    { side: "below", box: box(frame.r - s.w, frame.b + g, s) },
    { side: "below-start", box: box(frame.l, frame.b + g, s) },
    { side: "left", box: box(frame.l - g - s.w, frame.t, s) },
  ];
  return spots.find((p) => !others.some((o) => overlaps(p.box, o))) ?? spots[0]!;
}

export function handleBoxes(frame: Box, px: number): Box[] {
  const half = 13 * px;
  const xs = [frame.l, (frame.l + frame.r) / 2, frame.r], ys = [frame.t, (frame.t + frame.b) / 2, frame.b];
  return xs.flatMap((x) => ys.flatMap((y) => (x !== xs[1] || y !== ys[1] ? [{ l: x - half, t: y - half, r: x + half, b: y + half }] : [])));
}

export function placeMenu(control: Box, menu: Size, px: number, frame: Box, others: readonly Box[], view?: Box | null): { x: number; y: number } {
  const gap = 4 * px, m = { w: menu.w * px, h: menu.h * px }, handles = handleBoxes(frame, px);
  const corner = handles.filter((h) => overlaps(h, { l: control.l - m.w, t: control.t - m.h, r: control.r + m.w, b: control.b + m.h }));
  const lefts = [control.r - m.w, control.l, ...corner.map((h) => h.l - gap - m.w), ...corner.map((h) => h.r + gap)];
  const spots = [control.b + gap, control.t - gap - m.h].flatMap((top) => lefts.map((l) => box(l, top, m)));
  const seen = view ? spots.filter((s) => s.l >= view.l && s.r <= view.r && s.t >= view.t && s.b <= view.b) : [];
  const shown = seen.length ? seen : spots;
  const clear = shown.filter((s) => !handles.some((h) => overlaps(s, h)));
  const pool = clear.length ? clear : shown;
  const cost = (s: Box) => others.filter((o) => overlaps(s, o)).length;
  const best = pool.reduce((a, s) => (cost(s) < cost(a) ? s : a), pool[0]!);
  return { x: (best.l - control.l) / px, y: (best.t - control.t) / px };
}

export const cardVariant = (w: number, h: number, fullH: number): "full" | "compact" | "hint" =>
  w >= CARD_W + 24 && h >= (fullH > 0 ? fullH : FULL_CARD_H) + 24 ? "full" : w >= 240 && h >= 150 ? "compact" : "hint";
