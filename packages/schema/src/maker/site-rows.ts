import { z } from "zod";
import { str } from "./shared";

export const SITE_SECTION_NODES_MAX = 6000;
export const SITE_SECTION_DEPTH_MAX = 48;
export const SITE_ROWS_MAX = 300;
export const SITE_ROW_LINKS_MAX = 2;

const classList = str(1000);
const SiteRowEntrySchema = z.strictObject({
  label: str(10_000).describe("plain text, escaped"),
  links: z.array(z.strictObject({ href: str(4096), text: str(10_000).optional().describe("plain text; default: the label") }))
    .max(10).optional().describe(`at most ${SITE_ROW_LINKS_MAX}: a page path, #anchor-…, mailto:, tel: or http(s) URL`),
  panel: str(100_000).optional().describe("plain text shown in a panel the label's button opens and closes (Esc or a click outside closes it)"),
});

export const SiteRowsSchema = z.strictObject({
  heading: str(10_000).optional().describe("an <h2> before the list"),
  id: str(200).optional().describe("panel id word, a-z 0-9 -, at most 24 characters (ids become anchor-<id>-<n>)"),
  classes: z.strictObject({ section: classList, heading: classList, list: classList, item: classList, label: classList, link: classList, panel: classList })
    .partial().optional().describe("one Tailwind class list per role, shared by every entry"),
  entries: z.array(SiteRowEntrySchema).min(1).max(10_000),
}).describe(`instead of html: <section><h2>heading</h2><ul><li> per entry: label (a <span>, or a <button> that opens its panel), up to ${SITE_ROW_LINKS_MAX} <a>, panel (<div popover>)</li></ul></section>; at most ${SITE_ROWS_MAX} entries`);
export type SiteRows = z.infer<typeof SiteRowsSchema>;
export interface ExpandedRows { html: string; nodes: number; depth: number; problems: string[]; }

const ROW_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const cls = (c: string | undefined) => (c?.trim() ? ` class="${esc(c.trim().replace(/\s+/g, " "))}"` : "");

export function safeSiteHref(raw: string, pages: ReadonlySet<string>): string | null {
  const v = raw.trim();
  if (!v || v.length > 2048) return null;
  if (/^#[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(v)) return v;
  if (/^mailto:[^\s"'<>`]{1,300}$/i.test(v) || /^tel:[0-9+() .-]{3,40}$/i.test(v)) return v;
  if (/^https?:\/\/[^\s"'<>`\\]{1,2000}$/i.test(v) && /^https?:/.test(v.replace(/[\u0000- \u007f]/g, "").toLowerCase())) {
    try { const u = new URL(v); return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null; }
    catch { return null; }
  }
  const m = /^(?:\.?\/)?([a-z0-9][a-z0-9-]{0,39})?(?:\.html)?(#[A-Za-z][A-Za-z0-9_-]{0,79})?$/.exec(v);
  if (m && pages.has(m[1] ?? "index")) return `${m[1] ?? "index"}.html${m[2] ?? ""}`;
  return null;
}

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
  const parts = [`<section${cls(c.section)}>`];
  let nodes = 2, depth = 1;
  if (rows.heading !== undefined) { parts.push(`<h2${cls(c.heading)}>${esc(text(rows.heading, "heading", 200))}</h2>`); nodes += 2; }
  parts.push(`<ul${cls(c.list)}>`);
  rows.entries.forEach((e, i) => {
    const n = i + 1, label = esc(text(e.label, `entry ${n} label`, 200)), links = e.links ?? [], panelId = `anchor-${base}-${n}`;
    if (links.length > SITE_ROW_LINKS_MAX) p(`entry ${n} has ${links.length} links; at most ${SITE_ROW_LINKS_MAX}`);
    parts.push(`<li${cls(c.item)}>`, e.panel !== undefined ? `<button popovertarget="${panelId}"${cls(c.label)}>${label}</button>` : `<span${cls(c.label)}>${label}</span>`);
    nodes += 3;
    links.forEach((l, k) => {
      const href = safeSiteHref(l.href, opts.pages);
      if (href === null) p(`entry ${n} link ${k + 1} "${l.href.slice(0, 80)}" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL`);
      parts.push(`<a href="${esc(href ?? "")}"${cls(c.link)}>${l.text === undefined ? label : esc(text(l.text, `entry ${n} link ${k + 1} text`, 200))}</a>`);
      nodes += 2;
    });
    if (e.panel !== undefined) {
      parts.push(`<div popover="auto" id="${panelId}"${cls(c.panel)}><p>${esc(text(e.panel, `entry ${n} panel`, 2000))}</p></div>`);
      nodes += 3; depth = Math.max(depth, 4);
    } else depth = Math.max(depth, 3);
    parts.push(`</li>`);
  });
  parts.push(`</ul></section>`);
  if (nodes > SITE_SECTION_NODES_MAX) p(`${nodes} parsed nodes; at most ${SITE_SECTION_NODES_MAX} per section`);
  if (depth > SITE_SECTION_DEPTH_MAX) p(`depth ${depth}; at most ${SITE_SECTION_DEPTH_MAX}`);
  return { html: parts.join(""), nodes, depth, problems };
}
