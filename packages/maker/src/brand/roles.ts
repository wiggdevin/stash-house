/**
 * Palette roles by contrast maths. Port of stash-library `App/Stash/Sources/Features/Packet/KitThemeLogic.swift`
 * (feat/excalidraw-canvas, our own iOS build): canvas = the kit's neutral page ground, ink = the text colour that
 * reads best on it (app text when below 4.5:1), surface, a secondary ink that still passes 4.5:1, and an accent.
 * Used for brand-kit roles and for theming design-kit details in their own palette.
 */
import { contrast, parseHex, toHex } from "../color";

/** App colours (globals.css white 253, page-dark 14, panel #151515) used when a kit cannot carry text. */
export const APP_LIGHT = "#fdfdfd";
export const APP_DARK = "#0e0e0e";
export const APP_CARD = "#151515";
export const MIN_CONTRAST = 4.5;

export type RoleSwatch = { hex: string; name?: string | null; role?: string | null; usage?: string | readonly string[] | null; token?: string | null };

export type KitRoles = {
  canvas: string;
  ink: string;
  secondaryInk: string;
  surface: string;
  accent: string | null;
  onAccent: string;
  /** Accent text passes 4.5:1 on canvas and surface; otherwise the accent is a fill only. */
  accentReadable: boolean;
  rule: string;
  inkFallback: boolean;
  canvasFallback: boolean;
};

const CANVAS_WORDS = ["background", "canvas", "paper", "page", "bg", "base", "backdrop"];
const INK_WORDS = ["text", "ink", "foreground", "fg", "body", "type", "copy"];
const ACCENT_WORDS = ["accent", "brand", "primary", "button", "cta", "action", "link", "highlight", "signal"];
const SURFACE_WORDS = ["surface", "card", "panel", "elevated"];
const CANVAS_TOKENS = new Set(["canvas", "paper", "page", "background", "bg", "page-bg", "page-background", "ground"]);
const PANEL_NAMES = new Set(["panel", "card", "surface", "elevated", "tile", "chip", "overlay"]);
const COLOUR_ROLES = new Set(["accent", "brand", "semantic", "product-ui", "status", "primary", "secondary"]);

/** sRGB mix, t = 0 keeps `a`. */
export function mix(a: string, b: string, t: number): string {
  const x = parseHex(a);
  const y = parseHex(b);
  return toHex({ r: x.r + (y.r - x.r) * t, g: x.g + (y.g - x.g) * t, b: x.b + (y.b - x.b) * t });
}

/** HSL-style saturation, 0 for greys. */
export function saturation(hex: string): number {
  const { r, g, b } = parseHex(hex);
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const mx = Math.max(R, G, B);
  const mn = Math.min(R, G, B);
  if (mx === 0 || mx === mn) return 0;
  const l = (mx + mn) / 2;
  return (mx - mn) / (1 - Math.abs(2 * l - 1));
}

const words = (s: string | null | undefined) => new Set((s ?? "").toLowerCase().split(/[^a-z]+/).filter(Boolean));
const usageOf = (s: RoleSwatch): string[] => (Array.isArray(s.usage) ? [...s.usage] : typeof s.usage === "string" && s.usage ? [s.usage] : []).map((u) => u.toLowerCase());
const tagged = (s: RoleSwatch, tag: string) => usageOf(s).includes(tag);

/** Whole-word match on the structured fields (role, usage tags, name); prose is never read. */
export function matches(s: RoleSwatch, list: readonly string[]): boolean {
  const role = words(s.role);
  if (list.some((w) => role.has(w))) return true;
  if (usageOf(s).some((u) => list.some((w) => u === w || u.split(" ").includes(w)))) return true;
  const name = words(s.name);
  return list.some((w) => name.has(w));
}

export const isNeutral = (s: RoleSwatch) => !s.role || !COLOUR_ROLES.has(s.role.toLowerCase());
const norm = (hex: string) => toHex(parseHex(hex.slice(0, 7)));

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
  let lo = 0;
  cs.forEach((c, i) => {
    if (saturation(c.hex) < saturation(cs[lo]!.hex)) lo = i;
  });
  return lo;
}

/** Secondary text: the ink moved toward the canvas as far as it can while it still passes 4.5:1 on every ground. */
export function secondaryInk(ink: string, grounds: readonly string[]): string {
  const canvas = grounds[0];
  if (!canvas) return ink;
  for (const t of [0.3, 0.22, 0.15, 0.08]) {
    const soft = mix(ink, canvas, t);
    if (grounds.every((g) => contrast(soft, g) >= MIN_CONTRAST)) return soft;
  }
  return ink;
}

const better = (bg: string) => (contrast(APP_LIGHT, bg) >= contrast(APP_DARK, bg) ? APP_LIGHT : APP_DARK);

export function kitRoles(palette: readonly RoleSwatch[]): KitRoles {
  const cs = palette.flatMap((s) => (/^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s.hex.trim()) ? [{ s, hex: norm(s.hex.trim().startsWith("#") ? s.hex.trim() : `#${s.hex.trim()}`) }] : []));
  if (!cs.length) {
    return { canvas: APP_CARD, ink: APP_LIGHT, secondaryInk: mix(APP_LIGHT, APP_CARD, 0.35), surface: mix(APP_CARD, APP_LIGHT, 0.06), accent: null, onAccent: APP_DARK, accentReadable: false, rule: mix(APP_LIGHT, APP_CARD, 0.8), inkFallback: true, canvasFallback: true };
  }
  let canvas = cs[canvasIndex(cs)]!.hex;
  const best = (pool: typeof cs) => pool.filter((c) => c.hex !== canvas).sort((a, b) => contrast(b.hex, canvas) - contrast(a.hex, canvas))[0]?.hex;
  const textual = cs.filter((c) => tagged(c.s, "text") || matches(c.s, INK_WORDS));
  let ink = best(textual.filter((c) => isNeutral(c.s))) ?? best(textual) ?? best(cs) ?? APP_LIGHT;
  let inkFallback = false;
  let canvasFallback = false;
  if (contrast(ink, canvas) < MIN_CONTRAST) {
    inkFallback = true;
    ink = better(canvas);
    if (contrast(ink, canvas) < MIN_CONTRAST) {
      canvasFallback = true;
      canvas = APP_CARD;
      ink = APP_LIGHT;
    }
  }
  const free = (c: { hex: string }) => c.hex !== canvas && c.hex !== ink;
  const accent =
    cs.find((c) => !isNeutral(c.s) && matches(c.s, ACCENT_WORDS) && free(c))?.hex ??
    cs.find((c) => matches(c.s, ACCENT_WORDS) && free(c) && saturation(c.hex) > 0.25)?.hex ??
    cs.filter((c) => free(c) && saturation(c.hex) > 0.25).sort((a, b) => saturation(b.hex) - saturation(a.hex))[0]?.hex ??
    null;
  const surfacePick = cs.find((c) => isNeutral(c.s) && (tagged(c.s, "surface") || matches(c.s, SURFACE_WORDS)) && free(c) && contrast(ink, c.hex) >= MIN_CONTRAST)?.hex;
  const tint = mix(canvas, ink, 0.06);
  const surface = surfacePick ?? (contrast(ink, tint) >= MIN_CONTRAST ? tint : canvas);
  return {
    canvas,
    ink,
    secondaryInk: secondaryInk(ink, [canvas, surface]),
    surface,
    accent,
    onAccent: accent ? better(accent) : APP_DARK,
    accentReadable: accent ? contrast(accent, canvas) >= MIN_CONTRAST && contrast(accent, surface) >= MIN_CONTRAST : false,
    rule: mix(ink, canvas, 0.8),
    inkFallback,
    canvasFallback,
  };
}
