import { z } from "zod";

const words = z.array(z.string());
/** What a font is for: the library's own judgement, so a search can put the best one for a job first. */
export const FontPickSchema = z.object({
  /** 0 to 10, how good it is of its kind. */
  score: z.number().min(0).max(10), voice: words, roles: words, bestFor: words, avoid: words, alternativeTo: words,
  pairsWith: z.array(z.object({ itemId: z.string(), family: z.string(), role: z.string().nullable() })),
});
export type FontPick = z.infer<typeof FontPickSchema>;

/** A CSS font-weight: "700", or "300 800" for a variable file. */
const validWeight = (v: string): boolean => {
  if (!/^\d{1,4}( \d{1,4})?$/.test(v)) return false;
  const [min, max = min] = v.split(" ").map(Number);
  return min! >= 1 && max! <= 1000 && min! <= max!;
};
export const FontWeightSchema = z.string().refine(validWeight, "a font weight is 1 to 1000, or two of them, lowest first");

const WEIGHT_WORDS: [RegExp, number][] = [
  [/\bregular\b/i, 400], [/hairline|thin/i, 100], [/(?:extra|ultra)[\s_-]*light/i, 200], [/(?:semi|demi)[\s_-]*bold/i, 600],
  [/(?:extra|ultra)[\s_-]*bold/i, 800], [/light/i, 300], [/medium/i, 500], [/black|heavy/i, 900], [/bold/i, 700],
];
export const fontLabelWeight = (label: string): number =>
  WEIGHT_WORDS.find(([re]) => re.test(label))?.[1] ?? Number(/(?:^|[\s_-])([1-9]00)(?=$|[\s_.-])/.exec(label)?.[1] ?? 400);

const clampWeight = (n: number) => Math.min(1000, Math.max(1, Math.round(n)));
/** The CSS font-weight of a font file: what the library recorded, else its weight axis, else the words in its label. */
export function fontFileWeight(file: { label: string; variable: boolean; weight?: string }, axes: readonly { tag: string; min: number; max: number }[] = []): string {
  if (file.weight && validWeight(file.weight)) return file.weight;
  if (!file.variable) return String(fontLabelWeight(file.label));
  const wght = axes.find((a) => a.tag === "wght");
  return wght ? `${clampWeight(wght.min)} ${clampWeight(wght.max)}` : "1 1000";
}

/** How far a CSS weight ("400" or "300 700") is from the wanted one; 0 when it covers it. */
export function weightDistance(weight: string, wanted: number): number {
  const [min = 400, max = min] = weight.split(" ").map(Number);
  return wanted < min ? min - wanted : wanted > max ? wanted - max : 0;
}

const FORMATS = ["woff2", "woff", "otf", "ttf"];
/**
 * The files that make a family usable when only `max` may ship: a regular, a bold, an italic and a medium, then the
 * rest in their own order. A style that has a variable file needs no others, and one weight ships in one format.
 */
export function chooseFontFiles<T extends { style: "normal" | "italic"; variable: boolean; weight?: string; format?: string }>(files: readonly T[], max: number): T[] {
  const variable = new Set(files.filter((f) => f.variable).map((f) => f.style));
  const rank = (f: T) => FORMATS.indexOf(f.format ?? ""), same = (a: T, b: T) => a.style === b.style && a.weight !== undefined && a.weight === b.weight;
  const pool = files.filter((f, i) => (f.variable || !variable.has(f.style)) && !files.some((o, j) => o !== f && o.variable === f.variable && same(o, f) && (rank(o) < rank(f) || (rank(o) === rank(f) && j < i))));
  const out: T[] = [];
  const take = (style: T["style"], wanted: number, within: number) => {
    const best = pool.filter((f) => f.style === style && !out.includes(f)).map((f) => ({ f, d: weightDistance(f.weight ?? "400", wanted) })).sort((a, b) => a.d - b.d)[0];
    if (best && best.d <= within) out.push(best.f);
  };
  take("normal", 400, 1000);
  if (!variable.has("normal")) take("normal", 700, 200);
  take("italic", 400, 1000);
  if (!variable.has("normal")) take("normal", 500, 100);
  for (const f of pool) if (!out.includes(f)) out.push(f);
  return out.slice(0, max);
}
