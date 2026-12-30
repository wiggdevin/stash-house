import { z } from "zod";

const words = z.array(z.string());
/** What a font is for: the library's own judgement, so a search can put the best one for a job first. */
export const FontPickSchema = z.object({
  /** 0 to 10, how good it is of its kind. */
  score: z.number().min(0).max(10), voice: words, roles: words, bestFor: words, avoid: words, alternativeTo: words,
  pairsWith: z.array(z.object({ itemId: z.string(), family: z.string(), role: z.string().nullable() })),
});
export type FontPick = z.infer<typeof FontPickSchema>;

const WEIGHT_WORDS: [RegExp, number][] = [
  [/hairline|thin/i, 100], [/extra\s*light|ultra\s*light/i, 200], [/semi\s*bold|demi\s*bold/i, 600],
  [/extra\s*bold|ultra\s*bold/i, 800], [/light/i, 300], [/medium/i, 500], [/black|heavy/i, 900], [/bold/i, 700],
];
export const fontLabelWeight = (label: string): number => WEIGHT_WORDS.find(([re]) => re.test(label))?.[1] ?? 400;

interface WeighedFile { label: string; variable: boolean; weight?: string }
const clampWeight = (n: number) => Math.min(1000, Math.max(1, Math.round(n)));
/** The CSS font-weight of a font file: what the library recorded, else its weight axis, else the words in its label. */
export function fontFileWeight(file: WeighedFile, axes: readonly { tag: string; min: number; max: number }[] = []): string {
  if (file.weight) return file.weight;
  if (!file.variable) return String(fontLabelWeight(file.label));
  const wght = axes.find((a) => a.tag === "wght");
  return wght ? `${clampWeight(wght.min)} ${clampWeight(wght.max)}` : "1 1000";
}

/** How far a CSS weight ("400" or "300 700") is from the wanted one; 0 when it covers it. */
export function weightDistance(weight: string, wanted: number): number {
  const [min = 400, max = min] = weight.split(" ").map(Number);
  return wanted < min ? min - wanted : wanted > max ? wanted - max : 0;
}

/**
 * The files that make a family usable when only `max` may ship: variable files first, else a regular, a bold,
 * an italic and a medium, then the rest in their own order.
 */
export function chooseFontFiles<T extends { style: "normal" | "italic"; variable: boolean; weight?: string }>(files: readonly T[], max: number): T[] {
  const variable = files.filter((f) => f.variable), pool = variable.length ? variable : files, out: T[] = [];
  const take = (style: T["style"], wanted: number, within: number) => {
    const best = pool.filter((f) => f.style === style && !out.includes(f)).map((f) => ({ f, d: weightDistance(f.weight ?? "400", wanted) })).sort((a, b) => a.d - b.d)[0];
    if (best && best.d <= within) out.push(best.f);
  };
  take("normal", 400, 1000);
  if (!variable.length) take("normal", 700, 200);
  take("italic", 400, 1000);
  if (!variable.length) take("normal", 500, 100);
  for (const f of pool) if (!out.includes(f)) out.push(f);
  return out.slice(0, max);
}
