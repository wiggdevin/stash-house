import type { FontPick, ItemSummary } from "@stash/schema";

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
const wordsOf = (parts: readonly string[], fold: (s: string) => string) => fold(parts.join(" ")).split(/[^\p{L}\p{N}-]+/u).filter(Boolean).map(stem);
// A short ending may differ ("toy", "toys"); "editor" must not find "editorial".
const holds = (own: readonly string[], w: string) => own.some((o) => o === w || (w.length >= 4 && o.startsWith(w) && o.length - w.length <= 2));
/** Decorative fonts that only suit a word or two: they lead only when the search asks for one. */
const ACCENT_WORDS = new Set(["accent", "script", "signature", "handwritten", "handwriting", "cursive", "calligraphy", "invitation", "wedding"]);

interface FontWords { title: string[]; voice: string[]; roles: string[]; bestFor: string[]; like: string[]; avoid: string[]; tags: string[] }
const cache = new WeakMap<ItemSummary, FontWords>();
function fontWords(s: ItemSummary, pick: FontPick, fold: (s: string) => string): FontWords {
  let own = cache.get(s);
  if (!own) cache.set(s, (own = {
    title: wordsOf([s.title], fold), voice: wordsOf(pick.voice, fold), roles: wordsOf(pick.roles, fold), bestFor: wordsOf(pick.bestFor, fold),
    like: wordsOf(pick.alternativeTo, fold), avoid: wordsOf(pick.avoid, fold), tags: wordsOf(s.tags, fold),
  }));
  return own;
}

/** The words of a font search that say something; the rest ("a", "font", "for") match every font. */
export const fontQueryWords = (words: readonly string[]) => words.filter((w) => !PLAIN.has(w));

/** Whether a font answers a query word by its job ("heading" finds headline fonts), beyond its plain text. */
export function fontHasRole(s: ItemSummary, word: string): boolean {
  const role = ROLE_WORDS[stem(word)];
  return role !== undefined && (s.font?.roles.includes(role) ?? false);
}

/**
 * How well a font suits the words: its name, character, jobs and uses count most, a word it should be kept away from
 * counts against it, and its quality settles what the words leave open.
 */
export function fontFit(s: ItemSummary, words: readonly string[], inText: (word: string) => boolean, fold: (s: string) => string): number {
  const pick = s.font;
  if (!pick) return words.filter(inText).length;
  const own = fontWords(s, pick, fold);
  let fit = pick.score * 0.5;
  if (pick.roles[0] === "accent" && !words.some((w) => ACCENT_WORDS.has(stem(w)))) fit -= 2;
  for (const word of words) {
    const w = stem(word);
    if (holds(own.title, w)) fit += 5;
    else if (holds(own.like, w)) fit += 4;
    else if (holds(own.voice, w) || holds(own.bestFor, w)) fit += 3;
    else if (holds(own.roles, w) || fontHasRole(s, word)) fit += 2.5;
    else if (holds(own.tags, w)) fit += 2;
    else if (inText(word)) fit += 1;
    if (!NO_WARNING.has(w) && holds(own.avoid, w)) fit -= 4;
  }
  return fit;
}
