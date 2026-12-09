/**
 * The brand kit as native nodes on one page frame: title, palette with role, hex and AA labels, type specimen and
 * ramp, logos and components on surface tiles, a button sample and voice words. Laid out on a 1920x1080 grid and
 * scaled to the frame, so any page size works. Every node carries a `slot`, so a re-layout replaces only these.
 */
import type { BrandKitSpec, NodePlan } from "@stash/schema";
import { contrast, readableOn } from "../color";
import { roleHex, roleName } from "./assign";
import { typefaceFor, typeRamp } from "./type";

export const BRAND_PAGE = { width: 1920, height: 1080 } as const;
type Text = Extract<NodePlan, { type: "text" }>;

export type BrandLayout = { background: string; plan: NodePlan[] };

export function brandKitPlan(spec: BrandKitSpec, frame: { width: number; height: number } = BRAND_PAGE): BrandLayout {
  const k = Math.min(frame.width / BRAND_PAGE.width, frame.height / BRAND_PAGE.height);
  const ox = (frame.width - BRAND_PAGE.width * k) / 2;
  const oy = (frame.height - BRAND_PAGE.height * k) / 2;
  const P = (n: number) => Math.round(n * k * 100) / 100;
  const box = (x: number, y: number, w: number, h: number) => ({ x: Math.round((ox + x * k) * 100) / 100, y: Math.round((oy + y * k) * 100) / 100, width: Math.max(1, P(w)), height: Math.max(1, P(h)) });

  const bg = roleHex(spec.palette, "background", "#ffffff");
  const surface = roleHex(spec.palette, "surface", bg);
  const ink = roleHex(spec.palette, "text", readableOn(bg));
  const muted = roleHex(spec.palette, "muted", ink);
  const border = roleHex(spec.palette, "border", muted);
  const primary = roleHex(spec.palette, "primary", ink);
  const display = typefaceFor(spec.typefaces, "display");
  const body = typefaceFor(spec.typefaces, "text");
  const plan: NodePlan[] = [];

  const text = (slot: string, t: string, x: number, y: number, w: number, h: number, o: Partial<Text["style"]> & { size: number }) => {
    const { size, ...rest } = o;
    plan.push({
      slot,
      type: "text",
      text: t,
      ...box(x, y, w, h),
      style: { fontFamily: body.family, fontItemId: body.fontItemId, fontSize: Math.max(4, P(size)), fontWeight: 400, lineHeight: 1.3, letterSpacing: 0, color: ink, align: "left", ...rest },
    });
  };
  const label = (slot: string, t: string, x: number, y: number, w: number) => text(slot, t, x, y, w, 20, { size: 13, fontWeight: 500, letterSpacing: 0.08, color: muted, textTransform: "uppercase" });
  const rect = (slot: string, x: number, y: number, w: number, h: number, fill: string | null, stroke: string | null, radius: number) =>
    plan.push({ slot, type: "shape", shape: "rect", ...box(x, y, w, h), style: { fill, stroke, strokeWidth: stroke ? Math.max(1, P(1)) : 0, radius: P(radius) } });

  // Header
  label("brand.eyebrow", "Brand kit", 96, 72, 600);
  text("brand.title", spec.name, 96, 100, 1100, 96, { size: 72, fontFamily: display.family, fontItemId: display.fontItemId, fontWeight: 700, lineHeight: 1.05, letterSpacing: -0.02 });
  rect("brand.rule", 96, 220, 1728, 1, border, null, 0);

  // Palette: 4 per row, swatch + role/hex/AA line
  label("brand.palette.label", "Colour", 96, 252, 400);
  spec.palette.forEach((s, i) => {
    const x = 96 + (i % 4) * 204;
    const y = 288 + Math.floor(i / 4) * 176;
    plan.push({ slot: `brand.swatch.${i}`, type: "swatch", ...box(x, y, 188, 112), hex: s.hex, label: s.name, swatchRole: s.role });
    const c = contrast(s.hex, bg);
    text(`brand.swatch.${i}.name`, `${roleName(s.role)} · ${s.hex.toUpperCase()}`, x, y + 120, 188, 20, { size: 14, fontWeight: 500 });
    text(`brand.swatch.${i}.aa`, `${c.toFixed(1)}:1 ${c >= 4.5 ? "AA" : c >= 3 ? "AA large" : "fill only"}`, x, y + 142, 188, 18, { size: 12, color: muted });
  });

  // Type
  const tx = 960;
  label("brand.type.label", "Type", tx, 252, 400);
  text("brand.type.display", "Aa", tx, 280, 220, 180, { size: 160, fontFamily: display.family, fontItemId: display.fontItemId, fontWeight: 700, lineHeight: 1, letterSpacing: -0.03 });
  text("brand.type.display.name", `${display.family} · Display`, tx + 240, 312, 600, 28, { size: 22, fontWeight: 500 });
  text("brand.type.text.name", `${body.family} · Text`, tx + 240, 348, 600, 24, { size: 16, color: muted });
  text("brand.type.sample", "The quick brown fox jumps over the lazy dog. 0123456789", tx + 240, 386, 620, 56, { size: 18, lineHeight: 1.45 });
  const steps = typeRamp(spec.baseSize, spec.scaleRatio).filter((s) => ["3xl", "2xl", "xl", "lg", "base", "sm"].includes(s.name)).reverse();
  // Fit the ramp in its 300px column: cap at 64px, then shrink every step together if a steep ratio overflows.
  const capped = steps.map((r) => Math.min(r.size, 64));
  const fit = Math.min(1, (300 - 14 * steps.length) / capped.reduce((a, n) => a + n * 1.25, 0));
  let ry = 480;
  steps.forEach((r, i) => {
    const size = Math.max(8, Math.round(capped[i]! * fit));
    text(`brand.ramp.${r.name}.tag`, `${r.name} ${r.size}`, tx, ry + Math.max(0, size - 18) / 2, 90, 20, { size: 12, color: muted, fontFamily: "Inter Variable", fontItemId: null });
    text(`brand.ramp.${r.name}`, "Make it clear", tx + 100, ry, 760, size * 1.25, { size, fontFamily: r.size >= 24 ? display.family : body.family, fontItemId: r.size >= 24 ? display.fontItemId : body.fontItemId, fontWeight: r.size >= 24 ? 700 : 400, lineHeight: r.lineHeight, letterSpacing: r.tracking });
    ry += size * 1.25 + 14;
  });

  // Logos and components: one tile each across the bottom band
  const band = 852;
  if (spec.assets.length) {
    label("brand.assets.label", "Logos and components", 96, band - 36, 600);
    spec.assets.slice(0, 6).forEach((a, i) => {
      const x = 96 + i * 196;
      rect(`brand.asset.${i}.tile`, x, band, 180, 140, surface, border, spec.radius);
      plan.push({ slot: `brand.asset.${i}`, type: "layer", ...box(x + 16, band + 16, 148, 108), asset: a, fit: "contain", pickRole: a.role === "component" ? "component" : null, radius: 0 });
    });
  }

  // Button sample and voice
  const onPrimary = readableOn(primary);
  rect("brand.button", 1320, band, 220, 56, primary, null, spec.radius);
  text("brand.button.label", "Get started", 1320, band + 16, 220, 24, { size: 17, fontWeight: 600, color: onPrimary, align: "center", lineHeight: 1.4 });
  rect("brand.button.ghost", 1556, band, 220, 56, null, ink, spec.radius);
  text("brand.button.ghost.label", "Learn more", 1556, band + 16, 220, 24, { size: 17, fontWeight: 500, align: "center", lineHeight: 1.4 });
  if (spec.voice.length) {
    label("brand.voice.label", "Voice", 1320, band + 84, 400);
    text("brand.voice", spec.voice.join(" · "), 1320, band + 108, 504, 32, { size: 20, fontFamily: display.family, fontItemId: display.fontItemId, fontWeight: 500 });
  }
  return { background: bg, plan };
}
