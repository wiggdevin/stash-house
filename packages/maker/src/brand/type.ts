import type { BrandTypeface } from "@stash/schema";

export type FontOption = { itemId: string; family: string };
type RampStep = { name: string; size: number; lineHeight: number; tracking: number };

export const FALLBACK_FAMILY = "Inter Variable";
const SKIP = new Set(["custom", "unknown", "system", "systemui", "sansserif", "serif"]);
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

export function safeFamily(name: string): string | null {
  const s = name.replace(/[^\p{L}\p{N} ._-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 120);
  return s && !SKIP.has(key(s)) ? s : null;
}

export function pickTypefaces(named: readonly string[], fonts: readonly FontOption[], explicit: readonly FontOption[] = []): BrandTypeface[] {
  const byKey = new Map(fonts.map((f) => [key(f.family), f]));
  const counts = new Map<string, { family: string; n: number; first: number }>();
  named.forEach((raw, i) => {
    const family = safeFamily(raw);
    if (!family) return;
    const k = key(family), c = counts.get(k) ?? { family, n: 0, first: i };
    c.n++;
    counts.set(k, c);
  });
  const ranked = [...counts.entries()].sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first).map(([k, c]) => byKey.get(k) ?? { itemId: null, family: c.family });
  const chosen: { itemId: string | null; family: string }[] = [];
  for (const f of [...explicit, ...ranked]) {
    const family = safeFamily(f.family);
    if (family && !chosen.some((c) => key(c.family) === key(family))) chosen.push({ itemId: f.itemId, family });
  }
  const isMono = (f: string) => /\bmono\b|code/i.test(f);
  const sans = chosen.filter((c) => !isMono(c.family)), mono = chosen.find((c) => isMono(c.family));
  const display = sans[0] ?? { itemId: null, family: FALLBACK_FAMILY }, text = sans[1] ?? display;
  return [
    { role: "display", family: display.family, fontItemId: display.itemId, weights: [500, 700] },
    { role: "text", family: text.family, fontItemId: text.itemId, weights: [400, 500] },
    ...(mono ? [{ role: "mono" as const, family: mono.family, fontItemId: mono.itemId, weights: [400] }] : []),
  ];
}

const STEPS: [string, number][] = [["xs", -2], ["sm", -1], ["base", 0], ["lg", 1], ["xl", 2], ["2xl", 3], ["3xl", 4], ["4xl", 5], ["display", 6]];

export const typeRamp = (base: number, ratio: number): RampStep[] =>
  STEPS.map(([name, step]) => {
    const size = Math.round(base * ratio ** step);
    return { name, size, lineHeight: size <= 20 ? 1.5 : size <= 32 ? 1.3 : size <= 48 ? 1.15 : 1.05, tracking: size >= 40 ? -0.02 : size >= 28 ? -0.01 : 0 };
  });

export const typefaceFor = (faces: readonly BrandTypeface[], role: BrandTypeface["role"]) => faces.find((f) => f.role === role) ?? faces[0]!;
