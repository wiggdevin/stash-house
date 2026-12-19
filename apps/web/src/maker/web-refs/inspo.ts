import type { WebRefCoverage, WebRefKind } from "@stash/schema";
import { z } from "zod";
import { canonicalFacet, slugifyTag } from "./awwwards";
import seedJson from "./data/inspo-seed.json";
import { rankingWords } from "./query";

const text = (max: number) => z.string().max(max);
const slugList = (max: number) => z.array(text(60)).max(max).default([]);

export const InspoSeedSchema = z.object({
  source: z.object({ name: z.string(), repo: z.string(), commit: z.string().regex(/^[0-9a-f]{40}$/), license: z.string(), note: z.string() }),
  sites: z.array(z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,118}$/), title: text(120),
    url: z.string().url().max(300).refine((u) => /^https?:\/\//i.test(u), "http(s) only"),
    capturedAt: z.string().max(20).nullable().optional(), description: text(300).default(""),
    keywords: slugList(8), palette: z.array(z.string().regex(/^#[0-9a-f]{6}$/)).max(6).default([]),
    fonts: slugList(4), tech: slugList(8), mode: text(20).nullable().optional(), pageType: text(40).nullable().optional(),
    style: slugList(6), industry: slugList(4), vibe: slugList(6), macro: text(60).nullable().optional(), parts: slugList(10),
  })).max(2000),
  components: z.array(z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,78}$/), type: text(40), label: text(80), macro: text(80), note: text(400),
  })).max(500),
});
type InspoSeed = z.infer<typeof InspoSeedSchema>;
interface InspoHit { slug: string; title: string; tags: string[]; pageUrl: string; liveUrl: string | null; kind: WebRefKind }
interface Doc { hit: InspoHit; facets: string[]; tech: string[]; palette: string[]; strong: Set<string>; weak: string }

let seed: InspoSeed | null = null, docs: Doc[] | null = null;
export const inspoSeed = (): InspoSeed => (seed ??= InspoSeedSchema.parse(seedJson));

const slugs = (values: (string | null | undefined)[]) => values.filter((v): v is string => !!v).map(slugifyTag);
const wordSet = (values: string[]) => new Set(slugs(values).flatMap((s) => [s, ...s.split("-")]));
const hasFacet = (hay: string[], facet: string) => hay.some((s) => s === facet || s.split("-").includes(facet));
const near = (a: string, b: string) => {
  const n1 = parseInt(a.slice(1), 16), n2 = parseInt(b.slice(1), 16);
  return Math.hypot(((n1 >> 16) & 255) - ((n2 >> 16) & 255), ((n1 >> 8) & 255) - ((n2 >> 8) & 255), (n1 & 255) - (n2 & 255)) <= 60;
};

function buildDocs(): Doc[] {
  const s = inspoSeed();
  return [
    ...s.sites.map((site): Doc => {
      const tags = [...site.style, ...site.industry, ...site.vibe, ...(site.macro ? [site.macro] : []), ...(site.mode ? [`${site.mode}-mode`] : [])];
      return {
        hit: { slug: site.id, title: site.title, tags: tags.map((t) => t.slice(0, 60)).slice(0, 20), pageUrl: site.url, liveUrl: site.url, kind: "site" },
        facets: slugs([...tags, site.pageType, ...site.parts]), tech: site.tech.map(canonicalFacet), palette: site.palette,
        strong: wordSet([site.title, site.id, ...tags, ...site.keywords]),
        weak: slugs([site.description, ...site.fonts, ...site.tech, site.pageType, ...site.parts]).join(" "),
      };
    }),
    ...s.components.map((c): Doc => {
      const tags = [c.type, c.macro];
      return {
        hit: { slug: `component-${c.id}`, title: `${c.label} ${c.type}`, tags: tags.map((t) => t.slice(0, 60)), pageUrl: `inspo:component/${c.id}`, liveUrl: null, kind: "component" },
        facets: slugs([...tags, c.label]), tech: [], palette: [], strong: wordSet([c.label, c.type, c.macro]), weak: slugs([c.note]).join(" "),
      };
    }),
  ];
}

const SYNONYMS: Record<string, string[]> = {
  portfolio: ["portfolio", "showcase", "folio"], agency: ["agency", "studio", "design-agencies"],
  shop: ["ecommerce", "e-commerce", "store", "shop"], ecommerce: ["ecommerce", "e-commerce", "store", "shop"],
  editorial: ["editorial", "magazine", "publication"], minimal: ["minimal", "minimalism"], minimalist: ["minimal", "minimalism"],
};

function score(doc: Doc, words: string[]) {
  let matched = 0, points = 0;
  for (const w of words) {
    const alts = Object.hasOwn(SYNONYMS, w) ? SYNONYMS[w]! : [w];
    const strong = alts.some((a) => doc.strong.has(a) || doc.strong.has(`${a}s`) || (a.endsWith("s") && doc.strong.has(a.slice(0, -1))));
    const weak = !strong && alts.some((a) => doc.weak.includes(a));
    if (strong) points += 3; else if (weak) points += 1;
    if (strong || weak) matched++;
  }
  return { matched, points };
}

export function searchInspo(
  q: { words: string[]; kind?: WebRefKind; tags: string[]; technology?: string; color?: string; award?: string },
  limit: number,
): { hits: InspoHit[]; coverage: WebRefCoverage; used: string } {
  docs ??= buildDocs();
  const wanted = docs.filter((d) =>
    (!q.kind || d.hit.kind === q.kind) && !q.tags.some((t) => !hasFacet(d.facets, t)) &&
    (!q.technology || d.tech.includes(q.technology)) && (!q.color || d.palette.some((c) => near(c, q.color!.toLowerCase()))),
  );
  const scored = wanted.map((doc, order) => ({ doc, order, ...score(doc, q.words) })).filter((s) => !q.words.length || s.matched > 0);
  const byScore = (a: (typeof scored)[number], b: (typeof scored)[number]) => b.matched - a.matched || b.points - a.points || a.order - b.order;
  scored.sort(byScore);

  let picked = scored.slice(0, limit);
  if (!q.kind) {
    const comps = scored.filter((s) => s.doc.hit.kind === "component").slice(0, Math.min(2, Math.floor(limit / 4)));
    const sites = scored.filter((s) => s.doc.hit.kind === "site").slice(0, limit - comps.length);
    const fill = scored.filter((s) => !sites.includes(s) && !comps.includes(s)).slice(0, limit - sites.length - comps.length);
    picked = [...sites, ...comps, ...fill].sort(byScore);
  }
  const coverage: WebRefCoverage = !picked.length ? "none" : q.award || picked[0]!.matched !== q.words.length ? "approximate" : "exact";
  const applied = [q.kind && `kind ${q.kind}`, q.tags.length && `tags ${q.tags.join(",")}`, q.technology && `tech ${q.technology}`, q.color && `colour ${q.color.toUpperCase()}`].filter(Boolean);
  return { hits: picked.map((s) => s.doc.hit), coverage, used: `inspo catalogue${applied.length ? ` · ${applied.join(" · ")}` : ""}${q.award ? " · award ignored" : ""}`.slice(0, 80) };
}

export const inspoWords = (q: string): string[] => rankingWords(q);
export const canonicalTags = (tags: string[] | undefined): string[] => [...new Set((tags ?? []).map(canonicalFacet).filter(Boolean))];
