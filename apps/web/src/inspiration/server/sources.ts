import { getAwwwardsClient } from "@/maker/web-refs/service";
import { BASE_URL, listingUrl, parseListing, thumbnailUrl } from "@/maker/web-refs/awwwards";
import { safeFetch } from "@/agent-server/research";
import { parseCards, type CardRule, type Find } from "./parse";

/**
 * Where a fan-out looks. Every page here answers this app's own user agent and is allowed by the site's robots.txt
 * (checked 2026-12-23; the guidelines page 2026-12-29). Places that refuse automated reads or need a sign-in are listed
 * in NEEDS_BROWSER instead: an agent with a real browser adds those finds through POST /api/assistant/inspiration.
 */
export type Topic = "guidelines" | "food" | "hospitality" | "app" | "shop" | "finance" | "health" | "fashion" | "travel" | "sport" | "education" | "music" | "culture" | "property" | "agency" | "ai" | "portfolio";

const TOPIC_WORDS: Record<Topic, string> = {
  guidelines: "brandbook brandbooks styleguide styleguides brand-guidelines",
  food: "food drink drinks wine wines winery vineyard cellar sommelier beer brewery whisky whiskey spirits cocktail coffee tea recipe recipes cooking kitchen grocery bakery chef",
  hospitality: "restaurant restaurants bar bars cafe hotel hotels hospitality resort dining booking",
  app: "app apps application applications software saas dashboard dashboards platform tool tools management manager tracker crm admin inventory mobile ios android productivity",
  shop: "shop store ecommerce e-commerce commerce retail checkout product products marketplace",
  finance: "finance fintech bank banking money payments invest investing crypto insurance accounting",
  health: "health healthcare medical clinic wellness fitness therapy doctor pharma",
  fashion: "fashion clothing apparel jewelry jewellery beauty cosmetics skincare luxury",
  travel: "travel trip tourism destination airline flights",
  sport: "sport sports football running gym athletic",
  education: "education school course courses learning university teaching",
  music: "music audio podcast band festival sound",
  culture: "culture museum art gallery exhibition film theatre theater",
  property: "property real-estate realestate housing architecture interior interiors furniture",
  agency: "agency studio consultancy branding",
  ai: "ai artificial machine-learning llm chatbot assistant",
  portfolio: "portfolio personal resume cv freelancer photographer photography",
};
const WORD_TOPIC = new Map(Object.entries(TOPIC_WORDS).flatMap(([t, words]) => words.split(" ").map((w) => [w, t as Topic] as const)));

const BRAND_GUIDE = /\b(?:brand|branding|identity|logo|style)[\s-]+(?:guide?lines?|guides?|books?|manuals?)\b/g;

/**
 * The subjects a brief names, in the order it names them. Guidelines come first wherever they are named: they are the
 * thing being made, and a gallery reads only its first pages. "Guide" or "guidelines" alone is not enough, as travel
 * and accessibility have them too.
 */
export function topicsOf(brief: string): Topic[] {
  const words = brief.toLowerCase().replace(/real estate/g, "real-estate").replace(BRAND_GUIDE, "brand-guidelines").split(/[^a-z-]+/).filter(Boolean);
  const topics = new Set(words.flatMap((w) => WORD_TOPIC.get(w) ?? []));
  return topics.delete("guidelines") ? ["guidelines", ...topics] : [...topics];
}

interface Gallery {
  name: string;
  origin: string;
  rule: CardRule;
  /** Pages per subject; a subject that is missing has no page there. */
  topics: Partial<Record<Topic, string>>;
  /** Read when no subject page fits: a gallery of one pattern is useful for any brief. null: skip instead. */
  anyBrief: string | null;
  tags: string[];
}

const GALLERIES: readonly Gallery[] = [
  { name: "Rebrand Gallery", origin: "https://www.rebrand.gallery", tags: ["brand identity"], anyBrief: "/",
    rule: { detail: /^\/(?:rebrand|bento)\/[^/]+\/?$/, image: /^https:\/\/cdn\.rebrand\.gallery\/images\/(?!.*[?&]w=64\b)/, order: "link-first" },
    topics: { guidelines: "/shots/brand-guidelines-examples", food: "/industries/food", hospitality: "/industries/hospitality", app: "/industries/software", shop: "/industries/retail", finance: "/industries/fintech", health: "/industries/healthcare", fashion: "/industries/fashion", travel: "/industries/travel", sport: "/industries/sports", education: "/industries/education", culture: "/industries/culture", property: "/industries/real-estate", agency: "/industries/agency", ai: "/industries/ai" } },
  { name: "Httpster", origin: "https://httpster.net", tags: ["website"], anyBrief: "/",
    rule: { detail: /^\/website\/[^/]+\/?$/, image: /^https:\/\/httpster\.net\/assets\/media\/.+\.(?:webp|jpe?g|png|avif)$/, order: "image-first" },
    topics: { food: "/type/food-drink/", app: "/type/application-or-software/", shop: "/type/online-store/", finance: "/type/finance/", health: "/type/health/", fashion: "/type/fashion/", travel: "/type/travel/", sport: "/type/sport/", education: "/type/education/", music: "/type/music/", culture: "/type/culture/", property: "/type/property/", agency: "/type/service/", portfolio: "/type/art-and-photography/" } },
  { name: "One Page Love", origin: "https://onepagelove.com", tags: ["website", "landing page"], anyBrief: "/inspiration/landing-page",
    rule: { detail: /^\/[a-z0-9][a-z0-9-]*\/?$/, image: /^https:\/\/assets\.onepagelove\.com\/.+\/wp-content\/uploads\//, order: "link-first" },
    topics: { food: "/inspiration/restaurant", hospitality: "/inspiration/restaurant", app: "/inspiration/app", shop: "/inspiration/product-physical", finance: "/inspiration/finance", travel: "/inspiration/accommodation", sport: "/inspiration/sport", music: "/inspiration/music-related", portfolio: "/inspiration/portfolio" } },
  { name: "SaaS Landing Page", origin: "https://saaslandingpage.com", tags: ["website", "saas"], anyBrief: null,
    rule: { detail: /^\/[a-z0-9][a-z0-9-]*\/?$/, image: /^https:\/\/saaslandingpage\.com\/wp-content\/uploads\/.+-\d+x\d+\.(?:png|jpe?g|webp)$/, order: "link-first" },
    topics: { app: "/", ai: "/", finance: "/" } },
  { name: "Navbar Gallery", origin: "https://www.navbar.gallery", tags: ["navigation"], anyBrief: "/",
    rule: { detail: /^\/navbar\/[^/]+\/?$/, image: /^https:\/\/cdn\.navbar\.gallery\/(?!favicons\/)/, order: "link-first" },
    topics: { food: "/style/food-drink", app: "/style/saas", shop: "/style/ecommerce", finance: "/style/finance", health: "/style/health", sport: "/style/sports", property: "/style/real-estate", agency: "/style/agency", ai: "/style/ai", portfolio: "/style/portfolio", culture: "/style/art", music: "/style/audio" } },
  { name: "Footer.design", origin: "https://www.footer.design", tags: ["footer"], anyBrief: "/", topics: {},
    rule: { detail: /^\/sites\/[^/]+\/?$/, image: /^https:\/\/cdn\.prod\.website-files\.com\//, order: "link-first" } },
  { name: "CTA Gallery", origin: "https://www.cta.gallery", tags: ["call to action"], anyBrief: "/", topics: {},
    rule: { detail: /^\/cta\/[^/]+\/?$/, image: /^https:\/\/framerusercontent\.com\/images\/[^?]+\.(?:jpe?g|png|webp|avif)/, order: "link-first" } },
];

/** Awwwards lists websites, so it has no page of guidelines: the brief's next subject picks the listing. */
const AWWWARDS_FACET: Record<Exclude<Topic, "guidelines">, string> = {
  food: "food-drink", hospitality: "hotel-restaurant", app: "mobile-apps", shop: "e-commerce", finance: "business-corporate", health: "social-responsibility", fashion: "fashion", travel: "hotel-restaurant",
  sport: "sports", education: "culture-education", music: "music-sound", culture: "culture-education", property: "real-estate", agency: "design-agencies", ai: "technology", portfolio: "portfolio",
};

export const NEEDS_BROWSER: readonly { source: string; detail: string }[] = [
  { source: "Pinterest", detail: "Needs a signed-in browser. An agent with a browser can add finds from here." },
  { source: "Savee", detail: "Needs a signed-in browser. An agent with a browser can add finds from here." },
  { source: "Mobbin", detail: "Needs a signed-in browser. An agent with a browser can add finds from here." },
  { source: "Dribbble, Behance, Land-book, Lapa, Siteinspire", detail: "These refuse automated reads. An agent with a browser can add finds from here." },
];

const PER_PAGE = 24, PAGES_PER_GALLERY = 2, HTML_MAX = 3 * 1024 * 1024, PAGE_TTL = 60 * 60 * 1000;
const PAGES = Symbol.for("stash.inspiration.pages");
type PageMemory = Map<string, { at: number; html: string }>;
const pages = (): PageMemory => ((globalThis as { [PAGES]?: PageMemory })[PAGES] ??= new Map());
export const forgetPagesForTests = () => pages().clear();

/** A gallery page, read at most once an hour however many briefs ask for it. */
async function readPage(url: string): Promise<string> {
  const held = pages().get(url);
  if (held && Date.now() - held.at < PAGE_TTL) return held.html;
  const res = await safeFetch(url, { accept: "text/html", timeoutMs: 15_000, maxBytes: HTML_MAX });
  if (!res.contentType.includes("html")) throw new Error("it did not answer with a web page");
  const html = Buffer.from(res.bytes).toString("utf8");
  if (pages().size >= 60) pages().delete(pages().keys().next().value!);
  pages().set(url, { at: Date.now(), html });
  return html;
}

export interface SourceOutcome { source: string; finds: Find[]; status: "ok" | "empty" | "failed" | "skipped"; detail: string }
const reason = (e: unknown) => (e instanceof Error ? e.message : "unknown error").slice(0, 200);

async function readGallery(g: Gallery, topics: readonly Topic[]): Promise<SourceOutcome> {
  const fitting = [...new Set(topics.flatMap((t) => g.topics[t] ?? []))].slice(0, PAGES_PER_GALLERY);
  // Beside real guidelines, the latest footers and buttons are only noise.
  const paths = fitting.length ? fitting : g.anyBrief && !topics.includes("guidelines") ? [g.anyBrief] : [];
  if (!paths.length) return { source: g.name, finds: [], status: "skipped", detail: "Nothing there fits this brief." };
  const finds = new Map<string, Find>(), problems: string[] = [], read: string[] = [];
  // One page at a time per site.
  for (const path of paths) {
    try {
      const html = await readPage(g.origin + path);
      read.push(path);
      const tags = [...g.tags, ...topics.filter((t) => g.topics[t] === path)];
      for (const f of parseCards(html, g.origin + path, g.rule, PER_PAGE)) if (!finds.has(f.pageUrl)) finds.set(f.pageUrl, { ...f, tags });
    } catch (e) { problems.push(`${path}: ${reason(e)}`); }
  }
  if (!finds.size) return { source: g.name, finds: [], status: problems.length ? "failed" : "empty", detail: (problems.join("; ") || "The page held no cards this app can read.").slice(0, 300) };
  return { source: g.name, finds: [...finds.values()], status: "ok", detail: [`Read ${read.join(" and ")}${fitting.length ? "" : " (latest, not matched to the brief)"}`, ...problems].join("; ").slice(0, 300) };
}

async function readAwwwards(topics: readonly Topic[]): Promise<SourceOutcome> {
  const source = "Awwwards", subject = topics.find((t) => t !== "guidelines"), facet = subject ? AWWWARDS_FACET[subject] : null;
  if (!facet && topics.length) return { source, finds: [], status: "skipped", detail: "Nothing there fits this brief." };
  try {
    const cards = parseListing(await getAwwwardsClient().page(listingUrl(facet ? { tag: facet } : {}).slice(BASE_URL.length)));
    const finds = cards.slice(0, PER_PAGE).map((c): Find => ({ title: c.title, pageUrl: BASE_URL + c.detailPath, imageUrl: thumbnailUrl(c.thumbnailPath), tags: ["website", ...c.tags].slice(0, 12) }));
    return { source, finds, status: finds.length ? "ok" : "empty", detail: facet ? `Read the ${facet} listing` : "Read the latest listing (not matched to the brief)" };
  } catch (e) { return { source, finds: [], status: "failed", detail: reason(e) }; }
}

export const fanOut = (topics: readonly Topic[]): Promise<SourceOutcome[]> =>
  Promise.all([readAwwwards(topics), ...GALLERIES.map((g) => readGallery(g, topics))]);
