export type Box = { l: number; t: number; r: number; b: number };
export type Size = { w: number; h: number };
export type CompactSide = "above" | "above-start" | "right" | "below" | "below-start" | "left";

export const overlaps = (a: Box, b: Box) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const box = (l: number, t: number, s: Size): Box => ({ l, t, r: l + s.w, b: t + s.h });

const COMPACT_GAP = 12, HANDLE = 18, HANDLE_AIR = 4;
export const FULL_CARD_H = 394;
export const CARD_W = 340;

export function placeCompact(frame: Box, size: Size, px: number, others: readonly Box[]): { side: CompactSide; box: Box } {
  const g = COMPACT_GAP * px, s = { w: size.w * px, h: size.h * px };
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
  const half = (HANDLE / 2 + HANDLE_AIR) * px;
  const xs = [frame.l, (frame.l + frame.r) / 2, frame.r], ys = [frame.t, (frame.t + frame.b) / 2, frame.b];
  const out: Box[] = [];
  for (const x of xs) for (const y of ys) if (x !== xs[1] || y !== ys[1]) out.push({ l: x - half, t: y - half, r: x + half, b: y + half });
  return out;
}

export function placeMenu(control: Box, menu: Size, px: number, frame: Box, others: readonly Box[], view?: Box | null): { x: number; y: number } {
  const gap = 4 * px, m = { w: menu.w * px, h: menu.h * px }, handles = handleBoxes(frame, px);
  const corner = handles.filter((h) => overlaps(h, { l: control.l - m.w, t: control.t - m.h, r: control.r + m.w, b: control.b + m.h }));
  const lefts = [control.r - m.w, control.l, ...corner.map((h) => h.l - gap - m.w), ...corner.map((h) => h.r + gap)];
  const spots: Box[] = [];
  for (const top of [control.b + gap, control.t - gap - m.h]) for (const l of lefts) spots.push(box(l, top, m));
  const seen = view ? spots.filter((s) => s.l >= view.l && s.r <= view.r && s.t >= view.t && s.b <= view.b) : [];
  const shown = seen.length ? seen : spots;
  const clear = shown.filter((s) => !handles.some((h) => overlaps(s, h)));
  const pool = clear.length ? clear : shown;
  const cost = (s: Box) => others.filter((o) => overlaps(s, o)).length;
  const best = pool.reduce((a, s) => (cost(s) < cost(a) ? s : a), pool[0]!);
  return { x: (best.l - control.l) / px, y: (best.t - control.t) / px };
}

export function cardVariant(w: number, h: number, fullH: number): "full" | "compact" | "hint" {
  const need = fullH > 0 ? fullH : FULL_CARD_H;
  return w >= CARD_W + 24 && h >= need + 24 ? "full" : w >= 240 && h >= 150 ? "compact" : "hint";
}
