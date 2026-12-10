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

async function siteCompiler(theme: SiteTheme, tailwindDir: string) {
  const load = async (id: string, base: string) => {
    const rel = id === "tailwindcss" ? "index.css" : id.replace(/^tailwindcss\//, "").replace(/^\.\//, "");
    const abs = join(id.startsWith(".") ? base : tailwindDir, rel);
    const back = relative(tailwindDir, abs);
    if (back.startsWith("..") || isAbsolute(back) || !abs.endsWith(".css")) throw new SiteCssError(`stylesheet ${id} is not part of tailwindcss`);
    return { path: abs, base: dirname(abs), content: await readFile(abs, "utf8") };
  };
  return compile(themeCss(theme), { base: tailwindDir, loadStylesheet: load });
}

export async function compileSiteCss(classes: Iterable<string>, theme: SiteTheme, tailwindDir = defaultTailwindDir()): Promise<string> {
  const compiler = await siteCompiler(theme, tailwindDir);
  const css = compiler.build([...classes]);
  const problems = cssProblems(css);
  if (problems.length) throw new SiteCssError(`the site CSS would load something remote: ${problems.slice(0, 3).join(", ")}`);
  return css;
}

/** Split candidate variants without touching colons inside arbitrary values or selectors. */
export function classSegments(token: string): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0, quote = "";
  for (let i = 0; i < token.length; i++) {
    const c = token[i]!;
    if (c === "\\") { i++; continue; }
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') quote = c;
    else if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (c === ":" && depth === 0) { parts.push(token.slice(start, i)); start = i + 1; }
  }
  parts.push(token.slice(start));
  return parts;
}

interface CssBlock { head: string; declarations: string[]; children: CssBlock[] }

/** A small balanced CSS block reader for compiler output (not arbitrary user CSS). */
function cssBlocks(css: string): CssBlock {
  const root: CssBlock = { head: "", declarations: [], children: [] };
  const stack = [root];
  let start = 0, quote = "", depth = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!;
    if (c === "\\") { i++; continue; }
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "/" && css[i+1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) break;
      if (!css.slice(start, i).trim()) start = end + 2;
      i = end + 1; continue;
    }
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (depth) continue;
    const node = stack[stack.length - 1]!;
    if (c === "{") {
      const child: CssBlock = { head: css.slice(start, i).trim(), declarations: [], children: [] };
      node.children.push(child); stack.push(child); start = i + 1;
    } else if (c === ";" || c === "}") {
      const declaration = css.slice(start, i).trim();
      if (declaration) node.declarations.push(declaration);
      if (c === "}") stack.pop();
      start = i + 1;
    }
  }
  return root;
}

export interface UtilityRule {
  context: string[];
  declarations: { property: string; value: string }[];
  primary: string[];
  shared?: string;
}

/** A composed value reads its channels as top-level terms, not factors nested in calc(). */
function topLevelChannels(value: string): Set<string> {
  const reads = new Set<string>();
  let depth = 0, quote = "";
  for (let i=0; i<value.length; i++) {
    const c = value[i]!;
    if (c === "\\") { i++; continue; }
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && c === "v") {
      const match = /^var\(\s*(--tw-[\w-]+)(?=[,\s)])/.exec(value.slice(i));
      if (match) reads.add(match[1]!);
    }
  }
  return reads;
}

function primaryProperty(declarations: UtilityRule["declarations"], token: string): Pick<UtilityRule, "primary" | "shared"> {
  const props = declarations.map(d => d.property);
  const base = classSegments(token).at(-1)!;
  const meaningful = declarations.filter(d => !(d.property === "content" && d.value === "var(--tw-content)" && !base.replace(/^!/, "").startsWith("content-")));
  const channels = meaningful.filter(d => d.property.startsWith("--tw-")).map(d => d.property);
  // Width utilities forward the style selected elsewhere. A read-only variable declaration is not their primary.
  const ordinary = meaningful.find(d => {
    if (d.property.startsWith("--tw-")) return false;
    const forwarded = /^var\(\s*(--tw-[\w-]+)\s*\)$/.exec(d.value);
    return !forwarded || channels.includes(forwarded[1]!);
  });
  if (ordinary) {
    const reads = topLevelChannels(ordinary.value);
    // Once a rule composes the shared property, all its written channels matter (e.g. scale also sets z).
    if (channels.some(channel => reads.has(channel))) return {primary:[...new Set(channels)],shared:ordinary.property};
    // Keep the existing indirect compositions, such as gradient position through --tw-gradient-stops.
    if (channels.length && ["box-shadow", "transform", "filter", "backdrop-filter", "background-image"].includes(ordinary.property))
      return {primary:[channels[0]!],shared:ordinary.property};
  }
  if (props.includes("font-size")) return {primary:["font-size"]};
  return {primary:[ordinary?.property ?? meaningful[0]?.property ?? props[0]!]};
}

function utilityRules(css: string, token: string): UtilityRule[] {
  const utilities = cssBlocks(css).children.find(n => n.head === "@layer utilities");
  if (!utilities) return [];
  const rules: UtilityRule[] = [];
  const walk = (node: CssBlock, context: string[], selector: boolean) => {
    if (/^@(property|keyframes|font-face)\b/.test(node.head)) return;
    const hasSelector = selector || !node.head.startsWith("@");
    const next = [...context, node.head];
    const declarations = node.declarations.flatMap(d => {
      const m = /^([\w-]+):\s*([\s\S]+)$/.exec(d);
      return m ? [{property:m[1]!, value:m[2]!.replace(/\s*!important$/, "")}] : [];
    });
    if (hasSelector && declarations.length) rules.push({context: next, declarations, ...primaryProperty(declarations, token)});
    for (const child of node.children) walk(child, next, hasSelector);
  };
  for (const child of utilities.children) walk(child, [], false);
  return rules;
}

/** Class names in a selector, unescaped; attribute selectors and quoted text are skipped. */
function selectorClasses(head: string): string[] {
  const out: string[] = [];
  let depth = 0, quote = "";
  for (let i = 0; i < head.length; i++) {
    const c = head[i]!;
    if (c === "\\") { i++; continue; }
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "[") { depth++; continue; }
    if (c === "]") { depth--; continue; }
    if (depth || c !== ".") continue;
    const m = /^(?:\\[0-9a-fA-F]{1,6} ?|\\[^\n]|[A-Za-z0-9_\u0080-￿-])+/.exec(head.slice(i + 1));
    if (!m) continue;
    out.push(m[0].replace(/\\([0-9a-fA-F]{1,6}) ?|\\(.)/g, (_, hex: string | undefined, ch: string | undefined) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : ch!)));
    i += m[0].length;
  }
  return out;
}

/**
 * The candidates that head a generated utility rule (review V3): per rule selector in `@layer utilities`, its longest
 * class (any other class in it comes from that candidate's variant). Null when it is not compiler output (no layer
 * order statement); empty when nothing compiled to a utility.
 */
export function utilityHeads(css: string): Set<string> | null {
  const root = cssBlocks(css);
  if (!root.declarations.includes("@layer theme, base, components, utilities")) return null;
  const out = new Set<string>();
  const utilities = root.children.find(n => n.head === "@layer utilities");
  if (!utilities) return out;
  const walk = (node: CssBlock) => {
    if (!node.head.startsWith("@")) {
      const head = selectorClasses(node.head).sort((a, b) => b.length - a.length)[0];
      if (head) out.add(head);
    }
    node.children.forEach(walk);
  };
  utilities.children.forEach(walk);
  return out;
}

/** Each candidate starts from a fresh compiler; build() is cumulative in Tailwind 4. */
export async function probeUtility(token: string, theme: SiteTheme, tailwindDir = defaultTailwindDir()): Promise<UtilityRule[]> {
  const compiler = await siteCompiler(theme, tailwindDir);
  const empty = compiler.build([]);
  const before = utilityRules(empty, token);
  const rules = utilityRules(compiler.build([token]), token);
  const common = new Set(before.map(r => JSON.stringify(r)));
  return rules.filter(r => !common.has(JSON.stringify(r)));
}
