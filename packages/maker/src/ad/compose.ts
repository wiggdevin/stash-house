import type { AdSpec, AdTemplateId, BrandAsset, NodePlan } from "@stash/schema";

type Box = { x: number; y: number; width: number; height: number };
type Frame = { width: number; height: number };
export const AD_MAX_COMPONENTS = 4;
export type AdLayout = { background: string; plan: NodePlan[] };

const ADVANCE_EM = 0.56;
export function lineCount(text: string, size: number, width: number): number {
  const perLine = Math.max(1, Math.floor(width / (size * ADVANCE_EM)));
  let lines = 0;
  for (const para of text.split("\n")) {
    let len = 0;
    lines++;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const w = word.length;
      if (len === 0) len = w;
      else if (len + 1 + w <= perLine) len += 1 + w;
      else { lines++; len = w; }
      while (len > perLine) { lines++; len -= perLine; }
    }
  }
  return lines;
}

export function fitText(text: string, box: { width: number; height: number }, max: number, min: number, lineHeight: number): { size: number; lines: number } {
  for (let size = Math.floor(max); size > min; size -= Math.max(1, Math.floor(size / 24))) {
    const lines = lineCount(text, size, box.width);
    if (lines * size * lineHeight <= box.height) return { size, lines };
  }
  return { size: min, lines: lineCount(text, min, box.width) };
}

export const AD_TEMPLATES: readonly { id: AdTemplateId; label: string; needsMedia: boolean; hint: string }[] = [
  { id: "overlay", label: "Overlay", needsMedia: true, hint: "Full-bleed background, copy on a scrim" },
  { id: "split", label: "Split", needsMedia: true, hint: "Media on one half, copy on the other" },
  { id: "poster", label: "Poster", needsMedia: false, hint: "Big type on the brand ground" },
  { id: "inset", label: "Inset", needsMedia: true, hint: "Framed media above the copy" },
];

export const defaultTemplate = (hasBackground: boolean, frame: Frame): AdTemplateId => (!hasBackground ? "poster" : frame.width / frame.height >= 1.6 ? "split" : "overlay");

const r2 = (n: number) => Math.round(n * 100) / 100;
const b = (x: number, y: number, width: number, height: number): Box => ({ x: r2(x), y: r2(y), width: r2(Math.max(1, width)), height: r2(Math.max(1, height)) });

export function composeAd(spec: AdSpec, frame: Frame): AdLayout {
  const { width: W, height: H } = frame, short = Math.min(W, H), m = Math.round(short * 0.07), c = spec.colors;
  const font = { fontFamily: spec.font.family, fontItemId: spec.font.fontItemId }, plan: NodePlan[] = [], media = spec.background;
  const asked: AdTemplateId = spec.templateId === "overlay" && W / H >= 3 ? "split" : spec.templateId;
  const template: AdTemplateId = !media && asked !== "poster" ? "poster" : asked;

  const layer = (slot: string, asset: BrandAsset, box: Box, fit: "cover" | "contain", pickRole: "background" | "component", radius = 0) =>
    plan.push({ slot, type: "layer", ...box, asset, fit, pickRole, radius: r2(radius) });
  const rect = (slot: string, box: Box, fill: string, radius = 0, opacity?: number) =>
    plan.push({ slot, type: "shape", shape: "rect", ...box, style: { fill, stroke: null, strokeWidth: 0, radius: r2(radius), ...(opacity === undefined ? {} : { opacity }) } });

  const stack = (region: Box, v: "top" | "center" | "bottom", headMax: number, align: "left" | "center" = "left") => {
    const head = fitText(spec.headline, { width: region.width, height: region.height * (spec.subline || spec.cta ? 0.62 : 1) }, headMax, Math.max(10, short * 0.03), 1.05);
    const headH = head.lines * head.size * 1.05;
    const subSize = Math.round(Math.max(11, Math.min(head.size * 0.4, short * 0.038)));
    const sub = spec.subline ? fitText(spec.subline, { width: region.width, height: Math.max(subSize * 1.35, region.height - headH) * 0.5 }, subSize, 10, 1.35) : null;
    const subH = sub ? sub.lines * sub.size * 1.35 : 0;
    const ctaSize = Math.round(Math.max(11, (sub?.size ?? subSize) * 0.95));
    const ctaH = spec.cta ? Math.round(ctaSize * 2.6) : 0;
    const ctaW = spec.cta ? Math.min(region.width, Math.round(spec.cta.length * ctaSize * ADVANCE_EM + ctaSize * 2.8)) : 0;
    const gap = Math.round(head.size * 0.32);
    const total = headH + (sub ? gap + subH : 0) + (spec.cta ? gap * 1.4 + ctaH : 0);
    let y = Math.max(region.y, v === "top" ? region.y : v === "bottom" ? region.y + region.height - total : region.y + (region.height - total) / 2);
    plan.push({ slot: "ad.headline", type: "text", text: spec.headline, ...b(region.x, y, region.width, headH), style: { ...font, fontSize: head.size, fontWeight: 700, lineHeight: 1.05, letterSpacing: -0.02, color: c.text, align } });
    y += headH;
    if (sub && spec.subline) {
      y += gap;
      plan.push({ slot: "ad.subline", type: "text", text: spec.subline, ...b(region.x, y, region.width, subH), style: { ...font, fontSize: sub.size, fontWeight: 400, lineHeight: 1.35, letterSpacing: 0, color: c.text, align } });
      y += subH;
    }
    if (spec.cta) {
      y += gap * 1.4;
      const x = align === "center" ? region.x + (region.width - ctaW) / 2 : region.x;
      rect("ad.cta.pill", b(x, y, ctaW, ctaH), c.accent, ctaH / 2);
      plan.push({ slot: "ad.cta", type: "text", text: spec.cta, ...b(x, y + (ctaH - ctaSize * 1.3) / 2, ctaW, ctaSize * 1.3), style: { ...font, fontSize: ctaSize, fontWeight: 600, lineHeight: 1.3, letterSpacing: 0, color: c.onAccent, align: "center" } });
    }
  };

  const components = (x: number, y: number, maxW: number, center = false) => {
    const list = spec.components.slice(0, AD_MAX_COMPONENTS);
    if (!list.length) return 0;
    const h = Math.round(short * 0.085), w = Math.min(h * 2, (maxW - (list.length - 1) * h * 0.3) / list.length);
    const x0 = center ? x + (maxW - (list.length * w + (list.length - 1) * h * 0.3)) / 2 : x;
    list.forEach((a, i) => layer(`ad.component.${i}`, a, b(x0 + i * (w + h * 0.3), y, w, h), "contain", "component"));
    return h;
  };

  if (template === "overlay" && media) {
    layer("ad.background", media, b(0, 0, W, H), "cover", "background");
    rect("ad.scrim", b(0, H * 0.38, W, H * 0.62), c.background, 0, 0.78);
    components(m, m, W - 2 * m);
    stack(b(m, H * 0.44, W - 2 * m, H * 0.56 - m), "bottom", short * 0.12);
  } else if (template === "split" && media) {
    if (W >= H) {
      layer("ad.background", media, b(0, 0, W / 2, H), "cover", "background");
      const top = components(W / 2 + m, m, W / 2 - 2 * m), off = top ? top + m * 0.5 : 0;
      stack(b(W / 2 + m, m + off, W / 2 - 2 * m, H - 2 * m - off), "center", Math.min(H * 0.16, W * 0.06));
    } else {
      layer("ad.background", media, b(0, 0, W, H * 0.55), "cover", "background");
      const top = components(m, H * 0.55 + m, W - 2 * m), y = H * 0.55 + m + (top ? top + m * 0.5 : 0);
      stack(b(m, y, W - 2 * m, H - y - m), "top", short * 0.11);
    }
  } else if (template === "inset" && media) {
    const ih = (H - 2 * m) * (W > H ? 1 : 0.56), iw = W > H ? (W - 2 * m) * 0.5 : W - 2 * m;
    layer("ad.background", media, b(m, m, iw, ih), "cover", "background", m * 0.35);
    if (W > H) {
      const top = components(m * 2 + iw, m, W - iw - 3 * m), off = top ? top + m * 0.5 : 0;
      stack(b(m * 2 + iw, m + off, W - iw - 3 * m, H - 2 * m - off), "center", Math.min(H * 0.14, W * 0.055));
    } else {
      stack(b(m, m * 1.6 + ih, W - 2 * m, H - ih - m * 2.6), "top", short * 0.1);
      components(m, H - m - short * 0.085, W - 2 * m);
    }
  } else {
    const comp = spec.components.length ? Math.round(short * 0.085) + m * 0.6 : 0;
    components(m, H - m - short * 0.085, W - 2 * m, W < H);
    stack(b(m, m, W - 2 * m, H - 2 * m - comp), W < H ? "center" : "bottom", short * 0.17, W < H ? "center" : "left");
  }
  return { background: c.background, plan };
}
