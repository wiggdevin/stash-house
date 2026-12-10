/** Small HTML string helpers shared by the site engine (escape, attribute, link rules). */

export const escText = (s: string): string => s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
export const escAttr = (s: string): string => s.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));

/** Strip control characters a browser would ignore inside a URL (`java\tscript:`). */
const squash = (s: string) => s.replace(/[\u0000- \u007f]/g, "");

export const PAGE_PATH = /^(index|[a-z0-9][a-z0-9-]{0,39})$/;
export const pageFile = (path: string): string => `${path}.html`;

/**
 * A link target the site may keep, normalised, or null to drop it. Kept: in-page anchors, links to the site's own
 * pages (`about`, `about.html`, `/about`, `./about.html`, `/` = index), mailto:, tel: and http(s) links. External links
 * are navigation only (nothing loads from them; the preview frame never follows a click).
 */
export function safeHref(raw: string, pages: ReadonlySet<string>): string | null {
  const v = raw.trim();
  if (!v || v.length > 2048) return null;
  const flat = squash(v).toLowerCase();
  if (/^#[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(v)) return v;
  if (/^mailto:[^\s"'<>`]{1,300}$/i.test(v) || /^tel:[0-9+() .-]{3,40}$/i.test(v)) return v;
  if (/^https?:\/\/[^\s"'<>`\\]{1,2000}$/i.test(v) && /^https?:/.test(flat)) {
    try {
      const u = new URL(v);
      return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
    } catch {
      return null;
    }
  }
  const m = /^(?:\.?\/)?([a-z0-9][a-z0-9-]{0,39})?(?:\.html)?(#[A-Za-z][A-Za-z0-9_-]{0,79})?$/.exec(v);
  if (m) {
    const page = m[1] ?? "index";
    if (pages.has(page)) return `${pageFile(page)}${m[2] ?? ""}`;
  }
  return null;
}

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
