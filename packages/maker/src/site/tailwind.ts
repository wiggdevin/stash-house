import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative } from "node:path";
import { compile } from "tailwindcss";
import { IOS_ICON_CLASS, IOS_ICON_FACE, IOS_ICON_UTILITY } from "./icons";

export class SiteCssError extends Error {}
export class TooManyProbes extends Error {}
export interface SiteFontFace { family: string; src: string; format: "woff2" | "woff" | "truetype" | "opentype"; style: "normal" | "italic"; weight: string; }
export interface SiteTheme { palette: readonly string[]; families: readonly string[]; faces: readonly SiteFontFace[]; defaultFamily: string; }
export interface UtilityRule { context: string[]; declarations: { property: string; value: string }[]; primary: string[]; shared?: string; }

export const defaultTailwindDir = (): string => dirname(createRequire(import.meta.url).resolve("tailwindcss/package.json"));
export const isClassMarker = (token: string) => /^(group|peer)(\/[^/]+)?$/.test(token);
const STACK = 'ui-sans-serif, system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';
const quoteFamily = (f: string) => `"${f.replace(/[^\p{L}\p{N} _-]/gu, "").trim()}"`;
const unescapeCss = (s: string) => s.replace(/\\([0-9a-fA-F]{1,6}) ?|\\(.)/g, (_, hex: string | undefined, ch: string | undefined) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : ch ?? ""));

export function themeCss(theme: SiteTheme): string {
  const def = `${quoteFamily(theme.defaultFamily)}, ${STACK}`, fam = theme.families.slice(0, 3).map((f) => `${quoteFamily(f)}, ${def}`);
  const vars = [...theme.palette.slice(0, 12).map((hex, i) => `  --color-p${i + 1}: ${hex};`), ...fam.map((f, i) => `  --font-f${i + 1}: ${f};`), `  --font-sans: ${fam[1] ?? fam[0] ?? def};`, `  --font-display: ${fam[0] ?? def};`];
  const faces = theme.faces.map((f) => `@font-face {\n  font-family: ${quoteFamily(f.family)};\n  src: url("${f.src}") format("${f.format}");\n  font-style: ${f.style};\n  font-weight: ${f.weight};\n  font-display: swap;\n}`);
  return `@import "tailwindcss";\n@theme {\n${vars.join("\n")}\n}\n${faces.join("\n")}\n${IOS_ICON_UTILITY}\n@layer base {\n  h1, h2, h3 { font-family: var(--font-display); }\n  body { -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }\n  img, video { max-width: 100%; }\n}\n`;
}
export function cssProblems(css: string): string[] {
  const out: string[] = /@import\b/i.test(css) ? ["CSS @import"] : [];
  for (const m of css.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)) {
    const u = m[2]!.trim();
    if (!(u.startsWith("media/") && !u.includes("..")) && !u.startsWith("data:")) out.push(`CSS url(${u.slice(0, 80)})`);
  }
  return out;
}
const siteCompiler = (theme: SiteTheme, tailwindDir: string) => compile(themeCss(theme), {
  base: tailwindDir,
  loadStylesheet: async (id: string, base: string) => {
    const abs = join(id.startsWith(".") ? base : tailwindDir, id === "tailwindcss" ? "index.css" : id.replace(/^tailwindcss\//, "").replace(/^\.\//, "")), back = relative(tailwindDir, abs);
    if (back.startsWith("..") || isAbsolute(back) || !abs.endsWith(".css")) throw new SiteCssError(`stylesheet ${id} is not part of tailwindcss`);
    return { path: abs, base: dirname(abs), content: await readFile(abs, "utf8") };
  },
});
export async function compileSiteCss(classes: Iterable<string>, theme: SiteTheme, tailwindDir = defaultTailwindDir()): Promise<string> {
  const used = [...classes], css = (await siteCompiler(theme, tailwindDir)).build(used) + (used.some(isIosIconClass) ? IOS_ICON_FACE : ""), problems = cssProblems(css);
  if (problems.length) throw new SiteCssError(`the site CSS would load something remote: ${problems.slice(0, 3).join(", ")}`);
  return css;
}

function scanTopLevel(s: string, open: string, close: string, onChar: (c: string, i: number) => number | void, comments?: (i: number, end: number) => void): void {
  let depth = 0, quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\\") { i++; continue; }
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (comments && c === "/" && s[i + 1] === "*") { const end = s.indexOf("*/", i + 2); if (end < 0) break; comments(i, end + 2); i = end + 1; continue; }
    if (open.includes(c)) { depth++; continue; }
    if (close.includes(c)) { depth--; continue; }
    if (!depth) { const skip = onChar(c, i); if (skip) i += skip; }
  }
}

export function classSegments(token: string): string[] {
  const parts: string[] = [];
  let start = 0;
  scanTopLevel(token, "[(", "])", (c, i) => { if (c === ":") { parts.push(token.slice(start, i)); start = i + 1; } });
  parts.push(token.slice(start));
  return parts;
}
export const isIosIconClass = (token: string): boolean => token.includes(IOS_ICON_CLASS) && classSegments(token).at(-1)!.replace(/^!|!$/g, "") === IOS_ICON_CLASS;
interface CssBlock { head: string; declarations: string[]; children: CssBlock[] }
function cssBlocks(css: string): CssBlock {
  const root: CssBlock = { head: "", declarations: [], children: [] }, stack = [root];
  let start = 0;
  scanTopLevel(css, "[(", "])", (c, i) => {
    const node = stack.at(-1)!;
    if (c === "{") { const child: CssBlock = { head: css.slice(start, i).trim(), declarations: [], children: [] }; node.children.push(child); stack.push(child); start = i + 1; }
    else if (c === ";" || c === "}") { const d = css.slice(start, i).trim(); if (d) node.declarations.push(d); if (c === "}") stack.pop(); start = i + 1; }
  }, (i, end) => { if (!css.slice(start, i).trim()) start = end; });
  return root;
}
function topLevelChannels(value: string): Set<string> {
  const reads = new Set<string>();
  scanTopLevel(value, "(", ")", (c, i) => { if (c === "v") { const m = /^var\(\s*(--tw-[\w-]+)(?=[,\s)])/.exec(value.slice(i)); if (m) reads.add(m[1]!); } });
  return reads;
}
function primaryProperty(declarations: UtilityRule["declarations"], token: string): Pick<UtilityRule, "primary" | "shared"> {
  const props = declarations.map((d) => d.property), base = classSegments(token).at(-1)!;
  const meaningful = declarations.filter((d) => !(d.property === "content" && d.value === "var(--tw-content)" && !base.replace(/^!/, "").startsWith("content-")));
  const channels = meaningful.filter((d) => d.property.startsWith("--tw-")).map((d) => d.property);
  const ordinary = meaningful.find((d) => !d.property.startsWith("--tw-") && (!( /^var\(\s*(--tw-[\w-]+)\s*\)$/.test(d.value)) || channels.includes(/^var\(\s*(--tw-[\w-]+)\s*\)$/.exec(d.value)![1]!)));
  if (ordinary) {
    if (channels.some((c) => topLevelChannels(ordinary.value).has(c))) return { primary: [...new Set(channels)], shared: ordinary.property };
    if (channels.length && ["box-shadow", "transform", "filter", "backdrop-filter", "background-image"].includes(ordinary.property)) return { primary: [channels[0]!], shared: ordinary.property };
  }
  return { primary: [props.includes("font-size") ? "font-size" : (ordinary?.property ?? meaningful[0]?.property ?? props[0]!)] };
}
function utilityRules(css: string, token: string): UtilityRule[] {
  const utilities = cssBlocks(css).children.find((n) => n.head === "@layer utilities"), rules: UtilityRule[] = [];
  if (!utilities) return rules;
  const walk = (node: CssBlock, context: string[], selector: boolean) => {
    if (/^@(property|keyframes|font-face)\b/.test(node.head)) return;
    const hasSelector = selector || !node.head.startsWith("@"), next = [...context, node.head];
    const declarations = node.declarations.flatMap((d) => { const m = /^([\w-]+):\s*([\s\S]+)$/.exec(d); return m ? [{ property: m[1]!, value: m[2]!.replace(/\s*!important$/, "") }] : []; });
    if (hasSelector && declarations.length) rules.push({ context: next, declarations, ...primaryProperty(declarations, token) });
    node.children.forEach((c) => walk(c, next, hasSelector));
  };
  utilities.children.forEach((c) => walk(c, [], false));
  return rules;
}
function selectorClasses(head: string): string[] {
  const out: string[] = [];
  scanTopLevel(head, "[", "]", (c, i) => {
    if (c !== ".") return;
    const m = /^(?:\\[0-9a-fA-F]{1,6} ?|\\[^\n]|[A-Za-z0-9_\u0080-\uffff-])+/.exec(head.slice(i + 1));
    if (m) { out.push(unescapeCss(m[0])); return m[0].length; }
  });
  return out;
}
export function utilityHeads(css: string): Set<string> | null {
  const root = cssBlocks(css);
  if (!root.declarations.includes("@layer theme, base, components, utilities")) return null;
  const out = new Set<string>(), walk = (node: CssBlock) => {
    if (!node.head.startsWith("@")) { const head = selectorClasses(node.head).sort((a, b) => b.length - a.length)[0]; if (head) out.add(head); }
    node.children.forEach(walk);
  };
  root.children.find((n) => n.head === "@layer utilities")?.children.forEach(walk);
  return out;
}
export async function probeUtility(token: string, theme: SiteTheme, tailwindDir = defaultTailwindDir()): Promise<UtilityRule[]> {
  const compiler = await siteCompiler(theme, tailwindDir), common = new Set(utilityRules(compiler.build([]), token).map((r) => JSON.stringify(r)));
  return utilityRules(compiler.build([token]), token).filter((r) => !common.has(JSON.stringify(r)));
}
export function utilityProbes(base: SiteTheme, final: SiteTheme, dir?: string) {
  const cache = new Map<string, Map<SiteTheme, Promise<UtilityRule[]>>>();
  return async (token: string, which: "base" | "final" = "final") => {
    const theme = which === "base" ? base : final;
    let entry = cache.get(token);
    if (!entry) { if (cache.size >= 256) throw new TooManyProbes(); cache.set(token, (entry = new Map())); }
    return entry.get(theme) ?? (entry.set(theme, probeUtility(token, theme, dir)), entry.get(theme)!);
  };
}
const selectorContext = (token: string, rule: UtilityRule) => rule.context.filter((c) => !c.startsWith("@")).map((c) => unescapeCss(c).replace("." + token, ".<candidate>")).join(" ");
export const ruleIdentity = (token: string, rule: UtilityRule) => JSON.stringify([rule.primary, rule.shared ?? null, selectorContext(token, rule), rule.context.filter((c) => c.startsWith("@"))]);
export function competing(a: string, ar: UtilityRule[], b: string, br: UtilityRule[]): boolean {
  if (classSegments(a).slice(0, -1).join(":") !== classSegments(b).slice(0, -1).join(":")) return false;
  const overlap = (r: UtilityRule, s: UtilityRule) => r.primary.some((p) => s.primary.includes(p)) || (!!r.shared && !s.shared && s.primary.includes(r.shared)) || (!!s.shared && !r.shared && r.primary.includes(s.shared));
  return ar.some((r) => br.some((s) => overlap(r, s) && selectorContext(a, r) === selectorContext(b, s)));
}
