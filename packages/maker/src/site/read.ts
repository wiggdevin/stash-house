import { parse, parseFragment } from "parse5";
import { SITE_READ_CLASSES_MAX, SITE_READ_MAX_BYTES, SITE_READ_TEXT_MAX, SITE_READ_THEME_MAX_BYTES, type SiteReadElement, type SiteReadFragment, type SiteReadTheme, type SiteSpec } from "@stash/schema";
import { mediaBindingKey, pageSlots, type FragmentSlot, type RenderedSite, type SiteBindings } from "./build";
import { colourToken, paletteToken, translucentUse } from "./colors";
import { attrVal, elementRecords, elementsInOrder, elementText, isEl, ownRuns, safeClassTokens, stashIdOf, type HtmlElement, type HtmlNode } from "./html";
import { parseStashRef } from "./sanitize";
import { utilityHeads } from "./tailwind";
import { fragHtml, locate, locateRemovable, NEVER_TEXT, pagesListed, sectionsListed, SiteWriteError, type Located, type SiteRevPage } from "./write";

const ATTR_MAX = 2048, EXACT_ENVELOPE_BYTES = 2048, ROLES = ["display", "body", "extra"] as const;
const attr = (el: HtmlElement, name: string) => attrVal(el, name) ?? null;
const clip = (v: string | null, max: number): [string | null, boolean] => (v !== null && v.length > max ? [v.slice(0, max), true] : [v, false]);
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
function clipBytes(v: string, max: number): string { let out = "", n = 0; for (const ch of v) { if ((n += Buffer.byteLength(ch)) > max) break; out += ch; } return out; }

export interface SiteReadFilter { page?: string; section?: string; stashId?: string; }
export interface SiteReadBody { title: string; pages: { path: string; title: string; sections: { key: string | null; name: string }[]; sectionsOmitted?: number }[]; fragments: SiteReadFragment[]; truncated?: true; total?: { fragments: number; elements: number }; theme: SiteReadTheme; }

function classesOf(el: HtmlElement): { classes: string; clipped: boolean } {
  let classes = "";
  for (const t of safeClassTokens(attrVal(el, "class") ?? "").kept) { const next = classes ? `${classes} ${t}` : t; if (next.length > SITE_READ_CLASSES_MAX) return { classes, clipped: true }; classes = next; }
  return { classes, clipped: false };
}
function mediaOf(spec: SiteSpec, bindings: SiteBindings | null, at: Located, el: HtmlElement): string | null {
  const tag = parseFragment(fragHtml(spec, at.pi, at.frag).slice(at.src.start, at.src.startTagEnd)).childNodes.find(isEl);
  const ref = tag ? parseStashRef(attrVal(tag, "src") ?? "") : null;
  if (!ref) return null;
  const name = bindings?.media[mediaBindingKey(ref, el.tagName === "img" ? "image" : "any")];
  return typeof name === "string" && attrVal(el, "src") === `media/${name}` ? `stash:${ref.itemId}${ref.part ? `#${ref.part}` : ""}` : null;
}

function siteTheme(spec: SiteSpec, site: RenderedSite, css: string | null): SiteReadTheme {
  const compiled = css === null ? null : utilityHeads(css), colors = new Map<string, number>(), unverified = new Set<string>(), opaque = new Set<string>(), paletteUsed = new Set<number>(), paletteOpaque = new Set<number>();
  const named = new Map<string, { count: number; places: { page: string; section: string | null }[] }>();
  let truncated = false;
  spec.pages.forEach((page, pi) => {
    for (const slot of pageSlots(spec, pi, pi === 0)) {
      const frag = site.fragments[pi]!.get(slot)!, section = slot === "header" || slot === "footer" ? `@${slot}` : (page.sections[slot]!.key ?? null);
      for (const [id, { el }] of elementRecords(frag.html)) {
        const mapped = !!frag.map.get(id);
        for (const token of safeClassTokens(attrVal(el, "class") ?? "").kept) {
          if (compiled && !compiled.has(token)) continue;
          const p = compiled ? paletteToken(token) : null;
          if (p && p.index < spec.palette.length) { paletteUsed.add(p.index); if (!translucentUse({ alpha: "" }, p.opacity)) paletteOpaque.add(p.index); }
          const c = colourToken(token);
          for (const l of c.literals) {
            colors.set(l.rgb, (colors.get(l.rgb) ?? 0) + 1);
            if (!l.safe || !compiled || !mapped) unverified.add(l.rgb);
            if (!translucentUse(l, c.opacity)) opaque.add(l.rgb);
          }
          if (!c.named || !compiled) continue;
          const n = named.get(token) ?? named.set(token, { count: 0, places: [] }).get(token)!;
          n.count++;
          if (!n.places.some((pl) => pl.page === page.path && pl.section === section)) n.places.push({ page: page.path, section });
        }
      }
    }
  });
  const byCount = <T extends { count: number }>(a: [string, T], b: [string, T]) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const colorList = [...colors].map(([rgb, count]) => [rgb, { count }] as [string, { count: number }]).sort(byCount), namedList = [...named].sort(byCount);
  if (colorList.length > 24 || namedList.length > 12) truncated = true;
  const theme: SiteReadTheme = {
    palette: [...spec.palette],
    fonts: spec.fontItemIds.slice(0, 3).map((itemId, i) => ({ itemId, role: ROLES[i]! })),
    colors: colorList.slice(0, 24).map(([rgb, { count }]) => ({ rgb, count, ...(unverified.has(rgb) ? { unverified: true as const } : {}), ...(opaque.has(rgb) ? {} : { translucent: true as const }) })),
    named: namedList.slice(0, 12).map(([token, n]) => { if (n.places.length > 6) truncated = true; return { token, count: n.count, places: n.places.slice(0, 6) }; }),
  };
  const translucentPalette = [...paletteUsed].filter((i) => !paletteOpaque.has(i)).sort((a, b) => a - b);
  if (translucentPalette.length) theme.translucentPalette = translucentPalette;
  while (jsonBytes(truncated ? { ...theme, truncated: true } : theme) > SITE_READ_THEME_MAX_BYTES) {
    const list = [theme.named, theme.colors, theme.fonts, theme.palette].find((l) => l.length);
    if (!list) break;
    list.pop(); truncated = true;
  }
  if (theme.translucentPalette) {
    const kept = theme.translucentPalette.filter((i) => i < theme.palette.length);
    if (kept.length) theme.translucentPalette = kept; else delete theme.translucentPalette;
  }
  return truncated ? { ...theme, truncated: true } : theme;
}

function fitExact(pages: SiteReadBody["pages"], frag: SiteReadFragment, theme: SiteReadTheme, budget: number): void {
  const over = () => jsonBytes({ pages, fragments: [frag], theme }) - budget, page = pages[0]!, rec = frag.elements[0];
  while (over() > 0 && page.sections.length) { page.sections.pop(); page.sectionsOmitted = (page.sectionsOmitted ?? 0) + 1; }
  while (rec?.textRuns?.length && over() > 0) {
    rec.clipped = true;
    const last = rec.textRuns.pop()!, space = -over() - 4;
    if (space > 0) { const part = clipBytes(last, space); if (jsonBytes(part) <= space + 2) rec.textRuns.push(part); break; }
  }
  for (const k of ["text", "href", "alt"] as const) {
    if (!rec || over() <= 0) return;
    if (rec[k] != null) { rec.clipped = true; rec[k] = clipBytes(rec[k]!, Math.max(0, Buffer.byteLength(rec[k]!) - over())); }
  }
}

export function readSiteBase(base: { spec: SiteSpec; site: RenderedSite; bindings?: SiteBindings | null; css: string | null }, current: readonly SiteRevPage[], filter: SiteReadFilter = {}, maxBytes = SITE_READ_MAX_BYTES): SiteReadBody {
  const { spec, site } = base;
  if (filter.section !== undefined && filter.page === undefined) throw new SiteWriteError("a section filter needs its page: pass page as well", "bad_page");
  if (filter.stashId !== undefined && filter.page === undefined) throw new SiteWriteError("a stashId filter needs its page: pass page as well", "bad_page");
  if (filter.stashId !== undefined && filter.section !== undefined) throw new SiteWriteError("narrow a read with section or stashId, not both", "bad_value");
  const detail = filter.section !== undefined || filter.stashId !== undefined;
  const pis = spec.pages.map((_, pi) => pi).filter((pi) => filter.page === undefined || spec.pages[pi]!.path === filter.page);
  if (!pis.length) throw new SiteWriteError(`no page "${filter.page}" in this site: ${pagesListed(spec)}`, "bad_page");
  const exact = filter.stashId !== undefined ? locate(site, pis[0]!, filter.stashId) : null, theme = siteTheme(spec, site, base.css);
  const pages = pis.map((pi) => ({ path: spec.pages[pi]!.path, title: spec.pages[pi]!.title, sections: spec.pages[pi]!.sections.map((s) => ({ key: s.key ?? null, name: s.name })) }));
  const fragments: SiteReadFragment[] = [], pending: { elements: SiteReadElement[]; index: number; complete: SiteReadElement }[] = [];
  let used = jsonBytes(pages) + jsonBytes(theme), full = false, totalFragments = 0, totalElements = 0;

  for (const pi of pis) {
    const page = spec.pages[pi]!;
    const wanted = pageSlots(spec, pi).filter((slot) => (exact ? slot === exact.frag : filter.section === undefined ? true : slot === "header" || slot === "footer" ? filter.section === `@${slot}` : page.sections[slot]!.key === filter.section));
    if (!wanted.length) throw new SiteWriteError(`no section "${filter.section}" on page "${page.path}": ${sectionsListed([page], (["header", "footer"] as const).flatMap((slot) => (spec[slot] ? [`@${slot}`] : [])))}`, "no_section");
    const byId = new Map<string, HtmlElement>(), records = new Map<FragmentSlot, ReturnType<typeof elementRecords>>();
    for (const el of elementsInOrder(parse(current[pi]!.html) as unknown as HtmlNode)) { const id = stashIdOf(el); if (id && !byId.has(id)) byId.set(id, el); }
    const recordsOf = (frag: FragmentSlot) => records.get(frag) ?? records.set(frag, elementRecords(site.fragments[pi]!.get(frag)!.html)).get(frag)!;
    for (const slot of wanted) {
      const f = site.fragments[pi]!.get(slot)!, section = typeof slot === "number" ? page.sections[slot]! : null;
      const head = { page: page.path, part: section ? ("section" as const) : (slot as "header" | "footer"), key: section?.key ?? null, name: section?.name ?? null };
      totalFragments++;
      let kept: SiteReadFragment | null = null;
      if (!full) {
        const cost = jsonBytes({ ...head, elements: [], incomplete: true }) + 1;
        if (!exact && used + cost > maxBytes) full = true;
        else { used += cost; fragments.push((kept = { ...head, elements: [] })); }
      }
      for (const stashId of exact ? [filter.stashId!] : f.ids) {
        let at;
        try { at = locate(site, pi, stashId); } catch (e) { if (e instanceof SiteWriteError) continue; throw e; }
        const el = byId.get(stashId);
        if (!el) continue;
        const tag = el.tagName, hasText = !NEVER_TEXT.has(tag) && at.src.endTagStart !== null, leaf = hasText ? elementText(el) : null;
        const [text, t] = clip(leaf, SITE_READ_TEXT_MAX), runs = leaf === null && hasText ? ownRuns(el) : [];
        const textRuns = runs.slice(0, 64).map((r) => r.value.slice(0, SITE_READ_TEXT_MAX));
        const runsClipped = runs.length > textRuns.length || runs.some((r) => r.value.length > SITE_READ_TEXT_MAX);
        const [href, h] = clip(tag === "a" ? attr(el, "href") : null, ATTR_MAX), [alt, a] = clip(tag === "img" ? attr(el, "alt") : null, ATTR_MAX);
        let removable = true;
        try { locateRemovable(site, pi, stashId, recordsOf); } catch (e) { if (!(e instanceof SiteWriteError)) throw e; removable = false; }
        const scroll = detail ? el.attrs.filter((x) => x.name.startsWith("data-sc-")) : [], isMedia = detail && (tag === "video" || tag === "source" || tag === "img");
        const src = isMedia ? attr(el, "src") : null, resolved: SiteReadElement["resolved"] = src ? { src, kind: /\.(mp4|webm|mov|m4v)$/i.test(src) ? "video" : "image" } : null;
        if (!detail && !runs.length && !removable && text === null && href === null && alt === null) continue;
        totalElements++;
        if (!kept || full) continue;
        const c = detail ? classesOf(el) : null;
        const rec: SiteReadElement = {
          stashId, tag, text, href, alt,
          ...(textRuns.length ? { textRuns } : {}), ...(runsClipped || t || h || a || c?.clipped ? { clipped: true as const } : {}),
          ...(removable ? {} : { removable: false as const }), ...(c ? { classes: c.classes } : {}), ...(c?.clipped ? { classesClipped: true as const } : {}),
          ...(scroll.length ? { scroll: Object.fromEntries(scroll.map((x) => [x.name, x.value])) } : {}),
          ...(isMedia ? { resolved, media: mediaOf(spec, base.bindings ?? null, at, el) } : {}),
        };
        const compact: SiteReadElement = !detail && textRuns.length ? { stashId, tag, href, clipped: true, ...(rec.removable === false ? { removable: false } : {}) } : rec;
        const cost = jsonBytes(compact) + 1;
        if (!exact && used + cost > maxBytes) { full = true; kept.incomplete = true; continue; }
        used += cost;
        if (compact !== rec) pending.push({ elements: kept.elements, index: kept.elements.length, complete: rec });
        kept.elements.push(compact);
      }
    }
  }
  if (exact) fitExact(pages, fragments[0]!, theme, maxBytes - EXACT_ENVELOPE_BYTES);
  const body: SiteReadBody = { title: spec.title, pages, fragments, ...(full ? { truncated: true as const, total: { fragments: totalFragments, elements: totalElements } } : {}), theme };
  if (pending.length && !full) {
    let remaining = maxBytes - jsonBytes(body) - 256;
    for (const { elements, index, complete } of pending) { const extra = jsonBytes(complete) - jsonBytes(elements[index]); if (extra <= remaining) { remaining -= extra; elements[index] = complete; } }
  }
  return body;
}
