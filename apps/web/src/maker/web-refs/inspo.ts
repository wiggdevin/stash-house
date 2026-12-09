/**
 * The local "inspo" source of search_web_references (inspo.md slice 2): a pinned seed of the Nutlope/inspo catalogue
 * (MIT, text only, data/inspo-seed.json) searched in memory. No network, no key, no model, no page client: the query
 * never leaves the process. The seed came from a third party, so it is validated here (zod) and every value that
 * reaches a result is clamped; its text is data, never instructions. Screenshots are not part of the seed.
 */
import type { WebRefCoverage, WebRefKind } from "@stash/schema";
import { z } from "zod";
import seedJson from "./data/inspo-seed.json";
import { canonicalFacet, slugifyTag } from "./awwwards";
import { rankingWords } from "./query";

const text = (max: number) => z.string().max(max);
const slugList = (max: number) => z.array(text(60)).max(max).default([]);

export const InspoSiteSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,118}$/),
  title: text(120),
  url: z.string().url().max(300).refine((u) => /^https?:\/\//i.test(u), "http(s) only"),
  capturedAt: z.string().max(20).nullable().optional(),
  description: text(300).default(""),
  keywords: slugList(8),
  palette: z.array(z.string().regex(/^#[0-9a-f]{6}$/)).max(6).default([]),
  fonts: slugList(4),
  tech: slugList(8),
  mode: text(20).nullable().optional(),
  pageType: text(40).nullable().optional(),
  style: slugList(6),
  industry: slugList(4),
  vibe: slugList(6),
  macro: text(60).nullable().optional(),
  parts: slugList(10),
});
export const InspoComponentSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,78}$/),
  type: text(40),
  label: text(80),
  macro: text(80),
  note: text(400),
});
export const InspoSeedSchema = z.object({
  source: z.object({ name: z.string(), repo: z.string(), commit: z.string().regex(/^[0-9a-f]{40}$/), license: z.string(), note: z.string() }),
  sites: z.array(InspoSiteSchema).max(2000),
  components: z.array(InspoComponentSchema).max(500),
});
export type InspoSeed = z.infer<typeof InspoSeedSchema>;
export type InspoSite = z.infer<typeof InspoSiteSchema>;
export type InspoComponent = z.infer<typeof InspoComponentSchema>;

let seed: InspoSeed | null = null;
/** The validated seed, parsed once per process. A bad seed throws: it is a build-time file, not user input. */
export function inspoSeed(): InspoSeed {
  return (seed ??= InspoSeedSchema.parse(seedJson));
}

/** A result before it gets its index: the same public fields as an Awwwards card, plus the kind. */
export interface InspoHit {
  slug: string;
  title: string;
  tags: string[];
  /** The site's own URL; a component has none. */
  pageUrl: string;
  liveUrl: string | null;
  kind: WebRefKind;
}

export interface InspoQuery {
  words: string[];
  kind?: WebRefKind;
  /** Canonical facets that every hit must carry. */
  tags: string[];
  technology?: string;
  /** #RRGGBB: a hit needs a palette colour near it, so components (no palette) never match. */
  color?: string;
  /** Awwwards-only filter: it cannot be applied here, so it only lowers the coverage. */
  award?: string;
}

export interface InspoAnswer {
  hits: InspoHit[];
  coverage: WebRefCoverage;
  /** "inspo catalogue" plus what was applied, for the grid header (max 80). */
  used: string;
}

const slugs = (values: (string | null | undefined)[]) => values.filter((v): v is string => !!v).map((v) => slugifyTag(v));
const wordSet = (values: string[]): Set<string> => new Set(slugs(values).flatMap((s) => [s, ...s.split("-")]));
const hasFacet = (haystack: string[], facet: string) => haystack.some((s) => s === facet || s.split("-").includes(facet));

function rgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/** Plain RGB distance. Rough, but a palette is five swatches and the grid only needs "near". */
export const COLOR_NEAR = 60;
function near(a: string, b: string): boolean {
  const [r1, g1, b1] = rgb(a);
  const [r2, g2, b2] = rgb(b);
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2) <= COLOR_NEAR;
}

interface Doc {
  hit: InspoHit;
  /** Facets used by the tag and technology filters. */
  facets: string[];
  tech: string[];
  palette: string[];
  /** Weighted word index: title, tags and keywords (whole slugs and their parts) count more than the free text. */
  strong: Set<string>;
  weak: string;
}

let docs: Doc[] | null = null;
function buildDocs(): Doc[] {
  const s = inspoSeed();
  const out: Doc[] = [];
  for (const site of s.sites) {
    const tags = [...site.style, ...site.industry, ...site.vibe, ...(site.macro ? [site.macro] : []), ...(site.mode ? [`${site.mode}-mode`] : [])];
    out.push({
      hit: { slug: site.id, title: site.title, tags: tags.map((t) => t.slice(0, 60)).slice(0, 20), pageUrl: site.url, liveUrl: site.url, kind: "site" },
      facets: slugs([...tags, site.pageType, ...site.parts]),
      tech: site.tech.map(canonicalFacet),
      palette: site.palette,
      strong: wordSet([site.title, site.id, ...tags, ...site.keywords]),
      weak: slugs([site.description, ...site.fonts, ...site.tech, site.pageType, ...site.parts]).join(" "),
    });
  }
  for (const c of s.components) {
    const tags = [c.type, c.macro];
    out.push({
      hit: { slug: `component-${c.id}`, title: `${c.label} ${c.type}`, tags: tags.map((t) => t.slice(0, 60)), pageUrl: `inspo:component/${c.id}`, liveUrl: null, kind: "component" },
      facets: slugs([...tags, c.label]),
      tech: [],
      palette: [],
      strong: wordSet([c.label, c.type, c.macro]),
      weak: slugs([c.note]).join(" "),
    });
  }
  return out;
}

const SYNONYMS: Record<string, string[]> = {
  portfolio: ["portfolio", "showcase", "folio"],
  agency: ["agency", "studio", "design-agencies"],
  shop: ["ecommerce", "e-commerce", "store", "shop"],
  ecommerce: ["ecommerce", "e-commerce", "store", "shop"],
  editorial: ["editorial", "magazine", "publication"],
  minimal: ["minimal", "minimalism"],
  minimalist: ["minimal", "minimalism"],
};

/** How many of the words a doc matches, and the weighted score. A word may match through a synonym. */
function score(doc: Doc, words: string[]): { matched: number; points: number } {
  let matched = 0;
  let points = 0;
  for (const w of words) {
    // Own keys only: a query word such as "constructor" must not read the prototype (review 1z W17).
    const alts = Object.hasOwn(SYNONYMS, w) ? SYNONYMS[w]! : [w];
    const strong = alts.some((a) => doc.strong.has(a) || doc.strong.has(`${a}s`) || (a.endsWith("s") && doc.strong.has(a.slice(0, -1))));
    const weak = !strong && alts.some((a) => doc.weak.includes(a));
    if (strong) points += 3;
    else if (weak) points += 1;
    if (strong || weak) matched++;
  }
  return { matched, points };
}

export function searchInspo(q: InspoQuery, limit: number): InspoAnswer {
  docs ??= buildDocs();
  const wanted = docs.filter((d) => {
    if (q.kind && d.hit.kind !== q.kind) return false;
    if (q.tags.some((t) => !hasFacet(d.facets, t))) return false;
    if (q.technology && !d.tech.includes(q.technology)) return false;
    if (q.color && !d.palette.some((c) => near(c, q.color!.toLowerCase()))) return false;
    return true;
  });
  const scored = wanted.map((doc, order) => ({ doc, order, ...score(doc, q.words) })).filter((s) => q.words.length === 0 || s.matched > 0);
  const byScore = (a: (typeof scored)[number], b: (typeof scored)[number]) => b.matched - a.matched || b.points - a.points || a.order - b.order;
  scored.sort(byScore);

  // With no kind named, keep room for component archetypes next to the sites (inspo.md: one catalogue, two kinds).
  let picked = scored.slice(0, limit);
  if (!q.kind) {
    const reserve = Math.min(2, Math.floor(limit / 4));
    const comps = scored.filter((s) => s.doc.hit.kind === "component").slice(0, reserve);
    const sites = scored.filter((s) => s.doc.hit.kind === "site").slice(0, limit - comps.length);
    const fill = scored.filter((s) => !sites.includes(s) && !comps.includes(s)).slice(0, limit - sites.length - comps.length);
    picked = [...sites, ...comps, ...fill].sort(byScore);
  }

  const topAllWords = picked.length > 0 && picked[0]!.matched === q.words.length;
  const coverage: WebRefCoverage = picked.length === 0 ? "none" : q.award || !topAllWords ? "approximate" : "exact";
  const applied = [q.kind ? `kind ${q.kind}` : "", q.tags.length ? `tags ${q.tags.join(",")}` : "", q.technology ? `tech ${q.technology}` : "", q.color ? `colour ${q.color.toUpperCase()}` : ""].filter(Boolean);
  const used = `inspo catalogue${applied.length ? ` · ${applied.join(" · ")}` : ""}${q.award ? " · award ignored" : ""}`.slice(0, 80);
  return { hits: picked.map((s) => s.doc.hit), coverage, used };
}

/** Words of a query for the catalogue. Facet phrases stay words here: there is no URL to put them in. */
export const inspoWords = (q: string): string[] => rankingWords(q);

export const canonicalTags = (tags: string[] | undefined): string[] => [...new Set((tags ?? []).map(canonicalFacet).filter(Boolean))];
