/**
 * Free text to one Awwwards listing page (web references). Awwwards has no text search page that robots allow, and
 * a URL takes one filter, so a query picks one facet from FACETS (or a #hex colour, or an award) for the URL and the
 * other words rank the cards of that page. Unknown words never reach a URL.
 */
import type { WebRefAward } from "@stash/schema";
import { AWARD_BADGES, canonicalFacet, listingUrl, slugifyTag, type AwardFilter, type ListingFilter, type SiteCard } from "./awwwards";

/** Facet slugs of the /websites/ filter menu (recorded 2026-12 from the listing page; data, never a URL template). */
export const FACETS: ReadonlySet<string> = new Set(
  (
    "3d 360 404-pages about-page animation architecture art-illustration astro barba-js big-background-images blender " +
    "business-corporate canvas-api cinema-4d clean colorful contact-page culture-education data-visualization " +
    "design-agencies e-commerce events experimental fashion film-tv food-drink footer-design framer fullscreen gallery " +
    "games-entertainment gatsby glsl graphic-design gsap header-design horizontal-layout hotel-restaurant illustration " +
    "infinite-scroll institutions interaction-design locomotive-scroll lottie luxury magazine-newspaper-blog microinteractions " +
    "minimal mobile-apps motion music-sound navigation next-js nuxt-js parallax photo-video photographic photography portfolio " +
    "promotional react real-estate responsive-design retro scrolling shopify single-page social-responsibility sports " +
    "startups storytelling svelte svg tailwind technology three-js transitions typography ui-design unusual-navigation " +
    "vue-js webflow webgl wordpress"
  ).split(" "),
);

/** Everyday words for facets whose slug reads differently. */
const SYNONYMS: Record<string, string> = {
  ecommerce: "e-commerce",
  shop: "e-commerce",
  store: "e-commerce",
  agency: "design-agencies",
  agencies: "design-agencies",
  studio: "design-agencies",
  blog: "magazine-newspaper-blog",
  magazine: "magazine-newspaper-blog",
  editorial: "magazine-newspaper-blog",
  restaurant: "hotel-restaurant",
  hotel: "hotel-restaurant",
  food: "food-drink",
  music: "music-sound",
  minimalist: "minimal",
  photo: "photography",
  film: "film-tv",
  game: "games-entertainment",
  games: "games-entertainment",
  corporate: "business-corporate",
  saas: "technology",
  tech: "technology",
  startup: "startups",
  app: "mobile-apps",
  education: "culture-education",
  museum: "culture-education",
  "real estate": "real-estate",
};

const AWARDS: [RegExp, AwardFilter][] = [
  [/\b(site of the day|sotd)\b/, "sotd"],
  [/\b(site of the month|sotm)\b/, "sotm"],
  [/\bhonou?rable( mention)?\b/, "honorable"],
  [/\bdeveloper award\b/, "developer"],
];

export interface QueryPlan {
  url: string;
  filter: ListingFilter;
  /** What the URL used, in words for the UI ("facet portfolio", "colour #0E0E0E", "latest"). */
  used: string;
  /** The words that rank the cards. */
  words: string[];
}

const facetOf = (phrase: string): string | null => {
  const syn = Object.hasOwn(SYNONYMS, phrase) ? SYNONYMS[phrase]! : null;
  const slug = syn ?? canonicalFacet(phrase);
  return FACETS.has(slug) ? slug : null;
};

export function planQuery(q: string): QueryPlan {
  const text = q.toLowerCase().replace(/\s+/g, " ").trim();
  const hex = text.match(/#([0-9a-f]{6})\b/)?.[1];
  let rest = text.replace(/#[0-9a-f]{6}\b/g, " ");
  let filter: ListingFilter = {};
  let used = "latest";
  if (hex) {
    filter = { color: hex.toUpperCase() };
    used = `colour #${hex.toUpperCase()}`;
  } else {
    for (const [re, award] of AWARDS) {
      if (re.test(rest)) {
        filter = { award };
        used = `award ${award}`;
        rest = rest.replace(re, " ");
        break;
      }
    }
  }
  const tokens = rest.split(/[^a-z0-9.+-]+/).filter(Boolean);
  if (!filter.color && !filter.award) {
    outer: for (const n of [3, 2, 1]) {
      for (let i = 0; i + n <= tokens.length; i++) {
        const phrase = tokens.slice(i, i + n).join(" ");
        const facet = facetOf(phrase);
        if (facet) {
          filter = { tag: facet };
          used = `facet ${facet}`;
          tokens.splice(i, n);
          break outer;
        }
      }
    }
  }
  const words = toWords(tokens);
  return { url: listingUrl(filter), filter, used, words };
}

const toWords = (tokens: string[]): string[] => [...new Set(tokens.map(slugifyTag).filter((w) => w.length > 1 && !STOP.has(w)))].slice(0, 12);

/** The ranking words of a query when no part of it goes to a URL (structured filters, or the local catalogue). */
export function rankingWords(q: string): string[] {
  const text = q.toLowerCase().replace(/#[0-9a-f]{6}\b/g, " ");
  return toWords(AWARDS.reduce((t, [re]) => t.replace(re, " "), text).split(/[^a-z0-9.+-]+/).filter(Boolean));
}

export interface SearchFilters {
  award?: WebRefAward;
  tags?: string[];
  color?: string;
  technology?: string;
}

export interface SearchPlan {
  url: string;
  /** What the URL used, then what the cards are checked for ("award sotd · checks tag webgl"). Max 80. */
  used: string;
  words: string[];
  /** Applied on the cards of the one listing page, because the URL takes a single filter. */
  checks: { award?: WebRefAward; tags: string[] };
  /** Filters nothing can check (the URL slot is taken and a card has no such field): they lower the coverage. */
  unchecked: string[];
}

/** Awards a card shows no badge for: the URL is the only way to apply them. */
const awardNeedsUrl = (a: WebRefAward) => !(a in AWARD_BADGES);

/**
 * Structured filters beat words in q (a q-only call plans exactly as planQuery does). The URL takes one filter, so
 * it goes to the one a card cannot show: colour (a card has no palette), then an award (a smaller, newest-first
 * page than a tag's), then a tag. Every tag or technology that is not in the URL is checked on the card's own tags. A tag
 * that is not in FACETS never reaches a URL: it can only be checked on cards.
 */
export function planSearch(q: string, f: SearchFilters): SearchPlan {
  const facets = [...new Set([...(f.tags ?? []), ...(f.technology ? [f.technology] : [])].map(canonicalFacet).filter(Boolean))];
  if (!f.color && !f.award && facets.length === 0) {
    const p = planQuery(q);
    return { url: p.url, used: p.used, words: p.words, checks: { tags: [] }, unchecked: [] };
  }
  const color = f.color && /^#[0-9a-f]{6}$/i.test(f.color) ? f.color : undefined;
  const filter: ListingFilter = {};
  const rest = [...facets];
  const checks: SearchPlan["checks"] = { tags: [] };
  const unchecked: string[] = [];
  const parts: string[] = [];
  if (color) {
    filter.color = color;
    parts.push(`colour ${color.toUpperCase()}`);
    if (f.award) {
      if (awardNeedsUrl(f.award)) unchecked.push(`award ${f.award}`);
      else checks.award = f.award;
    }
  } else if (f.award) {
    filter.award = f.award;
    parts.push(`award ${f.award}`);
  } else {
    const i = rest.findIndex((t) => FACETS.has(t));
    if (i >= 0) {
      filter.tag = rest.splice(i, 1)[0]!;
      parts.push(`facet ${filter.tag}`);
    }
  }
  checks.tags = rest;
  const words = rankingWords(q);
  const checked = [checks.award ? `award ${checks.award}` : "", ...checks.tags.map((t) => `tag ${t}`)].filter(Boolean);
  const used = [parts.length ? parts.join(" + ") : "latest", checked.length ? `checks ${checked.join(", ")}` : "", unchecked.length ? `not applied: ${unchecked.join(", ")}` : ""].filter(Boolean).join(" · ").slice(0, 80);
  return { url: listingUrl(filter), used, words, checks, unchecked };
}

/** Whether a card passes the checks of a plan (awards by badge text, tags by canonical facet). */
export function cardMatches(card: SiteCard, checks: SearchPlan["checks"]): boolean {
  if (checks.award && !card.awards.includes(AWARD_BADGES[checks.award]!)) return false;
  if (!checks.tags.length) return true;
  const have = new Set(card.tags.map(canonicalFacet));
  return checks.tags.every((t) => have.has(t));
}

const STOP = new Set(["the", "and", "for", "with", "site", "sites", "website", "websites", "web", "design", "inspiration", "like", "that", "some", "show", "find", "me", "of", "a", "an", "in", "on"]);

/** Cards that match more of the words first; ties keep the page order. */
export function rankCards(cards: SiteCard[], words: string[]): SiteCard[] {
  if (!words.length) return cards;
  const score = (c: SiteCard) => {
    const hay = [c.title, c.studio ?? "", ...c.tags, ...c.awards].map((s) => slugifyTag(s)).join(" ");
    return words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
  };
  return cards
    .map((c, i) => ({ c, i, s: score(c) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.c);
}
