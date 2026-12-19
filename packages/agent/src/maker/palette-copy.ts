const CLOSE = 16;
const NEUTRAL_SPREAD = 24;
export const EXACT_PALETTE_KINDS: readonly string[] = ["palette", "brand-guideline", "design-kit"];

export function normalHex(c: string): string | null {
  const s = c.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  return /^#[0-9a-f]{6}ff$/.test(s) ? s.slice(0, 7) : null;
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const chromatic = (hex: string) => { const c = rgb(hex); return Math.max(...c) - Math.min(...c) > NEUTRAL_SPREAD; };
const close = (a: string, b: string) => { const x = rgb(a), y = rgb(b); return x.every((v, i) => Math.abs(v - y[i]!) <= CLOSE); };
const distinct = (colors: readonly string[]) => [...new Set(colors.map(normalHex).filter((c): c is string => c !== null))];

export function paletteCopies(siteColors: readonly string[], refColors: readonly string[]): string[] {
  const site = distinct(siteColors).filter(chromatic);
  const hits = distinct(refColors).filter((r) => chromatic(r) && site.some((s) => close(s, r)));
  return hits.length >= 2 ? hits : [];
}

export function paletteCopyWarnings(siteColors: readonly string[], refs: readonly { id: string; kind: string; colors: readonly string[] }[]): string[] {
  return refs.flatMap((r) => {
    if (EXACT_PALETTE_KINDS.includes(r.kind)) return [];
    const hits = paletteCopies(siteColors, r.colors);
    return hits.length ? [`palette closely matches reference ${r.id} (${hits.join(", ")}); derive it unless the person asked for the exact colours`] : [];
  });
}
