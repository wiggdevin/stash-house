import { classSegments, type UtilityRule } from "./tailwind";

const COLOR_PREFIX = /^(?:bg|text|border(?:-[trblxyse])?|divide(?:-[xy])?|outline|ring(?:-offset)?|inset-ring|shadow|inset-shadow|decoration|accent|caret|fill|stroke|from|via|to|placeholder)$/;
const NAMED = /^(?:white|black|transparent|current|inherit|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|taupe|mauve|mist|olive)-(?:50|[1-9]00|950))$/;
const COLOR_PROPERTY = /^(?:color|background(?:-image|-color)?|border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?-color|(?:accent|caret|outline|column-rule|text-decoration|text-emphasis|stop|flood|lighting)-color|fill|stroke)$/;
const GRADIENT = /^(?:repeating-)?(?:linear|radial|conic)-gradient\(/i;
const HEX = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i;

export function normalizedRgb(value: string): string {
  const hex = value.slice(1);
  return "#" + (hex.length <= 4 ? hex.slice(0, 3).split("").map((c) => c + c).join("") : hex.slice(0, 6)).toUpperCase();
}

interface Literal { rgb: string; alpha: string; start: number; end: number; safe: boolean }
interface ColourToken { literals: Literal[]; supported: boolean; named: boolean; opacity?: string | null }

function opacityValue(opacity: string): number {
  const inner = /^\[(.*)\]$/.exec(opacity)?.[1];
  if (inner === undefined) return /^\d+(?:\.\d+)?$/.test(opacity) ? Number(opacity) / 100 : NaN;
  const m = /^(\d*\.?\d+)(%?)$/.exec(inner.trim());
  return m ? Number(m[1]) / (m[2] ? 100 : 1) : NaN;
}

export const translucentUse = (literal: { alpha: string }, opacity: string | null | undefined): boolean =>
  (literal.alpha !== "" && literal.alpha.toLowerCase() !== "ff") || (opacity != null && !(opacityValue(opacity) >= 1));

export function paletteToken(token: string): { index: number; opacity: string | null } | null {
  const m = /^(.+)-p(\d{1,2})(?:\/(\d+(?:\.\d+)?|\[[^\]]+\]))?$/.exec(classSegments(token).at(-1)!.replace(/^!|!$/g, ""));
  if (!m || !COLOR_PREFIX.test(m[1]!)) return null;
  const n = Number(m[2]);
  return n >= 1 && n <= 12 ? { index: n - 1, opacity: m[3] ?? null } : null;
}

export function colourToken(token: string): ColourToken {
  const segment = classSegments(token).at(-1)!, base = segment.replace(/^!|!$/g, "");
  const bracket = base.indexOf("-["), empty = { literals: [], supported: false, named: false };
  const arbitraryProperty = /^\[([a-z-]+):/.exec(base);
  if (arbitraryProperty && !COLOR_PROPERTY.test(arbitraryProperty[1]!)) return empty;
  if (bracket < 0 && !arbitraryProperty) {
    return { ...empty, named: base.split("/")[0]!.split("-").some((_, i, parts) => i > 0 && COLOR_PREFIX.test(parts.slice(0, i).join("-")) && NAMED.test(parts.slice(i).join("-"))) };
  }
  if (!arbitraryProperty && !COLOR_PREFIX.test(base.slice(0, bracket))) return empty;
  const open = arbitraryProperty ? 0 : bracket + 1;
  let depth = 0, quote = "", close = -1;
  for (let i = open; i < base.length; i++) {
    const c = base[i]!;
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "[" || c === "(") depth++;
    if (c === "]" || c === ")") depth--;
    if (depth === 0) { close = i; break; }
    if (depth < 0) return empty;
  }
  if (close < 0) return empty;
  const valueStart = arbitraryProperty ? arbitraryProperty[0].length : open + 1;
  const value = base.slice(valueStart, close);
  if (!arbitraryProperty && /^(?:length|size|position|number|percentage|angle|vector|family-name|generic-name|url):/.test(value)) return empty;
  const typed = value.replace(/^(?:color|image):/, "");
  const plain = HEX.test(typed) && !value.startsWith("image:") && arbitraryProperty?.[1] !== "background-image";
  const gradient = GRADIENT.test(typed);
  const offset = token.length - segment.length + (segment.startsWith("!") ? 1 : 0) + valueStart;
  const literals: Literal[] = [], functions: { name: string; comma: boolean }[] = [];
  quote = "";
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (quote) { if (c === quote) quote = ""; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "(") { functions.push({ name: /([a-z-]+)$/i.exec(value.slice(0, i))?.[1]?.toLowerCase() ?? "", comma: false }); continue; }
    if (c === ")") { functions.pop(); continue; }
    if (c === "," && functions.length) { functions.at(-1)!.comma = true; continue; }
    if (functions.some((f) => f.name === "var" && !f.comma)) continue;
    if (c !== "#" || (i && /[a-zA-Z0-9#-]/.test(value[i - 1]!))) continue;
    const m = /^#[a-zA-Z0-9-]+/.exec(value.slice(i));
    if (!m || !HEX.test(m[0])) continue;
    const raw = m[0].slice(1), alpha = raw.length === 4 ? raw[3]!.repeat(2) : raw.length === 8 ? raw.slice(6) : "";
    const safe = plain || (gradient && functions.length === 1 && GRADIENT.test(functions[0]!.name + "("));
    literals.push({ rgb: normalizedRgb(m[0]), alpha, start: offset + i, end: offset + i + m[0].length, safe });
    i += m[0].length - 1;
  }
  const opacity = /^\/(\d+(?:\.\d+)?|\[[^\]]+\])$/.exec(base.slice(close + 1))?.[1] ?? null;
  return { literals, supported: literals.length > 0 && literals.every((l) => l.safe), named: false, opacity };
}

export function hexLiterals(token: string): { rgb: string; start: number }[] {
  const segment = classSegments(token).at(-1)!, offset = token.length - segment.length;
  const unquoted = segment.replace(/'[^']*'|"[^"]*"/g, (q) => " ".repeat(q.length));
  return [...unquoted.matchAll(/(?<![a-zA-Z0-9#/-])#[a-zA-Z0-9-]+/g)].filter((m) => HEX.test(m[0])).map((m) => ({ rgb: normalizedRgb(m[0]), start: offset + m.index! }));
}

export function rewriteColourToken(token: string, mapping: ReadonlyMap<string, string>): { token: string; matches: string[]; supported: boolean } {
  const matches: string[] = [];
  let next = token, supported = true;
  for (const l of [...colourToken(token).literals].reverse()) {
    const to = mapping.get(l.rgb);
    if (!to) continue;
    matches.push(l.rgb);
    if (!l.safe) supported = false;
    next = next.slice(0, l.start) + to + l.alpha + next.slice(l.end);
  }
  return { token: next, matches, supported };
}

export const colourBearingRules = (rules: UtilityRule[]): UtilityRule[] =>
  rules.filter((r) => r.declarations.some((d) => /(?:^color$|(?:^|-)color$|^fill$|^stroke$|^background(?:-image)?$|^--tw-gradient-(?:from|via|to)$)/.test(d.property)));
