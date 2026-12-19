import type { BrandRole, BrandSwatch } from "@stash/schema";
import { contrast, hexToOklch, parseHex, toHex } from "../color";

export const APP_LIGHT = "#fdfdfd";
export const APP_DARK = "#0e0e0e";
const APP_CARD = "#151515";
const MIN_CONTRAST = 4.5;
const CLUSTER_DISTANCE = 0.06;

export type RoleSwatch = { hex: string; name?: string | null; role?: string | null; usage?: string | readonly string[] | null; token?: string | null };
export type KitRoles = { canvas: string; ink: string; secondaryInk: string; surface: string; accent: string | null; onAccent: string; accentReadable: boolean; rule: string; inkFallback: boolean; canvasFallback: boolean };
export type Cluster = { hex: string; weight: number; count: number };

const CANVAS_WORDS = ["background", "canvas", "paper", "page", "bg", "base", "backdrop"];
const INK_WORDS = ["text", "ink", "foreground", "fg", "body", "type", "copy"];
const ACCENT_WORDS = ["accent", "brand", "primary", "button", "cta", "action", "link", "highlight", "signal"];
const SURFACE_WORDS = ["surface", "card", "panel", "elevated"];
const CANVAS_TOKENS = new Set(["canvas", "paper", "page", "background", "bg", "page-bg", "page-background", "ground"]);
const PANEL_NAMES = new Set(["panel", "card", "surface", "elevated", "tile", "chip", "overlay"]);
const COLOUR_ROLES = new Set(["accent", "brand", "semantic", "product-ui", "status", "primary", "secondary"]);
const NAMES: Record<BrandRole, string> = { background: "Background", surface: "Surface", text: "Text", muted: "Muted", primary: "Primary", secondary: "Secondary", accent: "Accent", border: "Border" };

export const roleName = (role: BrandRole) => NAMES[role];
export const roleHex = (palette: readonly BrandSwatch[], role: BrandRole, fallback: string): string => palette.find((s) => s.role === role)?.hex ?? fallback;

export function mix(a: string, b: string, t: number): string {
  const x = parseHex(a), y = parseHex(b);
  return toHex({ r: x.r + (y.r - x.r) * t, g: x.g + (y.g - x.g) * t, b: x.b + (y.b - x.b) * t });
}

export function saturation(hex: string): number {
  const { r, g, b } = parseHex(hex);
  const mx = Math.max(r, g, b) / 255, mn = Math.min(r, g, b) / 255;
  return mx === 0 || mx === mn ? 0 : (mx - mn) / (1 - Math.abs(mx + mn - 1));
}

const words = (s: string | null | undefined) => new Set((s ?? "").toLowerCase().split(/[^a-z]+/).filter(Boolean));
const usageOf = (s: RoleSwatch): string[] => (Array.isArray(s.usage) ? [...s.usage] : typeof s.usage === "string" && s.usage ? [s.usage] : []).map((u) => u.toLowerCase());
const tagged = (s: RoleSwatch, tag: string) => usageOf(s).includes(tag);
const isNeutral = (s: RoleSwatch) => !s.role || !COLOUR_ROLES.has(s.role.toLowerCase());
const norm = (hex: string) => toHex(parseHex(hex.slice(0, 7)));
const better = (bg: string) => (contrast(APP_LIGHT, bg) >= contrast(APP_DARK, bg) ? APP_LIGHT : APP_DARK);

export function matches(s: RoleSwatch, list: readonly string[]): boolean {
  const role = words(s.role);
  return list.some((w) => role.has(w)) || usageOf(s).some((u) => list.some((w) => u === w || u.split(" ").includes(w))) || list.some((w) => words(s.name).has(w));
}

function canvasIndex(cs: { s: RoleSwatch; hex: string }[]): number {
  const steps: ((c: { s: RoleSwatch; hex: string }) => boolean)[] = [
    (c) => !!c.s.token && CANVAS_TOKENS.has(c.s.token),
    (c) => isNeutral(c.s) && tagged(c.s, "background") && tagged(c.s, "surface"),
    (c) => isNeutral(c.s) && tagged(c.s, "background"),
    (c) => tagged(c.s, "background"),
    (c) => matches(c.s, CANVAS_WORDS),
  ];
  const doubt = (s: RoleSwatch) => ([...words(s.name)].some((w) => PANEL_NAMES.has(w)) ? 2 : 0) + (usageOf(s)[0] === "background" ? 0 : 1);
  for (const step of steps) {
    const hits = cs.map((c, i) => [c, i] as const).filter(([c]) => step(c));
    if (hits.length) return hits.reduce((best, h) => (doubt(h[0].s) < doubt(best[0].s) ? h : best))[1];
  }
  return cs.reduce((lo, c, i) => (saturation(c.hex) < saturation(cs[lo]!.hex) ? i : lo), 0);
}

export function secondaryInk(ink: string, grounds: readonly string[]): string {
  const canvas = grounds[0];
  if (!canvas) return ink;
  for (const t of [0.3, 0.22, 0.15, 0.08]) {
    const soft = mix(ink, canvas, t);
    if (grounds.every((g) => contrast(soft, g) >= MIN_CONTRAST)) return soft;
  }
  return ink;
}

export function kitRoles(palette: readonly RoleSwatch[]): KitRoles {
  const cs = palette.flatMap((s) => (/^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s.hex.trim()) ? [{ s, hex: norm(s.hex.trim().startsWith("#") ? s.hex.trim() : `#${s.hex.trim()}`) }] : []));
  if (!cs.length) return { canvas: APP_CARD, ink: APP_LIGHT, secondaryInk: mix(APP_LIGHT, APP_CARD, 0.35), surface: mix(APP_CARD, APP_LIGHT, 0.06), accent: null, onAccent: APP_DARK, accentReadable: false, rule: mix(APP_LIGHT, APP_CARD, 0.8), inkFallback: true, canvasFallback: true };
  let canvas = cs[canvasIndex(cs)]!.hex;
  const best = (pool: typeof cs) => pool.filter((c) => c.hex !== canvas).sort((a, b) => contrast(b.hex, canvas) - contrast(a.hex, canvas))[0]?.hex;
  const textual = cs.filter((c) => tagged(c.s, "text") || matches(c.s, INK_WORDS));
  let ink = best(textual.filter((c) => isNeutral(c.s))) ?? best(textual) ?? best(cs) ?? APP_LIGHT;
  let inkFallback = false, canvasFallback = false;
  if (contrast(ink, canvas) < MIN_CONTRAST) {
    inkFallback = true;
    ink = better(canvas);
    if (contrast(ink, canvas) < MIN_CONTRAST) { canvasFallback = true; canvas = APP_CARD; ink = APP_LIGHT; }
  }
  const free = (c: { hex: string }) => c.hex !== canvas && c.hex !== ink;
  const accent = cs.find((c) => !isNeutral(c.s) && matches(c.s, ACCENT_WORDS) && free(c))?.hex
    ?? cs.find((c) => matches(c.s, ACCENT_WORDS) && free(c) && saturation(c.hex) > 0.25)?.hex
    ?? cs.filter((c) => free(c) && saturation(c.hex) > 0.25).sort((a, b) => saturation(b.hex) - saturation(a.hex))[0]?.hex ?? null;
  const surfacePick = cs.find((c) => isNeutral(c.s) && (tagged(c.s, "surface") || matches(c.s, SURFACE_WORDS)) && free(c) && contrast(ink, c.hex) >= MIN_CONTRAST)?.hex;
  const tint = mix(canvas, ink, 0.06);
  const surface = surfacePick ?? (contrast(ink, tint) >= MIN_CONTRAST ? tint : canvas);
  return {
    canvas, ink, secondaryInk: secondaryInk(ink, [canvas, surface]), surface, accent,
    onAccent: accent ? better(accent) : APP_DARK,
    accentReadable: accent ? contrast(accent, canvas) >= MIN_CONTRAST && contrast(accent, surface) >= MIN_CONTRAST : false,
    rule: mix(ink, canvas, 0.8), inkFallback, canvasFallback,
  };
}

export function assignRoles(candidates: readonly RoleSwatch[]): BrandSwatch[] {
  const r = kitRoles(candidates);
  const all = [...new Set(candidates.flatMap((c) => (/^#[0-9a-f]{6}/i.test(c.hex) ? [norm(c.hex)] : [])))];
  const stands = (h: string) => contrast(h, r.canvas) >= 3;
  const primary = r.accent && stands(r.accent) ? r.accent : (all.filter((h) => h !== r.canvas && h !== r.ink && stands(h) && saturation(h) > 0.25).sort((a, b) => saturation(b) - saturation(a))[0] ?? r.ink);
  const used = new Set([r.canvas, r.surface, r.ink, r.secondaryInk, r.rule, primary]);
  const rest = all.filter((h) => !used.has(h)).sort((a, b) => saturation(b) - saturation(a));
  const out: BrandSwatch[] = [
    { name: NAMES.background, hex: r.canvas, role: "background" },
    { name: NAMES.surface, hex: r.surface, role: "surface" },
    { name: NAMES.text, hex: r.ink, role: "text" },
    { name: NAMES.muted, hex: r.secondaryInk, role: "muted" },
    { name: NAMES.border, hex: r.rule, role: "border" },
    { name: NAMES.primary, hex: primary, role: "primary" },
  ];
  rest.slice(0, 6).forEach((hex, i) => out.push({ name: i === 0 ? NAMES.secondary : i === 1 ? NAMES.accent : `${NAMES.accent} ${i}`, hex, role: i === 0 ? "secondary" : "accent" }));
  return out;
}

export function clusterColors(lists: readonly (readonly string[])[], max = 8): Cluster[] {
  const votes = new Map<string, number>();
  for (const list of lists) list.slice(0, 8).forEach((raw, i) => { try { const h = norm(raw); votes.set(h, (votes.get(h) ?? 0) + 1 / (i + 1)); } catch {} });
  const lab = (hex: string) => { const { l, c, h } = hexToOklch(hex); return [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)] as const; };
  const clusters: (Cluster & { at: readonly [number, number, number] })[] = [];
  for (const [hex, w] of [...votes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const at = lab(hex);
    const near = clusters.find((c) => Math.hypot(c.at[0] - at[0], c.at[1] - at[1], c.at[2] - at[2]) < CLUSTER_DISTANCE);
    if (near) { near.weight += w; near.count++; } else clusters.push({ hex, weight: w, count: 1, at });
  }
  return clusters.sort((a, b) => b.weight - a.weight).slice(0, max).map(({ hex, weight, count }) => ({ hex, weight: Math.round(weight * 1000) / 1000, count }));
}
