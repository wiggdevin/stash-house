import type { WebRefAward } from "@stash/schema";
import { AWARD_BADGES, canonicalFacet, listingUrl, slugifyTag, type AwardFilter, type ListingFilter, type SiteCard } from "./awwwards";

export const FACETS: ReadonlySet<string> = new Set((
  "3d 360 404-pages about-page animation architecture art-illustration astro barba-js big-background-images blender " +
  "business-corporate canvas-api cinema-4d clean colorful contact-page culture-education data-visualization " +
  "design-agencies e-commerce events experimental fashion film-tv food-drink footer-design framer fullscreen gallery " +
  "games-entertainment gatsby glsl graphic-design gsap header-design horizontal-layout hotel-restaurant illustration " +
  "infinite-scroll institutions interaction-design locomotive-scroll lottie luxury magazine-newspaper-blog microinteractions " +
  "minimal mobile-apps motion music-sound navigation next-js nuxt-js parallax photo-video photographic photography portfolio " +
  "promotional react real-estate responsive-design retro scrolling shopify single-page social-responsibility sports " +
  "startups storytelling svelte svg tailwind technology three-js transitions typography ui-design unusual-navigation vue-js webflow webgl wordpress"
).split(" "));

const SYNONYMS: Record<string, string> = {
  ecommerce: "e-commerce", shop: "e-commerce", store: "e-commerce", agency: "design-agencies", agencies: "design-agencies", studio: "design-agencies",
  blog: "magazine-newspaper-blog", magazine: "magazine-newspaper-blog", editorial: "magazine-newspaper-blog", restaurant: "hotel-restaurant",
  hotel: "hotel-restaurant", food: "food-drink", music: "music-sound", minimalist: "minimal", photo: "photography", film: "film-tv",
  game: "games-entertainment", games: "games-entertainment", corporate: "business-corporate", saas: "technology", tech: "technology",
  startup: "startups", app: "mobile-apps", education: "culture-education", museum: "culture-education", "real estate": "real-estate",
};
const AWARDS: [RegExp, AwardFilter][] = [[/\b(site of the day|sotd)\b/, "sotd"], [/\b(site of the month|sotm)\b/, "sotm"], [/\bhonou?rable( mention)?\b/, "honorable"], [/\bdeveloper award\b/, "developer"]];
const STOP = new Set("the and for with site sites website websites web design inspiration like that some show find me of a an in on".split(" "));
const toWords = (tokens: string[]) => [...new Set(tokens.map(slugifyTag).filter((w) => w.length > 1 && !STOP.has(w)))].slice(0, 12);
const facetOf = (phrase: string) => { const slug = (Object.hasOwn(SYNONYMS, phrase) ? SYNONYMS[phrase]! : null) ?? canonicalFacet(phrase); return FACETS.has(slug) ? slug : null; };

export function planQuery(q: string) {
  const text = q.toLowerCase().replace(/\s+/g, " ").trim();
  const hex = text.match(/#([0-9a-f]{6})\b/)?.[1];
  let rest = text.replace(/#[0-9a-f]{6}\b/g, " "), filter: ListingFilter = {}, used = "latest";
  if (hex) { filter = { color: hex.toUpperCase() }; used = `colour #${hex.toUpperCase()}`; }
  else for (const [re, award] of AWARDS) if (re.test(rest)) { filter = { award }; used = `award ${award}`; rest = rest.replace(re, " "); break; }
  const tokens = rest.split(/[^a-z0-9.+-]+/).filter(Boolean);
  if (!filter.color && !filter.award) {
    outer: for (const n of [3, 2, 1]) for (let i = 0; i + n <= tokens.length; i++) {
      const facet = facetOf(tokens.slice(i, i + n).join(" "));
      if (facet) { filter = { tag: facet }; used = `facet ${facet}`; tokens.splice(i, n); break outer; }
    }
  }
  return { url: listingUrl(filter), filter, used, words: toWords(tokens) };
}

export const rankingWords = (q: string) => toWords(AWARDS.reduce((t, [re]) => t.replace(re, " "), q.toLowerCase().replace(/#[0-9a-f]{6}\b/g, " ")).split(/[^a-z0-9.+-]+/).filter(Boolean));

export function planSearch(q: string, f: { award?: WebRefAward; tags?: string[]; color?: string; technology?: string }) {
  const facets = [...new Set([...(f.tags ?? []), ...(f.technology ? [f.technology] : [])].map(canonicalFacet).filter(Boolean))];
  if (!f.color && !f.award && !facets.length) {
    const p = planQuery(q);
    return { url: p.url, used: p.used, words: p.words, checks: { tags: [] as string[], award: undefined as WebRefAward | undefined }, unchecked: [] as string[] };
  }
  const color = f.color && /^#[0-9a-f]{6}$/i.test(f.color) ? f.color : undefined;
  const filter: ListingFilter = {}, rest = [...facets], checks: { award?: WebRefAward; tags: string[] } = { tags: [] }, unchecked: string[] = [], parts: string[] = [];
  if (color) {
    filter.color = color; parts.push(`colour ${color.toUpperCase()}`);
    if (f.award) { if (!(f.award in AWARD_BADGES)) unchecked.push(`award ${f.award}`); else checks.award = f.award; }
  } else if (f.award) { filter.award = f.award; parts.push(`award ${f.award}`); }
  else {
    const i = rest.findIndex((t) => FACETS.has(t));
    if (i >= 0) { filter.tag = rest.splice(i, 1)[0]!; parts.push(`facet ${filter.tag}`); }
  }
  checks.tags = rest;
  const checked = [checks.award ? `award ${checks.award}` : "", ...checks.tags.map((t) => `tag ${t}`)].filter(Boolean);
  const used = [parts.length ? parts.join(" + ") : "latest", checked.length ? `checks ${checked.join(", ")}` : "", unchecked.length ? `not applied: ${unchecked.join(", ")}` : ""].filter(Boolean).join(" · ").slice(0, 80);
  return { url: listingUrl(filter), used, words: rankingWords(q), checks, unchecked };
}

export function cardMatches(card: SiteCard, checks: { award?: WebRefAward; tags: string[] }): boolean {
  if (checks.award && !card.awards.includes(AWARD_BADGES[checks.award]!)) return false;
  if (!checks.tags.length) return true;
  const have = new Set(card.tags.map(canonicalFacet));
  return checks.tags.every((t) => have.has(t));
}

export function rankCards(cards: SiteCard[], words: string[]): SiteCard[] {
  if (!words.length) return cards;
  const score = (c: SiteCard) => {
    const hay = [c.title, c.studio ?? "", ...c.tags, ...c.awards].map(slugifyTag).join(" ");
    return words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
  };
  return cards.map((c, i) => ({ c, i, s: score(c) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.c);
}
