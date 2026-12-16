/**
 * Awwwards listing search and site detail parsing, ported from awwwards-mcp v1.23.0
 * (https://github.com/INSANE0777/Awwwards-mcp, commit b6f0190, files src/awwwards.ts, src/parsers.ts, src/types.ts).
 * Only the search and detail path is ported: no index, no capture, no browser, no update check, no MCP server.
 * Changes from upstream: a page redirect may not leave www.awwwards.com, page bodies are capped, the user agent is a
 * generic client name, and every parsed value is clamped. Parsed text comes from a third-party site: it is untrusted data.
 *
 * MIT License
 *
 * Copyright (c) 2026 Afjal
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import type { WebRefAward } from "@stash/schema";

export const AWWWARDS_HOST = "www.awwwards.com";
export const BASE_URL = `https://${AWWWARDS_HOST}`;
export const ASSETS_HOST = "assets.awwwards.com";
/** A generic client name: no project or person goes out in a header. */
export const USER_AGENT = "ref-search/1.0 (personal design reference tool; 1 req/s)";

/** Page bodies above this are refused (a listing page is about 600 KB, a detail page about 360 KB). */
export const PAGE_MAX_BYTES = 3 * 1024 * 1024;

/** Listing path of each award filter; typed on the schema enum, so a new award there fails typecheck here. */
export const AWARD_FILTERS: Record<WebRefAward, string> = {
  sotd: "websites/sites_of_the_day",
  sotm: "websites/sites_of_the_month",
  soty: "websites/sites_of_the_year",
  nominees: "websites/nominees",
  developer: "websites/developer",
  honorable: "websites/honorable",
  ecommerce: "websites/winner_category_ecommerce",
  portfolio: "websites/winner_category_portfolio",
  typography: "websites/winner_category_typography",
};
export type AwardFilter = WebRefAward;

/** The badge text a listing card shows for an award, where it has one (nominees and category winners have none). */
export const AWARD_BADGES: Partial<Record<WebRefAward, string>> = {
  sotd: "Site of the Day",
  sotm: "Site of the Month",
  soty: "Site of the Year",
  developer: "Developer Award",
  honorable: "Honorable Mention",
};

export interface ListingFilter {
  color?: string;
  award?: AwardFilter;
  tag?: string;
}

// ---------------------------------------------------------------- facets (upstream canonicalFacet)

const TECHNOLOGY_ALIASES: Record<string, string> = {
  nextjs: "next-js",
  "next.js": "next-js",
  nuxtjs: "nuxt-js",
  "nuxt.js": "nuxt-js",
  vuejs: "vue-js",
  "vue.js": "vue-js",
  reactjs: "react",
  threejs: "three-js",
  "three.js": "three-js",
  tailwindcss: "tailwind",
  eleventy: "11ty",
  nodejs: "node-js",
  "node.js": "node-js",
  greensock: "gsap",
  sveltejs: "svelte",
};

const DISPLAY_SLUG_ALIASES: Record<string, string> = {
  "adobe-illustrator": "illustrator",
  "adobe-photoshop": "photoshop",
  angular: "angularjs",
  css: "css3",
  "p5-js": "p5js",
  sketch: "sketchapp",
  "swiper-js": "swiper",
  "curtains-js": "curtains",
  "matter-js": "matterjs",
  "navigation-menu": "navigation",
  seo: "seo-1",
};

const lookupAlias = (table: Record<string, string>, key: string): string | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

export function slugifyTag(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** trim, slugify, display alias, technology alias: one path for requested facets and stored tags. */
export function canonicalFacet(value: string): string {
  const slug = slugifyTag(value.trim());
  const display = lookupAlias(DISPLAY_SLUG_ALIASES, slug) ?? slug;
  return lookupAlias(TECHNOLOGY_ALIASES, display) ?? display;
}

/** Combined filter URLs 404 upstream, so exactly one filter goes in the URL: color, then award, then tag. */
export function listingUrl(f: ListingFilter): string {
  if (f.color && /^#?[0-9a-f]{6}$/i.test(f.color)) return `${BASE_URL}/websites/%23${f.color.replace("#", "").toUpperCase()}/`;
  if (f.award) return `${BASE_URL}/${AWARD_FILTERS[f.award]}/`;
  if (f.tag) return `${BASE_URL}/websites/${encodeURIComponent(canonicalFacet(f.tag))}/`;
  return `${BASE_URL}/websites/`;
}

/** CDN thumbnail of a listing card. The path is checked by the caller (THUMB_PATH). */
export function thumbnailUrl(thumbPath: string, size: 440 | 880 = 880): string {
  const dim = size === 880 ? "880_660" : "440_330";
  return `https://${ASSETS_HOST}/awards/media/cache/thumb_${dim}/${thumbPath}`;
}

/** The only thumbnail paths a listing card may name (every card in the recorded listing matches). */
export const THUMB_PATH = /^submissions\/\d{4}\/\d{2}\/[A-Za-z0-9_-]{1,80}\.(?:jpg|jpeg|png|webp)$/;
/** A site detail path on Awwwards. */
export const DETAIL_PATH = /^\/sites\/[a-z0-9][a-z0-9-]{0,120}$/;

// ---------------------------------------------------------------- parsers (upstream parsers.ts)

const ENTITIES: Record<string, string> = { "&quot;": '"', "&amp;": "&", "&#039;": "'", "&#39;": "'", "&lt;": "<", "&gt;": ">", "&nbsp;": " " };

export function decodeEntities(s: string): string {
  return s.replace(/&(?:quot|amp|#0?39|lt|gt|nbsp);/g, (e) => ENTITIES[e] ?? e);
}

const AWARD_LABELS: Record<string, string> = {
  sotd: "Site of the Day",
  dev: "Developer Award",
  hm: "Honorable Mention",
  sotm: "Site of the Month",
  soty: "Site of the Year",
  mobile: "Mobile Excellence",
  ecom: "E-Commerce Award",
};

const clampText = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const httpUrl = (s: string | null | undefined): string | null => {
  if (!s) return null;
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && s.length <= 2048 ? u.toString() : null;
  } catch {
    return null;
  }
};

export interface SiteCard {
  slug: string;
  title: string;
  studio: string | null;
  tags: string[];
  awards: string[];
  thumbnailPath: string;
  detailPath: string;
  liveUrl: string | null;
  createdAt: number;
}

/** Site cards of a listing page. A card's JSON blob sits in data-collectable-model-value right before its markup. */
export function parseListing(html: string): SiteCard[] {
  const out: SiteCard[] = [];
  const parts = html.split('data-collectable-model-value="');
  for (const part of parts.slice(1)) {
    const end = part.indexOf('">');
    if (end < 0) continue;
    let meta: { slug?: unknown; title?: unknown; type?: unknown; tags?: unknown; images?: { thumbnail?: unknown }; createdAt?: unknown };
    try {
      meta = JSON.parse(decodeEntities(part.slice(0, end)));
    } catch {
      continue;
    }
    if (typeof meta?.slug !== "string" || typeof meta.title !== "string") continue;
    if (meta.type && meta.type !== "submission") continue;
    const card = part.slice(end, end + 8000);
    const detail = card.match(/href="(\/sites\/[^"#?]+)"/)?.[1];
    if (!detail || !DETAIL_PATH.test(detail)) continue;
    const thumb = typeof meta.images?.thumbnail === "string" ? meta.images.thumbnail : "";
    if (!THUMB_PATH.test(thumb)) continue;
    const live = card.match(/class="figure-rollover__bt"[^>]*href="(https?:\/\/[^"]+)"/)?.[1];
    const awards = [...card.matchAll(/budget-tag--([a-z-]+)/g)].map((m) => lookupAlias(AWARD_LABELS, m[1]!) ?? clampText(m[1]!, 60));
    const studio = card.match(/avatar-name__title">([^<]+)</)?.[1];
    out.push({
      slug: clampText(meta.slug, 120),
      title: clampText(decodeEntities(meta.title), 200),
      studio: studio ? clampText(decodeEntities(studio), 120) || null : null,
      tags: Array.isArray(meta.tags) ? meta.tags.filter((t): t is string => typeof t === "string").map((t) => clampText(decodeEntities(t), 60)).filter(Boolean).slice(0, 20) : [],
      awards: [...new Set(awards)].slice(0, 8),
      thumbnailPath: thumb,
      detailPath: detail,
      liveUrl: httpUrl(live ? decodeEntities(live) : null),
      createdAt: typeof meta.createdAt === "number" ? meta.createdAt : 0,
    });
  }
  return out;
}

export interface SiteDetail {
  title: string | null;
  description: string | null;
  palette: string[];
  technologies: string[];
  awards: string[];
  nominee: boolean;
  liveUrl: string | null;
}

const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** The "This website was built with..." tag block on current detail pages (2026-12 markup). */
function builtWithSection(html: string): string {
  const idx = html.indexOf("This website was built with");
  if (idx < 0) return "";
  const end = html.indexOf("</ul>", idx);
  return html.slice(idx, end > idx ? Math.min(end, idx + 8000) : idx + 8000);
}

const hexList = (matches: Iterable<RegExpMatchArray>) => [...new Set([...matches].map((m) => `#${m[1]!.toUpperCase()}`))].slice(0, 16);

export function parseDetail(html: string): SiteDetail {
  // Two layouts are read: the upstream one (HEX swatches, a "Technologies & Tools" heading)
  // and the current one, where colours and tags share one "built with" list.
  const builtWith = builtWithSection(html);
  const hexPalette = hexList(html.matchAll(/<strong>HEX<\/strong>\s*#([0-9A-Fa-f]{6})/g));
  const palette = hexPalette.length > 0 ? hexPalette : hexList(builtWith.matchAll(/button--tag--color[^"]*"\s+style="background:\s*#([0-9A-Fa-f]{6})\s*;?"/g));
  const techIdx = html.indexOf("Technologies & Tools</h2>");
  const techSection = techIdx >= 0 ? html.slice(techIdx, techIdx + 6000) : builtWith;
  const technologies = [...new Set([...techSection.matchAll(/class="button button--tag"[^>]*>([^<]+)</g)].map((m) => clampText(stripTags(m[1]!), 60)))]
    .filter(Boolean)
    .slice(0, 30);
  const awards = [
    ...new Set(
      [...html.matchAll(/(Site of the Day|Developer Award|Honorable Mention|Site of the Month|Mobile Excellence|E-Commerce Award)\s*[-–]\s*([A-Z][a-z]+ \d{1,2}, \d{4})/g)].map(
        (m) => `${m[1]} ${m[2]}`,
      ),
    ),
  ].slice(0, 8);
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
    palette,
    technologies,
    awards,
    nominee: /<h2 class="text-default">\s*Nominee\b/.test(html),
    liveUrl: httpUrl(decodeEntities(h1?.[1] ?? liveFallback?.[1] ?? "")),
  };
}

// ---------------------------------------------------------------- polite page fetch (upstream AwwwardsClient)

export class BlockedError extends Error {
  constructor(readonly status: number) {
    super(`Awwwards is refusing requests right now (HTTP ${status}). Try again later; nothing retries through a block.`);
  }
}

export class RateLimiter {
  private last = 0;
  private chain: Promise<void> = Promise.resolve();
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

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Robots disallow /elements/* (upstream refuses it by raw, decoded and normalised path). */
/**
 * The only pages we read: a listing (/websites/, one facet, award or colour) or a site page (/sites/<slug>), with no
 * query string. robots.txt (read 2026-12-10) disallows /websites/? (listing queries), /tag/, /gallery/, /elements/,
 * /feed, /search-websites and more; an allowlist keeps every one of them out, redirects included.
 */
const LISTING_PATH = /^\/websites\/(?:(?:[a-z0-9_-]{1,80}|%23[0-9A-F]{6})\/?)?$/;
const SITE_PATH = /^\/sites\/[a-z0-9][a-z0-9-]{0,120}\/?$/;
function assertAllowedPath(url: URL): void {
  if (url.search || url.hash) throw new Error("refusing an Awwwards URL with a query (robots.txt)");
  if (!LISTING_PATH.test(url.pathname) && !SITE_PATH.test(url.pathname)) throw new Error("refusing an Awwwards path outside listings and site pages");
}

/** Read a response body up to `max` bytes; larger bodies are cancelled, never buffered whole. */
export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`response is larger than ${max} bytes`);
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > max) throw new Error(`response is larger than ${max} bytes`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`response is larger than ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export interface PageClient {
  page(pathOrUrl: string): Promise<string>;
}

/** One page fetcher per process: 1 request a second, manual redirects on www.awwwards.com only, 10 s per hop. */
export class AwwwardsClient implements PageClient {
  constructor(
    private readonly limiter = new RateLimiter(1000),
    private readonly fetchFn: typeof fetch = (...a) => fetch(...a),
    private readonly timeoutMs = 10_000,
  ) {}

  async page(pathOrUrl: string): Promise<string> {
    let url = new URL(pathOrUrl, BASE_URL);
    for (let hop = 0; hop <= 3; hop++) {
      if (url.protocol !== "https:" || url.hostname !== AWWWARDS_HOST || url.port || url.username || url.password) {
        throw new Error("refusing a page outside https://www.awwwards.com");
      }
      assertAllowedPath(url);
      await this.limiter.acquire();
      const res = await this.fetchFn(url.toString(), {
        headers: { "user-agent": USER_AGENT, accept: "text/html" },
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (REDIRECTS.has(res.status)) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) throw new Error(`HTTP ${res.status} without a Location`);
        url = new URL(location, url);
        continue;
      }
      if (res.status === 403 || res.status === 429) {
        await res.body?.cancel().catch(() => {});
        throw new BlockedError(res.status);
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`HTTP ${res.status} from Awwwards`);
      }
      const type = res.headers.get("content-type") ?? "";
      if (!/^text\/html\b/i.test(type)) {
        await res.body?.cancel().catch(() => {});
        throw new Error("Awwwards answered with something that is not a web page");
      }
      return new TextDecoder().decode(await readCapped(res, PAGE_MAX_BYTES));
    }
    throw new Error("too many redirects from Awwwards");
  }
}
