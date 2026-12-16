/**
 * The read projection of a verified site base (S3b-2b decision 7): pages, ordered sections and the emitted elements
 * an operation can address, per page and fragment in document order. Pure: no files, resolver or writes.
 * Eligibility is the targeted writer's own (`locate`, `locateRemovable`, `NEVER_TEXT`): wrappers and repaired or
 * ambiguous sources are never listed. A page or whole-site read lists an authored fragment root only for its text or
 * attribute, marked `removable: false` (fix batch WARN 2); a detail read lists textless roots too, for class ops.
 * Whole-batch checks can still refuse a listed address in context.
 * Bounded where it is built (fix batch WARN 1): records stop at `maxBytes` of JSON, the last kept fragment is marked
 * incomplete, and `truncated` with `total` says how much the read matched. An exact stashId read always keeps its
 * element (review B1): trailing section summaries go first (`sectionsOmitted`), then long text, href and alt are cut
 * by UTF-8 bytes (`clipped`); ids and classes never are. The agent cuts the final tool text exactly.
 */
import { parse, parseFragment, type DefaultTreeAdapterMap } from "parse5";
import {
  SITE_READ_CLASSES_MAX,
  SITE_READ_MAX_BYTES,
  SITE_READ_TEXT_MAX,
  SITE_READ_THEME_MAX_BYTES,
  type SiteReadElement,
  type SiteReadFragment,
  type SiteReadTheme,
  type SiteSpec,
} from "@stash/schema";
import { mediaBindingKey, type FragmentSlot, type RenderedSite, type SiteBindings } from "./build";
import { colourToken, paletteToken, translucentUse } from "./colors";
import { elementText, ownRuns } from "./edit";
import { safeClassTokens } from "./html";
import { utilityHeads } from "./tailwind";
import { parseStashRef } from "./sanitize";
import { elementRecords, locate, locateRemovable, NEVER_TEXT, SiteWriteError, type Located, type SiteRevPage } from "./write";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const ATTR_MAX = 2048;
const isEl = (n: Node): n is Element => "tagName" in n;
const attr = (el: Element, name: string) => el.attrs.find((a) => a.name === name)?.value ?? null;

/** Every element of a page by its data-stash-id (the first one; locate refuses a repeated id anyway). */
function elementsById(html: string): Map<string, Element> {
  const out = new Map<string, Element>();
  const stack: Node[] = [parse(html) as unknown as Node];
  while (stack.length) {
    const n = stack.pop()!;
    if (isEl(n)) {
      const id = attr(n, "data-stash-id");
      if (id && !out.has(id)) out.set(id, n);
    }
    if ("childNodes" in n) stack.push(...(n.childNodes as Node[]));
  }
  return out;
}

const clip = (v: string | null, max: number): [string | null, boolean] => (v !== null && v.length > max ? [v.slice(0, max), true] : [v, false]);

/** The longest prefix of `v` within `max` UTF-8 bytes, cut at a code point. */
function clipBytes(v: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of v) {
    n += Buffer.byteLength(ch);
    if (n > max) break;
    out += ch;
  }
  return out;
}

/** Room an exact read leaves for the agent's envelope (make id, rev, title, prefix) inside the same tool limit. */
const EXACT_ENVELOPE_BYTES = 2048;

/** The candidates a compiled stylesheet generates utility rules for (review V3); empty when it is not compiler output. */
export function compiledClasses(css: string): Set<string> {
  return utilityHeads(css) ?? new Set();
}

export interface SiteReadFilter {
  page?: string;
  /** A body section key, or "@header" / "@footer" for the page's copy of the shared fragment. Needs `page`. */
  section?: string;
  /** One exact element of `page` (S3b-3b decision 9). Needs `page`; never with `section`. */
  stashId?: string;
}

export interface SiteReadBody {
  title: string;
  pages: { path: string; title: string; sections: { key: string | null; name: string }[]; sectionsOmitted?: number }[];
  fragments: SiteReadFragment[];
  truncated?: true;
  total?: { fragments: number; elements: number };
  theme: SiteReadTheme;
}

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/** The kept class tokens, as the writer's class op sees them, cut at a token boundary (S3b-3b decision 9). */
function classesOf(el: Element): { classes: string; clipped: boolean } {
  const kept = safeClassTokens(attr(el, "class") ?? "").kept;
  let classes = "";
  for (const t of kept) {
    const next = classes ? `${classes} ${t}` : t;
    if (next.length > SITE_READ_CLASSES_MAX) return { classes, clipped: true };
    classes = next;
  }
  return { classes, clipped: false };
}

const fragSource = (spec: SiteSpec, pi: number, slot: FragmentSlot): string =>
  slot === "header" || slot === "footer" ? spec[slot]!.html : spec.pages[pi]!.sections[slot]!.html;

/**
 * A media element's canonical stash ref: the mapped source's own src, kept only when the rev's slot binding names a file
 * and the emitted element shows exactly that file. Otherwise null. Never a file name.
 */
function mediaOf(spec: SiteSpec, bindings: SiteBindings | null, at: Located, el: Element): string | null {
  const source = fragSource(spec, at.pi, at.frag);
  const tag = parseFragment(source.slice(at.src.start, at.src.startTagEnd)).childNodes.find(isEl);
  const ref = tag ? parseStashRef(attr(tag, "src") ?? "") : null;
  if (!ref) return null;
  const name = bindings?.media[mediaBindingKey(ref, el.tagName === "img" ? "image" : "any")];
  if (typeof name !== "string" || attr(el, "src") !== `media/${name}`) return null;
  return `stash:${ref.itemId}${ref.part ? `#${ref.part}` : ""}`;
}

const THEME_COLORS = 24;
const THEME_NAMED = 12;
const THEME_PLACES = 6;
const ROLES = ["display", "body", "extra"] as const;

/**
 * The whole site's theme record (S3b-3b decision 9): every emitted element's kept classes, with the shared header and
 * footer counted once (their first page's copy), including elements no op can address. Hex literals come from the
 * writer's own colour recognition (`colourToken`); offsets never leave this function. Only tokens the rev's compiled
 * CSS defines count (review B2); a colour with any use a recolor refuses (an unsafe expression, an element without a
 * mapped source), or any colour when the CSS is missing or not compiler output, is marked `unverified`; then no named token is listed.
 */
export function siteTheme(spec: SiteSpec, site: RenderedSite, css: string | null): SiteReadTheme {
  const compiled = css === null ? null : utilityHeads(css); // not compiler output: not the built stylesheet
  const colors = new Map<string, number>();
  const unverified = new Set<string>();
  const opaque = new Set<string>(); // S4a-2: a colour with at least one fully opaque use
  // S4a-2 fix 2: palette indexes with a compiled token use, and those with an opaque one (`bg-p1` vs `bg-p1/50`).
  const paletteUsed = new Set<number>();
  const paletteOpaque = new Set<number>();
  const named = new Map<string, { count: number; places: { page: string; section: string | null }[] }>();
  let truncated = false;
  spec.pages.forEach((page, pi) => {
    const slots: FragmentSlot[] = [...(spec.header && pi === 0 ? (["header"] as const) : []), ...page.sections.map((_, si) => si), ...(spec.footer && pi === 0 ? (["footer"] as const) : [])];
    for (const slot of slots) {
      const frag = site.fragments[pi]!.get(slot)!;
      const section = slot === "header" || slot === "footer" ? `@${slot}` : (page.sections[slot]!.key ?? null);
      for (const [id, { el }] of elementRecords(frag.html)) {
        const mapped = !!frag.map.get(id); // no source: a recolor refuses it as ambiguous
        for (const token of safeClassTokens(attr(el, "class") ?? "").kept) {
          if (compiled && !compiled.has(token)) continue;
          const p = compiled ? paletteToken(token) : null;
          if (p && p.index < spec.palette.length) {
            paletteUsed.add(p.index);
            if (!translucentUse({ alpha: "" }, p.opacity)) paletteOpaque.add(p.index);
          }
          const c = colourToken(token);
          for (const l of c.literals) {
            colors.set(l.rgb, (colors.get(l.rgb) ?? 0) + 1);
            if (!l.safe || !compiled || !mapped) unverified.add(l.rgb);
            if (!translucentUse(l, c.opacity)) opaque.add(l.rgb);
          }
          if (!c.named || !compiled) continue;
          const n = named.get(token) ?? named.set(token, { count: 0, places: [] }).get(token)!;
          n.count++;
          if (!n.places.some((p) => p.page === page.path && p.section === section)) n.places.push({ page: page.path, section });
        }
      }
    }
  });
  const byCount = <T extends { count: number }>(a: [string, T], b: [string, T]) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const colorList = [...colors].map(([rgb, count]) => [rgb, { count }] as [string, { count: number }]).sort(byCount);
  const namedList = [...named].sort(byCount);
  if (colorList.length > THEME_COLORS || namedList.length > THEME_NAMED) truncated = true;
  const theme: SiteReadTheme = {
    palette: [...spec.palette],
    fonts: spec.fontItemIds.slice(0, 3).map((itemId, i) => ({ itemId, role: ROLES[i]! })),
    colors: colorList.slice(0, THEME_COLORS).map(([rgb, { count }]) => ({ rgb, count, ...(unverified.has(rgb) ? { unverified: true as const } : {}), ...(opaque.has(rgb) ? {} : { translucent: true as const }) })),
    named: namedList.slice(0, THEME_NAMED).map(([token, n]) => {
      if (n.places.length > THEME_PLACES) truncated = true;
      return { token, count: n.count, places: n.places.slice(0, THEME_PLACES) };
    }),
  };
  const translucentPalette = [...paletteUsed].filter((i) => !paletteOpaque.has(i)).sort((a, b) => a - b);
  if (translucentPalette.length) theme.translucentPalette = translucentPalette;
  // The 2 KB bound (review W1): drop whole records from the end, named first, then colours, then fonts, then palette
  // entries. Ids are never shortened; any drop marks the record truncated.
  const fits = () => jsonBytes(truncated ? { ...theme, truncated: true } : theme) <= SITE_READ_THEME_MAX_BYTES;
  while (!fits()) {
    const list = [theme.named, theme.colors, theme.fonts, theme.palette].find((l) => l.length);
    if (!list) break;
    list.pop();
    truncated = true;
  }
  // An index past a dropped palette entry names nothing.
  if (theme.translucentPalette) {
    const kept = theme.translucentPalette.filter((i) => i < theme.palette.length);
    if (kept.length) theme.translucentPalette = kept;
    else delete theme.translucentPalette;
  }
  return truncated ? { ...theme, truncated: true } : theme;
}

/**
 * Fit an exact read in `budget` bytes without dropping its element (review B1): trailing section summaries first, then
 * text, href and alt cut by UTF-8 bytes. The id, tag and classes are never cut.
 */
function fitExact(pages: SiteReadBody["pages"], frag: SiteReadFragment, theme: SiteReadTheme, budget: number): void {
  const over = () => jsonBytes({ pages, fragments: [frag], theme }) - budget;
  const page = pages[0]!;
  while (over() > 0 && page.sections.length) {
    page.sections.pop();
    page.sectionsOmitted = (page.sectionsOmitted ?? 0) + 1;
  }
  const rec = frag.elements[0];
  while (rec?.textRuns?.length && over() > 0) {
    rec.clipped = true;
    const last = rec.textRuns.pop()!;
    const space = -over() - 4;
    if (space > 0) {
      const part = clipBytes(last, space);
      if (jsonBytes(part) <= space + 2) rec.textRuns.push(part);
      break;
    }
  }
  for (const k of ["text", "href", "alt"] as const) {
    const v = rec?.[k];
    if (!rec || over() <= 0) return;
    if (v === null || v === undefined) continue;
    rec.clipped = true; // the marker counts against the budget too
    rec[k] = clipBytes(v, Math.max(0, Buffer.byteLength(v) - over()));
  }
}

/**
 * The projection of a verified base. Unknown filters refuse (`bad_page`, `no_section`); a stashId read refuses as the
 * writer's `locate` does (`not_found`, `wrapper`, `ambiguous`). A section or stashId read is a detail read: every
 * mapped element `locate` accepts, with its `classes` and, for an img, its `media` ref. Every read carries `theme`.
 */
export function readSiteBase(base: { spec: SiteSpec; site: RenderedSite; bindings?: SiteBindings | null; css: string | null }, current: readonly SiteRevPage[], filter: SiteReadFilter = {}, maxBytes = SITE_READ_MAX_BYTES): SiteReadBody {
  const { spec, site } = base;
  if (filter.section !== undefined && filter.page === undefined) throw new SiteWriteError("a section filter needs its page: pass page as well", "bad_page");
  if (filter.stashId !== undefined && filter.page === undefined) throw new SiteWriteError("a stashId filter needs its page: pass page as well", "bad_page");
  if (filter.stashId !== undefined && filter.section !== undefined) throw new SiteWriteError("narrow a read with section or stashId, not both", "bad_value");
  const detail = filter.section !== undefined || filter.stashId !== undefined;
  const pis = spec.pages.map((_, pi) => pi).filter((pi) => filter.page === undefined || spec.pages[pi]!.path === filter.page);
  if (!pis.length) throw new SiteWriteError(`no page "${filter.page}" in this site`, "bad_page");
  // The exact element of a stashId read, located the writer's way before anything is projected.
  const exact = filter.stashId !== undefined ? locate(site, pis[0]!, filter.stashId) : null;
  const theme = siteTheme(spec, site, base.css);
  const pages = pis.map((pi) => ({ path: spec.pages[pi]!.path, title: spec.pages[pi]!.title, sections: spec.pages[pi]!.sections.map((s) => ({ key: s.key ?? null, name: s.name })) }));
  const fragments: SiteReadFragment[] = [];
  const pending: { elements: SiteReadElement[]; index: number; complete: SiteReadElement }[] = [];
  let used = jsonBytes(pages) + jsonBytes(theme);
  let full = false;
  let totalFragments = 0;
  let totalElements = 0;
  for (const pi of pis) {
    const page = spec.pages[pi]!;
    const slots: FragmentSlot[] = [...(spec.header ? (["header"] as const) : []), ...page.sections.map((_, si) => si), ...(spec.footer ? (["footer"] as const) : [])];
    const wanted = slots.filter((slot) => {
      if (exact) return slot === exact.frag;
      if (filter.section === undefined) return true;
      if (slot === "header" || slot === "footer") return filter.section === `@${slot}`;
      return page.sections[slot]!.key === filter.section;
    });
    if (!wanted.length) throw new SiteWriteError(`no section "${filter.section}" on page "${page.path}"`, "no_section");
    const byId = elementsById(current[pi]!.html);
    const records = new Map<FragmentSlot, ReturnType<typeof elementRecords>>();
    const recordsOf = (frag: FragmentSlot) => records.get(frag) ?? records.set(frag, elementRecords(site.fragments[pi]!.get(frag)!.html)).get(frag)!;
    for (const slot of wanted) {
      const f = site.fragments[pi]!.get(slot)!;
      const section = typeof slot === "number" ? page.sections[slot]! : null;
      const head = { page: page.path, part: section ? ("section" as const) : (slot as "header" | "footer"), key: section?.key ?? null, name: section?.name ?? null };
      totalFragments++;
      let kept: SiteReadFragment | null = null;
      if (!full) {
        const cost = jsonBytes({ ...head, elements: [], incomplete: true }) + 1;
        if (!exact && used + cost > maxBytes) full = true;
        else {
          used += cost;
          kept = { ...head, elements: [] };
          fragments.push(kept);
        }
      }
      for (const stashId of exact ? [filter.stashId!] : f.ids) {
        let at;
        try {
          at = locate(site, pi, stashId);
        } catch (e) {
          if (e instanceof SiteWriteError) continue; // wrapper, ambiguous or repaired: not addressable
          throw e;
        }
        const el = byId.get(stashId);
        if (!el) continue;
        const tag = el.tagName;
        const leaf = !NEVER_TEXT.has(tag) && at.src.endTagStart !== null ? elementText(el) : null;
        const [text, t] = clip(leaf, SITE_READ_TEXT_MAX);
        const runs = leaf === null && !NEVER_TEXT.has(tag) && at.src.endTagStart !== null ? ownRuns(el) : [];
        const textRuns = runs.slice(0, 64).map(r => r.value.slice(0, SITE_READ_TEXT_MAX));
        const runsClipped = runs.length > textRuns.length || runs.some(r => r.value.length > SITE_READ_TEXT_MAX);
        const [href, h] = clip(tag === "a" ? attr(el, "href") : null, ATTR_MAX);
        const [alt, a] = clip(tag === "img" ? attr(el, "alt") : null, ATTR_MAX);
        let removable = true;
        try {
          locateRemovable(site, pi, stashId, recordsOf);
        } catch (e) {
          if (!(e instanceof SiteWriteError)) throw e;
          removable = false;
        }
        // Nothing an operation can do to it: no text or attribute to change, and remove_element refuses it. A detail
        // read lists it anyway: a class op can still address it.
        const scroll = detail ? el.attrs.filter(a => a.name.startsWith("data-sc-")) : [];
        const isMedia = detail && (tag === "video" || tag === "source" || tag === "img");
        const src = isMedia ? attr(el, "src") : null;
        const resolved: SiteReadElement["resolved"] = src ? { src, kind: /\.(mp4|webm|mov|m4v)$/i.test(src) ? "video" : "image" } : null;
        if (!detail && !runs.length && !removable && text === null && href === null && alt === null) continue;
        totalElements++;
        if (!kept || full) continue;
        const c = detail ? classesOf(el) : null;
        const rec: SiteReadElement = {
          stashId,
          tag,
          text,
          href,
          alt,
          ...(textRuns.length ? { textRuns } : {}),
          ...(runsClipped || t || h || a || c?.clipped ? { clipped: true as const } : {}),
          ...(removable ? {} : { removable: false as const }),
          ...(c ? { classes: c.classes } : {}),
          ...(c?.clipped ? { classesClipped: true as const } : {}),
          ...(scroll.length ? { scroll: Object.fromEntries(scroll.map(a => [a.name, a.value])) } : {}),
          ...(isMedia ? { resolved, media: mediaOf(spec, base.bindings ?? null, at, el) } : {}),
        };
        // Pay for the omission marker with two null fields that never apply to mixed text.
        // Even a completely full read can then keep every address from the run-free projection.
        const compact: SiteReadElement = !detail && textRuns.length
          ? { stashId, tag, href, clipped: true, ...(rec.removable === false ? { removable: false } : {}) }
          : rec;
        const cost = jsonBytes(compact) + 1;
        if (!exact && used + cost > maxBytes) {
          full = true;
          kept.incomplete = true;
          continue;
        }
        used += cost;
        if (compact !== rec) pending.push({ elements: kept.elements, index: kept.elements.length, complete: rec });
        kept.elements.push(compact);
      }
    }
  }
  if (exact) fitExact(pages, fragments[0]!, theme, maxBytes - EXACT_ENVELOPE_BYTES);
  const body = { title: spec.title, pages, fragments, ...(full ? { truncated: true as const, total: { fragments: totalFragments, elements: totalElements } } : {}), theme };
  // Leave room for cappedRead's untrusted prefix, make id, revision and truncated flag.
  if (pending.length && !full) {
    let remaining = maxBytes - jsonBytes(body) - 256;
    for (const { elements, index, complete } of pending) {
      const extra = jsonBytes(complete) - jsonBytes(elements[index]);
      if (extra > remaining) continue;
      remaining -= extra;
      elements[index] = complete;
    }
  }
  return body;
}
