/** Typefaces and the type ramp of a brand kit. Library typeface names are untrusted text: only safe characters stay. */
import type { BrandTypeface } from "@stash/schema";

export type FontOption = { itemId: string; family: string };
export type RampStep = { name: string; size: number; lineHeight: number; tracking: number };

export const FALLBACK_FAMILY = "Inter Variable";
const SKIP = new Set(["custom", "unknown", "system", "systemui", "sansserif", "serif"]);
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A family name the schema accepts (letters, digits, space, dot, dash, underscore), or null. */
export function safeFamily(name: string): string | null {
  const s = name.replace(/[^\p{L}\p{N} ._-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 120);
  return s && !SKIP.has(key(s)) ? s : null;
}

const isMono = (family: string) => /\bmono\b|code/i.test(family);

/**
 * Display, text and (when named) mono faces. Explicit fonts win in order (display, text); otherwise the most named
 * typefaces of the sources, matched to library font items by name. Unmatched names keep their name with no file.
 */
export function pickTypefaces(named: readonly string[], fonts: readonly FontOption[], explicit: readonly FontOption[] = []): BrandTypeface[] {
  const byKey = new Map(fonts.map((f) => [key(f.family), f]));
  const counts = new Map<string, { family: string; n: number; first: number }>();
  named.forEach((raw, i) => {
    const family = safeFamily(raw);
    if (!family) return;
    const k = key(family);
    const c = counts.get(k) ?? { family, n: 0, first: i };
    c.n++;
    counts.set(k, c);
  });
  const ranked = [...counts.entries()].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first).map(([k, c]) => byKey.get(k) ?? { itemId: null, family: c.family });
  const chosen: { itemId: string | null; family: string }[] = [];
  for (const f of [...explicit, ...ranked]) {
    const family = safeFamily(f.family);
    if (family && !chosen.some((c) => key(c.family) === key(family))) chosen.push({ itemId: f.itemId, family });
  }
  const sans = chosen.filter((c) => !isMono(c.family));
  const mono = chosen.find((c) => isMono(c.family));
  const display = sans[0] ?? { itemId: null, family: FALLBACK_FAMILY };
  const text = sans[1] ?? display;
  const out: BrandTypeface[] = [
    { role: "display", family: display.family, fontItemId: display.itemId, weights: [500, 700] },
    { role: "text", family: text.family, fontItemId: text.itemId, weights: [400, 500] },
  ];
  if (mono) out.push({ role: "mono", family: mono.family, fontItemId: mono.itemId, weights: [400] });
  return out;
}

const STEPS: [string, number][] = [
  ["xs", -2],
  ["sm", -1],
  ["base", 0],
  ["lg", 1],
  ["xl", 2],
  ["2xl", 3],
  ["3xl", 4],
  ["4xl", 5],
  ["display", 6],
];

/** Modular scale: size = base × ratio^step, rounded to whole px; tighter lines and tracking as type grows. */
export function typeRamp(base: number, ratio: number): RampStep[] {
  return STEPS.map(([name, step]) => {
    const size = Math.round(base * ratio ** step);
    const lineHeight = size <= 20 ? 1.5 : size <= 32 ? 1.3 : size <= 48 ? 1.15 : 1.05;
    const tracking = size >= 40 ? -0.02 : size >= 28 ? -0.01 : 0;
    return { name, size, lineHeight, tracking };
  });
}

export const typefaceFor = (faces: readonly BrandTypeface[], role: BrandTypeface["role"]) => faces.find((f) => f.role === role) ?? faces[0]!;
