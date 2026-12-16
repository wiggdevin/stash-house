/** Small HTML string helpers shared by the site engine (escape, attribute, link rules). */

export const escText = (s: string): string => s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
export const escAttr = (s: string): string => s.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));

export const PAGE_PATH = /^(index|[a-z0-9][a-z0-9-]{0,39})$/;
export const pageFile = (path: string): string => `${path}.html`;

/** The site's one link rule (in @stash/schema, so the row form of change_site uses it too). */
export { safeSiteHref as safeHref } from "@stash/schema";

/**
 * Class tokens that may reach Tailwind. Arbitrary values are allowed, but nothing that can load a file
 * (`url(`, `image-set(`, `//`), escape out of a rule, or carry quotes other than single ones.
 */
const CLASS_TOKEN = /^[A-Za-z0-9_\-:/.[\]#%(),!*&>+~=@']{1,160}$/;
const CLASS_FORBIDDEN = /url\(|image\(|image-set|src\(|\/\/|@import|expression|\\/i;
export const safeClassToken = (token: string): boolean => CLASS_TOKEN.test(token) && !CLASS_FORBIDDEN.test(token);
export function safeClassTokens(value: string, max = 120): { kept: string[]; dropped: number } {
  const kept: string[] = [];
  let dropped = 0;
  for (const t of value.split(/\s+/)) {
    if (!t) continue;
    if (kept.length < max && safeClassToken(t) && !kept.includes(t)) kept.push(t);
    else dropped++;
  }
  return { kept, dropped };
}
