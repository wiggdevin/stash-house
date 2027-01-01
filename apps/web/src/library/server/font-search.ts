import type { ItemSummary } from "@stash/schema";

/** Below this many fonts holding every word, a font search also shows the ones holding most of them. */
export const FONT_SHORTLIST = 5;

const PLAIN = new Set(["a", "an", "and", "as", "at", "by", "for", "in", "like", "of", "on", "or", "the", "to", "with", "font", "fonts", "font-family", "typeface", "typefaces", "type", "use", "best", "good", "great"]);
const ROLE_WORDS: Record<string, string> = {
  heading: "headline", header: "headline", title: "headline", display: "headline", hero: "headline",
  body: "text", paragraph: "text", reading: "text", copy: "text", interface: "ui", app: "ui", dashboard: "ui",
  monospace: "code", monospaced: "code", coding: "code", wordmark: "logo", caption: "label", button: "ui",
};
/** Words too general to count against a font when its "avoid" notes hold them. */
const NO_WARNING = new Set(["brand", "text", "type", "size", "design", "small", "large", "long", "anything", "very", "page", "site"]);

const stem = (w: string) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
const wordsOf = (parts: readonly string[], fold: Fold) => fold(parts.join(" ")).split(/[^\p{L}\p{N}-]+/u).filter(Boolean).map(stem);
// A short ending may differ ("toy", "toys"); "editor" must not find "editorial".
const holds = (own: readonly string[], w: string) => own.some((o) => o === w || (w.length >= 4 && o.startsWith(w) && o.length - w.length <= 2));
/** Decorative fonts that only suit a word or two: they lead only when the search asks for one. */
const ACCENT_WORDS = new Set(["accent", "script", "signature", "handwritten", "handwriting", "cursive", "calligraphy", "invitation", "wedding"]);

interface FontWords { title: string[]; voice: string[]; roles: string[]; bestFor: string[]; like: string[]; avoid: string[]; tags: string[]; text: string[] }
const cache = new WeakMap<ItemSummary, FontWords>();
function fontWords(s: ItemSummary, fold: Fold): FontWords {
  let own = cache.get(s);
  if (!own) {
    const of = (parts: readonly string[] = []) => wordsOf(parts, fold), p = s.font;
    cache.set(s, (own = {
      title: of([s.title, ...s.typefaces]), voice: of(p?.voice), roles: of(p?.roles), bestFor: of(p?.bestFor), like: of(p?.alternativeTo),
      avoid: of(p?.avoid), tags: of(s.tags), text: of([s.summary ?? "", s.source]),
    }));
  }
  return own;
}
type Fold = (s: string) => string;
export interface FontMatch { /** One per query word; a word that fits every font ("a", "font") always hits. */ hits: boolean[]; matched: number; whole: boolean; fit: number }

/** A font without notes stands in the middle, so its own name and tags still bring it up. */
const NO_SCORE = 7;

/**
 * How well a font suits the words of a search. Its name, character, jobs and uses count most, a word it should be kept
 * away from counts against it, and its quality settles what the words leave open. `more` is text the caller adds:
 * board names and colours.
 */
export function matchFont(s: ItemSummary, words: readonly string[], more: string, fold: Fold): FontMatch {
  const own = fontWords(s, fold), extra = wordsOf([more], fold), roles = s.font?.roles ?? [];
  const says = words.filter((w) => !PLAIN.has(w)), asked = says.map(stem);
  let fit = (s.font?.score ?? NO_SCORE) * 0.5, matched = 0, warned = false;
  if (roles[0] === "accent" && !asked.some((w) => ACCENT_WORDS.has(w))) fit -= 2;
  const hits = words.map((word) => {
    if (PLAIN.has(word)) return true;
    const w = stem(word), role = ROLE_WORDS[w];
    if (!NO_WARNING.has(w) && holds(own.avoid, w)) { fit -= 4; warned = true; }
    const worth = holds(own.title, w) ? 5 : holds(own.like, w) ? 4 : holds(own.voice, w) || holds(own.bestFor, w) ? 3
      : holds(own.roles, w) || (role !== undefined && roles.includes(role)) ? 2.5 : holds(own.tags, w) ? 2 : holds(own.text, w) || holds(extra, w) ? 1 : 0;
    fit += worth;
    if (worth > 0) matched++;
    return worth > 0;
  });
  return { hits, matched, whole: matched === says.length && !warned, fit };
}
/** Whether a search names anything a font could be chosen by. */
export const asksForSomething = (words: readonly string[]) => words.some((w) => !PLAIN.has(w));
