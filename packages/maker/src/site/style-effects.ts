import { classSegments, probeUtility, type SiteTheme, type UtilityRule } from "./tailwind";

export const isClassMarker = (token: string) => /^(group|peer)(\/[^/]+)?$/.test(token);

/** Bound the work across both themes, and cache the actual public compiler's results. */
export function utilityProbes(base: SiteTheme, final: SiteTheme, dir?: string) {
  const cache = new Map<string, Map<SiteTheme, Promise<UtilityRule[]>>>();
  return async (token: string, which: "base" | "final" = "final") => {
    const theme = which === "base" ? base : final;
    let entry = cache.get(token);
    if (!entry) {
      if (cache.size >= 256) throw new TooManyProbes();
      cache.set(token, entry = new Map());
    }
    let rules = entry.get(theme);
    if (!rules) { rules = probeUtility(token, theme, dir); entry.set(theme, rules); }
    return rules;
  };
}
export class TooManyProbes extends Error {}

export function competing(a: string, ar: UtilityRule[], b: string, br: UtilityRule[]): boolean {
  if (classSegments(a).slice(0,-1).join(":") !== classSegments(b).slice(0,-1).join(":")) return false;
  const overlap = (r:UtilityRule,s:UtilityRule) =>
    r.primary.some(property => s.primary.includes(property)) ||
    (!!r.shared && !s.shared && s.primary.includes(r.shared)) ||
    (!!s.shared && !r.shared && r.primary.includes(s.shared));
  return ar.some(r => br.some(s => overlap(r,s) && selectorContext(a,r) === selectorContext(b,s)));
}

// Tailwind escapes candidate punctuation in selectors. Compare the selector around the candidate, not its name.
const unescapeCss = (s:string) => s.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g,(_m,hex:string|undefined,char:string|undefined) => hex ? String.fromCodePoint(parseInt(hex,16)) : char ?? "");
const selectorContext = (token:string, rule:UtilityRule) => rule.context.filter(c=>!c.startsWith("@")).map(c=>unescapeCss(c).replace("."+token,".<candidate>")).join(" ");
export function ruleIdentity(token:string, rule: UtilityRule) {
  return JSON.stringify([rule.primary,rule.shared ?? null,selectorContext(token,rule),rule.context.filter(c=>c.startsWith("@"))]);
}
