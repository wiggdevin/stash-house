/**
 * The read projection of a verified site base (S3b-2b decision 7): pages, ordered sections and the emitted elements
 * an operation can address, per page and fragment in document order. Pure: no files, resolver or writes.
 * Eligibility is the targeted writer's own (`locate`, `locateRemovable`, `NEVER_TEXT`): wrappers and repaired or
 * ambiguous sources are never listed; an authored fragment root is listed only for its text or attribute, marked
 * `removable: false` (fix batch WARN 2). Whole-batch checks can still refuse a listed address in context.
 * Bounded where it is built (fix batch WARN 1): records stop at `maxBytes` of JSON, the last kept fragment is marked
 * incomplete, and `truncated` with `total` says how much the read matched. The agent cuts the final tool text exactly.
 */
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { SITE_READ_MAX_BYTES, SITE_READ_TEXT_MAX, type SiteReadElement, type SiteReadFragment, type SiteSpec } from "@stash/schema";
import type { FragmentSlot, RenderedSite } from "./build";
import { elementText } from "./edit";
import { elementRecords, locate, locateRemovable, NEVER_TEXT, SiteWriteError, type SiteRevPage } from "./write";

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

export interface SiteReadFilter {
  page?: string;
  /** A body section key, or "@header" / "@footer" for the page's copy of the shared fragment. Needs `page`. */
  section?: string;
}

export interface SiteReadBody {
  title: string;
  pages: { path: string; title: string; sections: { key: string | null; name: string }[] }[];
  fragments: SiteReadFragment[];
  truncated?: true;
  total?: { fragments: number; elements: number };
}

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/** The projection of a verified base. Unknown filters refuse (`bad_page`, `no_section`). */
export function readSiteBase(base: { spec: SiteSpec; site: RenderedSite }, current: readonly SiteRevPage[], filter: SiteReadFilter = {}, maxBytes = SITE_READ_MAX_BYTES): SiteReadBody {
  const { spec, site } = base;
  if (filter.section !== undefined && filter.page === undefined) throw new SiteWriteError("a section filter needs its page", "bad_page");
  const pis = spec.pages.map((_, pi) => pi).filter((pi) => filter.page === undefined || spec.pages[pi]!.path === filter.page);
  if (!pis.length) throw new SiteWriteError(`no page "${filter.page}" in this site`, "bad_page");
  const pages = pis.map((pi) => ({ path: spec.pages[pi]!.path, title: spec.pages[pi]!.title, sections: spec.pages[pi]!.sections.map((s) => ({ key: s.key ?? null, name: s.name })) }));
  const fragments: SiteReadFragment[] = [];
  let used = jsonBytes(pages);
  let full = false;
  let totalFragments = 0;
  let totalElements = 0;
  for (const pi of pis) {
    const page = spec.pages[pi]!;
    const slots: FragmentSlot[] = [...(spec.header ? (["header"] as const) : []), ...page.sections.map((_, si) => si), ...(spec.footer ? (["footer"] as const) : [])];
    const wanted = slots.filter((slot) => {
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
        if (used + cost > maxBytes) full = true;
        else {
          used += cost;
          kept = { ...head, elements: [] };
          fragments.push(kept);
        }
      }
      for (const stashId of f.ids) {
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
        const [href, h] = clip(tag === "a" ? attr(el, "href") : null, ATTR_MAX);
        const [alt, a] = clip(tag === "img" ? attr(el, "alt") : null, ATTR_MAX);
        let removable = true;
        try {
          locateRemovable(site, pi, stashId, recordsOf);
        } catch (e) {
          if (!(e instanceof SiteWriteError)) throw e;
          removable = false;
        }
        // Nothing an operation can do to it: no text or attribute to change, and remove_element refuses it.
        if (!removable && text === null && href === null && alt === null) continue;
        totalElements++;
        if (!kept || full) continue;
        const rec: SiteReadElement = { stashId, tag, text, href, alt, ...(t || h || a ? { clipped: true as const } : {}), ...(removable ? {} : { removable: false as const }) };
        const cost = jsonBytes(rec) + 1;
        if (used + cost > maxBytes) {
          full = true;
          kept.incomplete = true;
          continue;
        }
        used += cost;
        kept.elements.push(rec);
      }
    }
  }
  return { title: spec.title, pages, fragments, ...(full ? { truncated: true as const, total: { fragments: totalFragments, elements: totalElements } } : {}) };
}
