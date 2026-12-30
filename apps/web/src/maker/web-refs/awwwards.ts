import type { WebRefAward } from "@stash/schema";

const AWWWARDS_HOST = "www.awwwards.com";
export const BASE_URL = `https://${AWWWARDS_HOST}`;
export const ASSETS_HOST = "assets.awwwards.com";
export const USER_AGENT = "ref-search/1.0 (personal design reference tool; 1 req/s)";
const PAGE_MAX_BYTES = 3 * 1024 * 1024;

export const AWARD_FILTERS: Record<WebRefAward, string> = {
  sotd: "websites/sites_of_the_day", sotm: "websites/sites_of_the_month", soty: "websites/sites_of_the_year",
  nominees: "websites/nominees", developer: "websites/developer", honorable: "websites/honorable",
  ecommerce: "websites/winner_category_ecommerce", portfolio: "websites/winner_category_portfolio", typography: "websites/winner_category_typography",
};
export type AwardFilter = WebRefAward;
export const AWARD_BADGES: Partial<Record<WebRefAward, string>> = {
  sotd: "Site of the Day", sotm: "Site of the Month", soty: "Site of the Year", developer: "Developer Award", honorable: "Honorable Mention",
};
export interface ListingFilter { color?: string; award?: AwardFilter; tag?: string }

const TECH_ALIASES: Record<string, string> = {
  nextjs: "next-js", "next.js": "next-js", nuxtjs: "nuxt-js", "nuxt.js": "nuxt-js", vuejs: "vue-js", "vue.js": "vue-js",
  reactjs: "react", threejs: "three-js", "three.js": "three-js", tailwindcss: "tailwind", eleventy: "11ty",
  nodejs: "node-js", "node.js": "node-js", greensock: "gsap", sveltejs: "svelte",
};
const DISPLAY_ALIASES: Record<string, string> = {
  "adobe-illustrator": "illustrator", "adobe-photoshop": "photoshop", angular: "angularjs", css: "css3", "p5-js": "p5js",
  sketch: "sketchapp", "swiper-js": "swiper", "curtains-js": "curtains", "matter-js": "matterjs", "navigation-menu": "navigation", seo: "seo-1",
};
const lookup = (t: Record<string, string>, k: string) => (Object.hasOwn(t, k) ? t[k] : undefined);

export const slugifyTag = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export function canonicalFacet(value: string): string {
  const slug = slugifyTag(value.trim());
  const d = lookup(DISPLAY_ALIASES, slug) ?? slug;
  return lookup(TECH_ALIASES, d) ?? d;
}
export function listingUrl(f: ListingFilter): string {
  if (f.color && /^#?[0-9a-f]{6}$/i.test(f.color)) return `${BASE_URL}/websites/%23${f.color.replace("#", "").toUpperCase()}/`;
  if (f.award) return `${BASE_URL}/${AWARD_FILTERS[f.award]}/`;
  if (f.tag) return `${BASE_URL}/websites/${encodeURIComponent(canonicalFacet(f.tag))}/`;
  return `${BASE_URL}/websites/`;
}
export const thumbnailUrl = (thumbPath: string, size: 440 | 880 = 880) =>
  `https://${ASSETS_HOST}/awards/media/cache/thumb_${size === 880 ? "880_660" : "440_330"}/${thumbPath}`;

export const THUMB_PATH = /^submissions\/\d{4}\/\d{2}\/[A-Za-z0-9_-]{1,80}\.(?:jpg|jpeg|png|webp)$/;
export const DETAIL_PATH = /^\/sites\/[a-z0-9][a-z0-9-]{0,120}$/;

const ENTITIES: Record<string, string> = { "&quot;": '"', "&amp;": "&", "&#039;": "'", "&#39;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " };
const decodeEntities = (s: string) => s.replace(/&(?:quot|amp|#0?39|lt|gt|nbsp);/g, (e) => ENTITIES[e] ?? e);
const AWARD_LABELS: Record<string, string> = {
  sotd: "Site of the Day", dev: "Developer Award", hm: "Honorable Mention", sotm: "Site of the Month", soty: "Site of the Year", mobile: "Mobile Excellence", ecom: "E-Commerce Award",
};
const clampText = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const httpUrl = (s: string | null | undefined): string | null => {
  if (!s) return null;
  try { const u = new URL(s); return (u.protocol === "https:" || u.protocol === "http:") && s.length <= 2048 ? u.toString() : null; }
  catch { return null; }
};

export interface SiteCard { slug: string; title: string; studio: string | null; tags: string[]; awards: string[]; thumbnailPath: string; detailPath: string; liveUrl: string | null; createdAt: number }
export interface SiteDetail { title: string | null; description: string | null; palette: string[]; technologies: string[]; awards: string[]; nominee: boolean; liveUrl: string | null }

export function parseListing(html: string): SiteCard[] {
  const out: SiteCard[] = [];
  for (const part of html.split('data-collectable-model-value="').slice(1)) {
    const end = part.indexOf('">');
    if (end < 0) continue;
    let meta: { slug?: unknown; title?: unknown; type?: unknown; tags?: unknown; images?: { thumbnail?: unknown }; createdAt?: unknown };
    try { meta = JSON.parse(decodeEntities(part.slice(0, end))); } catch { continue; }
    if (typeof meta?.slug !== "string" || typeof meta.title !== "string" || (meta.type && meta.type !== "submission")) continue;
    const card = part.slice(end, end + 8000);
    const detail = card.match(/href="(\/sites\/[^"#?]+)"/)?.[1];
    const thumb = typeof meta.images?.thumbnail === "string" ? meta.images.thumbnail : "";
    if (!detail || !DETAIL_PATH.test(detail) || !THUMB_PATH.test(thumb)) continue;
    const live = card.match(/class="figure-rollover__bt"[^>]*href="(https?:\/\/[^"]+)"/)?.[1];
    const awards = [...card.matchAll(/budget-tag--([a-z-]+)/g)].map((m) => lookup(AWARD_LABELS, m[1]!) ?? clampText(m[1]!, 60));
    const studio = card.match(/avatar-name__title">([^<]+)</)?.[1];
    out.push({
      slug: clampText(meta.slug, 120), title: clampText(decodeEntities(meta.title), 200),
      studio: studio ? clampText(decodeEntities(studio), 120) || null : null,
      tags: Array.isArray(meta.tags) ? meta.tags.filter((t): t is string => typeof t === "string").map((t) => clampText(decodeEntities(t), 60)).filter(Boolean).slice(0, 20) : [],
      awards: [...new Set(awards)].slice(0, 8), thumbnailPath: thumb, detailPath: detail,
      liveUrl: httpUrl(live ? decodeEntities(live) : null), createdAt: typeof meta.createdAt === "number" ? meta.createdAt : 0,
    });
  }
  return out;
}

const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const hexList = (matches: Iterable<RegExpMatchArray>) => [...new Set([...matches].map((m) => `#${m[1]!.toUpperCase()}`))].slice(0, 16);

export function parseDetail(html: string): SiteDetail {
  const bwIdx = html.indexOf("This website was built with"), bwEnd = bwIdx >= 0 ? html.indexOf("</ul>", bwIdx) : -1;
  const builtWith = bwIdx >= 0 ? html.slice(bwIdx, bwEnd > bwIdx ? Math.min(bwEnd, bwIdx + 8000) : bwIdx + 8000) : "";
  const hexPalette = hexList(html.matchAll(/<strong>HEX<\/strong>\s*#([0-9A-Fa-f]{6})/g));
  const palette = hexPalette.length > 0 ? hexPalette : hexList(builtWith.matchAll(/button--tag--color[^"]*"\s+style="background:\s*#([0-9A-Fa-f]{6})\s*;?"/g));
  const techIdx = html.indexOf("Technologies & Tools</h2>");
  const techSection = techIdx >= 0 ? html.slice(techIdx, techIdx + 6000) : builtWith;
  const technologies = [...new Set([...techSection.matchAll(/class="button button--tag"[^>]*>([^<]+)</g)].map((m) => clampText(stripTags(m[1]!), 60)))].filter(Boolean).slice(0, 30);
  const awards = [...new Set([...html.matchAll(/(Site of the Day|Developer Award|Honorable Mention|Site of the Month|Mobile Excellence|E-Commerce Award)\s*[-–]\s*([A-Z][a-z]+ \d{1,2}, \d{4})/g)].map((m) => `${m[1]} ${m[2]}`))].slice(0, 8);
  const descIdx = html.indexOf(">Description</h2>");
  const curated = descIdx >= 0 ? html.slice(descIdx, descIdx + 3000).match(/<h3 class="heading-6">([\s\S]{0,2000}?)<\/h3>/)?.[1] : undefined;
  const og = html.match(/property="og:description" content="([^"]*)"/)?.[1];
  const description = (curated ? stripTags(curated) : "") || (og ? decodeEntities(og).trim() : "");
  const h1 = html.match(/<h1 class="heading-1[^"]*">\s*<a href="(https?:\/\/(?!www\.awwwards\.com|assets\.awwwards\.com)[^"]+)"[^>]*>([\s\S]*?)<\/a>/);
  const liveFallback = h1 ? null : html.match(/href="(https?:\/\/(?!www\.awwwards\.com|assets\.awwwards\.com)[^"]+)"[^>]*target="_blank" rel="noopener"/);
  const ogTitle = html.match(/property="og:title" content="([^"]+)"/)?.[1];
  const title = ogTitle ? decodeEntities(ogTitle).replace(/\s+[-–]\s+Awwwards\b.*$/, "").trim() || null : null;
  return {
    title: title ? clampText(title, 200) : h1 ? clampText(stripTags(h1[2]!), 200) : null,
    description: description ? clampText(description, 600) : null,
    palette, technologies, awards, nominee: /<h2 class="text-default">\s*Nominee\b/.test(html),
    liveUrl: httpUrl(decodeEntities(h1?.[1] ?? liveFallback?.[1] ?? "")),
  };
}

export class BlockedError extends Error {
  constructor(readonly status: number) { super(`Awwwards is refusing requests right now (HTTP ${status}). Try again later; nothing retries through a block.`); }
}

export class RateLimiter {
  private last = 0;
  private chain = Promise.resolve();
  constructor(private readonly intervalMs: number) {}
  acquire(): Promise<void> {
    const next = this.chain.then(async () => {
      const wait = this.last + this.intervalMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.last = Date.now();
    });
    this.chain = next.catch(() => {});
    return next;
  }
}

export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const tooBig = () => new Error(`response is larger than ${max} bytes`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => {}); throw tooBig(); }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > max) throw tooBig();
    return buf;
  }
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((total += value.byteLength) > max) { await reader.cancel().catch(() => {}); throw tooBig(); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const LISTING_PATH = /^\/websites\/(?:(?:[a-z0-9_-]{1,80}|%23[0-9A-F]{6})\/?)?$/;
const SITE_PATH = /^\/sites\/[a-z0-9][a-z0-9-]{0,120}\/?$/;
export interface PageClient { page(pathOrUrl: string): Promise<string> }

export class AwwwardsClient implements PageClient {
  constructor(private readonly limiter = new RateLimiter(1000), private readonly fetchFn: typeof fetch = (...a) => fetch(...a), private readonly timeoutMs = 10_000) {}
  async page(pathOrUrl: string): Promise<string> {
    let url = new URL(pathOrUrl, BASE_URL), signal: AbortSignal | undefined, spare = 1;
    // One time limit and one spare try for the whole page, however many redirects it takes. Waiting for a first turn is not counted.
    const get = async (): Promise<Response> => {
      const limit = signal;
      limit?.throwIfAborted();
      const turn = this.limiter.acquire();
      await (limit ? Promise.race([turn, new Promise<never>((_, no) => limit.addEventListener("abort", () => no(limit.reason), { once: true }))]) : turn);
      signal ??= AbortSignal.timeout(this.timeoutMs);
      signal.throwIfAborted();
      return this.fetchFn(url.toString(), { headers: { "user-agent": USER_AGENT, accept: "text/html" }, redirect: "manual", signal });
    };
    for (let hop = 0; hop <= 3; hop++) {
      if (url.protocol !== "https:" || url.hostname !== AWWWARDS_HOST || url.port || url.username || url.password) throw new Error("refusing a page outside https://www.awwwards.com");
      if (url.search || url.hash) throw new Error("refusing an Awwwards URL with a query (robots.txt)");
      if (!LISTING_PATH.test(url.pathname) && !SITE_PATH.test(url.pathname)) throw new Error("refusing an Awwwards path outside listings and site pages");
      // A dropped connection (fetch rejects with a TypeError) is asked once more. An answer, a refusal or a timeout is not.
      const res = await get().catch((e) => { if (e instanceof TypeError && spare-- > 0) return get(); throw e; });
      const drop = () => res.body?.cancel().catch(() => {});
      if (REDIRECTS.has(res.status)) { const loc = res.headers.get("location"); await drop(); if (!loc) throw new Error(`HTTP ${res.status} without a Location`); url = new URL(loc, url); continue; }
      if (res.status === 403 || res.status === 429) { await drop(); throw new BlockedError(res.status); }
      if (!res.ok) { await drop(); throw new Error(`HTTP ${res.status} from Awwwards`); }
      if (!/^text\/html\b/i.test(res.headers.get("content-type") ?? "")) { await drop(); throw new Error("Awwwards answered with something that is not a web page"); }
      return new TextDecoder().decode(await readCapped(res, PAGE_MAX_BYTES));
    }
    throw new Error("too many redirects from Awwwards");
  }
}
