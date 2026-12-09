/**
 * Tailwind 4 at build time (no scanner, no native code): the class tokens the sanitizer kept are the candidates, and
 * `tailwindcss` reads its own CSS files from `tailwindDir` (the installed package folder). The site theme adds the
 * palette as `--color-p1..` (`bg-p1`, `text-p2`), fonts as `--font-f1..f3` (`font-f1`), the display font on headings,
 * and @font-face rules for the copied font files. Output that could load anything remote is refused.
 */
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, isAbsolute } from "node:path";
import { compile } from "tailwindcss";

export class SiteCssError extends Error {}

export interface SiteFontFace {
  /** CSS family name (already reduced to letters, digits, spaces, `_` and `-`). */
  family: string;
  /** Relative to the page: `media/<file>`. */
  src: string;
  format: "woff2" | "woff" | "truetype" | "opentype";
  style: "normal" | "italic";
  /** "100 900" for variable fonts. */
  weight: string;
}

export interface SiteTheme {
  palette: readonly string[];
  /** f1 = display (headings), f2 = text; a missing f2 falls back to f1, both to the default font. */
  families: readonly string[];
  faces: readonly SiteFontFace[];
  /** Default text family (Inter Variable, shipped with the app under OFL). */
  defaultFamily: string;
}

/** The installed tailwindcss package folder, for plain Node (tests). The web app passes its own path. */
export function defaultTailwindDir(): string {
  return dirname(createRequire(import.meta.url).resolve("tailwindcss/package.json"));
}

const STACK = 'ui-sans-serif, system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';
const quoteFamily = (f: string) => `"${f.replace(/[^\p{L}\p{N} _-]/gu, "").trim()}"`;

export function themeCss(theme: SiteTheme): string {
  const def = `${quoteFamily(theme.defaultFamily)}, ${STACK}`;
  const fam = theme.families.slice(0, 3).map((f) => `${quoteFamily(f)}, ${def}`);
  const vars = [
    ...theme.palette.slice(0, 12).map((hex, i) => `  --color-p${i + 1}: ${hex};`),
    ...fam.map((f, i) => `  --font-f${i + 1}: ${f};`),
    `  --font-sans: ${fam[1] ?? fam[0] ?? def};`,
    `  --font-display: ${fam[0] ?? def};`,
  ];
  const faces = theme.faces.map(
    (f) => `@font-face {\n  font-family: ${quoteFamily(f.family)};\n  src: url("${f.src}") format("${f.format}");\n  font-style: ${f.style};\n  font-weight: ${f.weight};\n  font-display: swap;\n}`,
  );
  return `@import "tailwindcss";\n@theme {\n${vars.join("\n")}\n}\n${faces.join("\n")}\n@layer base {\n  h1, h2, h3 { font-family: var(--font-display); }\n  body { -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }\n  img, video { max-width: 100%; }\n}\n`;
}

/** Remote or module references left in CSS (export and build both refuse them). */
export function cssProblems(css: string): string[] {
  const out: string[] = [];
  if (/@import\b/i.test(css)) out.push("CSS @import");
  for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)) {
    const u = m[2]!.trim();
    if (!(u.startsWith("media/") && !u.includes("..")) && !u.startsWith("data:")) out.push(`CSS url(${u.slice(0, 80)})`);
  }
  return out;
}

export async function compileSiteCss(classes: Iterable<string>, theme: SiteTheme, tailwindDir = defaultTailwindDir()): Promise<string> {
  const load = async (id: string, base: string) => {
    const rel = id === "tailwindcss" ? "index.css" : id.replace(/^tailwindcss\//, "").replace(/^\.\//, "");
    const abs = join(id.startsWith(".") ? base : tailwindDir, rel);
    const back = relative(tailwindDir, abs);
    if (back.startsWith("..") || isAbsolute(back) || !abs.endsWith(".css")) throw new SiteCssError(`stylesheet ${id} is not part of tailwindcss`);
    return { path: abs, base: dirname(abs), content: await readFile(abs, "utf8") };
  };
  const compiler = await compile(themeCss(theme), { base: tailwindDir, loadStylesheet: load });
  const css = compiler.build([...classes]);
  const problems = cssProblems(css);
  if (problems.length) throw new SiteCssError(`the site CSS would load something remote: ${problems.slice(0, 3).join(", ")}`);
  return css;
}
