import { z } from "zod";

/**
 * W5-E5: the row form, agent input only. A change_site section or insert op may send `rows` instead of `html`: one
 * layout repeated for a bounded list of entries. The agent handler expands it to ordinary HTML before the size checks
 * and the POST, so the stored spec and pages hold plain HTML (every entry stays editable; Build again keeps edits).
 * Fixed fields only, every value escaped: no expressions, no raw HTML in a cell, no nesting.
 */

/** The sanitizer's limits, shared so the row check and the sanitizer can never disagree. */
export const SITE_SECTION_NODES_MAX = 6000;
export const SITE_SECTION_DEPTH_MAX = 48;
/** Entries in one row form. */
export const SITE_ROWS_MAX = 300;
export const SITE_ROW_LINKS_MAX = 2;

const classList = z.string().max(1000);
// Loose input bounds: a value past a row limit is refused by the handler with every reason and its number at once.
export const SiteRowEntrySchema = z.strictObject({
  label: z.string().max(10_000).describe("plain text, escaped"),
  links: z
    .array(z.strictObject({ href: z.string().max(4096), text: z.string().max(10_000).optional().describe("plain text; default: the label") }))
    .max(10)
    .optional()
    .describe(`at most ${SITE_ROW_LINKS_MAX}: a page path, #anchor-…, mailto:, tel: or http(s) URL`),
  panel: z.string().max(100_000).optional().describe("plain text shown in a panel the label's button opens and closes (Esc or a click outside closes it)"),
});
export type SiteRowEntry = z.infer<typeof SiteRowEntrySchema>;

export const SiteRowsSchema = z
  .strictObject({
    heading: z.string().max(10_000).optional().describe("an <h2> before the list"),
    /** Panel ids are anchor-<id>-<n>; default: the op's key or label. */
    id: z.string().max(200).optional().describe("panel id word, a-z 0-9 -, at most 24 characters (ids become anchor-<id>-<n>)"),
    classes: z
      .strictObject({ section: classList, heading: classList, list: classList, item: classList, label: classList, link: classList, panel: classList })
      .partial()
      .optional()
      .describe("one Tailwind class list per role, shared by every entry"),
    entries: z.array(SiteRowEntrySchema).min(1).max(10_000),
  })
  .describe(
    `instead of html: <section><h2>heading</h2><ul><li> per entry: label (a <span>, or a <button> that opens its panel), up to ${SITE_ROW_LINKS_MAX} <a>, panel (<div popover>)</li></ul></section>; at most ${SITE_ROWS_MAX} entries`,
  );
export type SiteRows = z.infer<typeof SiteRowsSchema>;

export interface ExpandedRows {
  html: string;
  /** Parsed nodes (elements and text) and depth, counted as the sanitizer counts them. */
  nodes: number;
  depth: number;
  /** Every reason the form is refused, each with its numbers; empty when it may be sent. */
  problems: string[];
}

const ROW_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cls = (c: string | undefined) => (c && c.trim() ? ` class="${esc(c.trim().replace(/\s+/g, " "))}"` : "");

/** Strip control characters a browser would ignore inside a URL (`java\tscript:`). */
const squash = (s: string) => s.replace(/[\u0000- \u007f]/g, "");

/**
 * A link target the site may keep, normalised, or null to drop it. Kept: in-page anchors, links to the site's own
 * pages (`about`, `about.html`, `/about`, `./about.html`, `/` = index), mailto:, tel: and http(s) links. External links
 * are navigation only (nothing loads from them; the preview frame never follows a click).
 */
export function safeSiteHref(raw: string, pages: ReadonlySet<string>): string | null {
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
    if (pages.has(page)) return `${page}.html${m[2] ?? ""}`;
  }
  return null;
}

/**
 * Expand a row form to one section fragment. `idBase` names the panels when the form gives no `id`. Never throws: every
 * problem is listed with its numbers, and the caller refuses the whole call when there is one.
 */
export function expandSiteRows(rows: SiteRows, opts: { idBase: string; pages: ReadonlySet<string>; where: string }): ExpandedRows {
  const problems: string[] = [];
  const p = (s: string) => problems.push(`${opts.where}: ${s}`);
  const base = rows.id ?? (opts.idBase.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 24).replace(/-+$/, "") || "rows");
  if (!ROW_ID.test(base)) p(`id "${base.slice(0, 40)}" must be 1 to 24 characters of a-z, 0-9 and -, starting with a letter or digit`);
  if (rows.entries.length > SITE_ROWS_MAX) p(`${rows.entries.length} entries; at most ${SITE_ROWS_MAX} per row form (split the list over two sections)`);
  const text = (s: string, what: string, max: number) => {
    const t = s.trim();
    if (!t) p(`${what} is empty`);
    if (t.length > max) p(`${what} is ${t.length} characters; at most ${max}`);
    return t;
  };
  const c = rows.classes ?? {};
  let nodes = 0;
  // section > ul > li > (span|button|a|div > p) > text: depth 5 of the sanitizer's walk (root children at 0).
  let depth = 0;
  const parts: string[] = [];
  parts.push(`<section${cls(c.section)}>`);
  nodes++;
  if (rows.heading !== undefined) {
    parts.push(`<h2${cls(c.heading)}>${esc(text(rows.heading, "heading", 200))}</h2>`);
    nodes += 2;
  }
  parts.push(`<ul${cls(c.list)}>`);
  nodes++;
  depth = 1;
  rows.entries.forEach((e, i) => {
    const n = i + 1;
    const label = esc(text(e.label, `entry ${n} label`, 200));
    const links = e.links ?? [];
    if (links.length > SITE_ROW_LINKS_MAX) p(`entry ${n} has ${links.length} links; at most ${SITE_ROW_LINKS_MAX}`);
    const panelId = `anchor-${base}-${n}`;
    parts.push(`<li${cls(c.item)}>`);
    nodes++;
    depth = Math.max(depth, 2);
    if (e.panel !== undefined) {
      parts.push(`<button popovertarget="${panelId}"${cls(c.label)}>${label}</button>`);
    } else parts.push(`<span${cls(c.label)}>${label}</span>`);
    nodes += 2;
    links.forEach((l, k) => {
      const href = safeSiteHref(l.href, opts.pages);
      if (href === null) p(`entry ${n} link ${k + 1} "${l.href.slice(0, 80)}" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL`);
      parts.push(`<a href="${esc(href ?? "")}"${cls(c.link)}>${l.text === undefined ? label : esc(text(l.text, `entry ${n} link ${k + 1} text`, 200))}</a>`);
      nodes += 2;
    });
    if (e.panel !== undefined) {
      parts.push(`<div popover="auto" id="${panelId}"${cls(c.panel)}><p>${esc(text(e.panel, `entry ${n} panel`, 2000))}</p></div>`);
      nodes += 3;
      depth = Math.max(depth, 4);
    } else depth = Math.max(depth, 3);
    parts.push(`</li>`);
  });
  parts.push(`</ul></section>`);
  const html = parts.join("");
  if (nodes > SITE_SECTION_NODES_MAX) p(`${nodes} parsed nodes; at most ${SITE_SECTION_NODES_MAX} per section`);
  if (depth > SITE_SECTION_DEPTH_MAX) p(`depth ${depth}; at most ${SITE_SECTION_DEPTH_MAX}`);
  return { html, nodes, depth, problems };
}
