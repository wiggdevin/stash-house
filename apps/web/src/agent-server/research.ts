import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { buildUserItem, deleteUploads, getStore, saveUpload, sniffUpload } from "@stash/data";
import { CreateItemInputSchema, HttpUrlSchema, UPLOAD_MAX_BYTES, type Rights, type StashItem, type StoreScope } from "@stash/schema";
import { searchComponents } from "@/inspo/twentyfirst";
import { inspoWords, searchInspo } from "@/maker/web-refs/inspo";
import { searchWebReferences } from "@/maker/web-refs/service";
import { AgentHttpError } from "./errors";
import { inspectImage } from "./providers/types";

export interface ResearchWebInput {
  query?: string;
  url?: string;
  sources?: string[];
  limit?: number;
}

export interface ResearchWebResultItem {
  title: string;
  url: string;
  source: string;
  snippet?: string;
  imageUrl?: string;
  tags?: string[];
}

export interface ResearchWebOutput {
  results: ResearchWebResultItem[];
  warnings: string[];
}

export interface SaveWebAssetInput {
  url: string;
  title?: string;
  boardId?: string;
  kind?: string;
  tags?: string[];
  notes?: string;
}

export interface SaveWebAssetOutput {
  item: unknown;
  boardId?: string;
  deduplicated?: boolean;
}

const USER_AGENT = "StashHouse/1.0 (+https://stash.house; web-research)";
const HTML_TIMEOUT_MS = 10_000;
const ASSET_TIMEOUT_MS = 20_000;
const HTML_MAX_BYTES = 1024 * 1024;
const ASSET_MAX_BYTES = Math.min(25 * 1024 * 1024, UPLOAD_MAX_BYTES);
const MAX_REDIRECTS = 3;
const CTRL = /[\u0000-\u001f\u007f]+/g;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0) return true; // 192.0.0.0/24 & TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!;
  if (ip === "::" || ip === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPrivateIpv4(mapped[1]!);
  if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA fc00::/7
  if (/^fe[89ab]/i.test(ip)) return true; // link-local fe80::/10
  if (ip.startsWith("ff")) return true; // multicast
  if (ip.startsWith("2001:db8:")) return true; // documentation
  return false;
}

function isPrivateIp(ip: string): boolean {
  const cleaned = ip.replace(/^\[|\]$/g, "");
  const v = isIP(cleaned);
  if (v === 4) return isPrivateIpv4(cleaned);
  if (v === 6) return isPrivateIpv6(cleaned);
  return true;
}

export async function assertSafePublicUrl(raw: string): Promise<URL> {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) {
    throw new AgentHttpError(400, "invalid URL");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AgentHttpError(400, "invalid URL");
  }
  if (url.protocol !== "https:") {
    throw new AgentHttpError(400, "only https:// public URLs are allowed");
  }
  if (url.username || url.password) {
    throw new AgentHttpError(400, "URLs with credentials are not allowed");
  }
  if (url.port && url.port !== "443") {
    throw new AgentHttpError(400, "non-standard ports are not allowed");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || BLOCKED_HOSTNAMES.has(host) || /\.(local|localhost|internal|home\.arpa|lan)$/i.test(host)) {
    throw new AgentHttpError(403, "private or local hostnames are blocked");
  }
  const ipKind = isIP(host.replace(/^\[|\]$/g, ""));
  if (ipKind !== 0) {
    if (isPrivateIp(host)) throw new AgentHttpError(403, "private IP addresses are blocked");
    return url;
  }
  if (!host.includes(".")) {
    throw new AgentHttpError(403, "single-label hostnames are blocked");
  }
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    if (!records.length) throw new AgentHttpError(502, `host ${host} did not resolve`);
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        throw new AgentHttpError(403, `host ${host} resolved to a private address`);
      }
    }
  } catch (e) {
    if (e instanceof AgentHttpError) throw e;
    throw new AgentHttpError(502, `could not resolve host ${host}`);
  }
  return url;
}

async function readStreamCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const len = Number(res.headers.get("content-length"));
  if (Number.isFinite(len) && len > maxBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw new AgentHttpError(413, `remote response exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new AgentHttpError(413, `remote response exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
      }
      chunks.push(value);
    }
  } catch (e) {
    void reader.cancel().catch(() => undefined);
    throw e;
  }
  return Buffer.concat(chunks);
}

async function safeFetch(
  rawUrl: string,
  opts: { accept: string; timeoutMs: number; maxBytes: number; fetchFn?: typeof fetch },
): Promise<{ finalUrl: string; contentType: string; bytes: Uint8Array }> {
  const doFetch = opts.fetchFn ?? fetch;
  let current = await assertSafePublicUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await doFetch(current.toString(), {
        headers: { "user-agent": USER_AGENT, accept: opts.accept },
        redirect: "manual",
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (e) {
      throw new AgentHttpError(502, `could not fetch remote URL (${e instanceof Error ? e.name : "error"})`);
    }
    if (res.status >= 300 && res.status < 400) {
      void res.body?.cancel().catch(() => undefined);
      const loc = res.headers.get("location");
      if (!loc || hop === MAX_REDIRECTS) {
        throw new AgentHttpError(502, "too many or invalid redirects");
      }
      current = await assertSafePublicUrl(new URL(loc, current).toString());
      continue;
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      throw new AgentHttpError(502, `remote host returned HTTP ${res.status}`);
    }
    const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const bytes = await readStreamCapped(res, opts.maxBytes);
    return { finalUrl: current.toString(), contentType, bytes };
  }
  throw new AgentHttpError(502, "too many redirects");
}

function cleanText(raw: string | null | undefined, max = 300): string {
  if (!raw) return "";
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(CTRL, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function resolveHttps(raw: string | null | undefined, base: string): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw.trim(), base);
    if (u.protocol !== "https:" || u.username || u.password || u.href.length > 2048) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

interface ParsedPageMeta {
  title: string;
  description?: string;
  ogImage?: string;
  tags: string[];
  mediaUrls: Array<{ url: string; kind: "image" | "video"; alt?: string }>;
}

function extractMetaContent(html: string, attrName: string, attrValue: string): string | null {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re1 = new RegExp(`<meta\\b[^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*>`, "i");
  const re2 = new RegExp(`<meta\\b[^>]*\\bcontent\\s*=\\s*["']([^"']+)["'][^>]*\\b${attrName}\\s*=\\s*["']${escaped}["'][^>]*>`, "i");
  const m = re1.exec(html) ?? re2.exec(html);
  return m?.[1] ?? null;
}

function parseHtmlPage(html: string, baseUrl: string): ParsedPageMeta {
  const titleMatch = /<title\b[^>]*>([\s\S]{1,400}?)<\/title>/i.exec(html);
  const ogTitle = extractMetaContent(html, "property", "og:title") ?? extractMetaContent(html, "name", "twitter:title");
  const title = cleanText(ogTitle ?? titleMatch?.[1], 200) || new URL(baseUrl).hostname;

  const description = cleanText(
    extractMetaContent(html, "property", "og:description")
      ?? extractMetaContent(html, "name", "description")
      ?? extractMetaContent(html, "name", "twitter:description"),
    400,
  ) || undefined;

  const ogImage = resolveHttps(
    extractMetaContent(html, "property", "og:image")
      ?? extractMetaContent(html, "property", "og:image:secure_url")
      ?? extractMetaContent(html, "name", "twitter:image"),
    baseUrl,
  );

  const keywordsRaw = extractMetaContent(html, "name", "keywords") ?? "";
  const tags = [...new Set(keywordsRaw.split(",").map((t) => cleanText(t, 40).toLowerCase()).filter(Boolean))].slice(0, 12);

  const mediaUrls: Array<{ url: string; kind: "image" | "video"; alt?: string }> = [];
  const seen = new Set<string>();
  const addMedia = (rawUrl: string | null | undefined, kind: "image" | "video", alt?: string) => {
    const resolved = resolveHttps(rawUrl, baseUrl);
    if (!resolved || seen.has(resolved) || mediaUrls.length >= 16) return;
    seen.add(resolved);
    mediaUrls.push({ url: resolved, kind, ...(alt ? { alt: cleanText(alt, 120) } : {}) });
  };

  if (ogImage) addMedia(ogImage, "image", title);

  const ogVideo = extractMetaContent(html, "property", "og:video") ?? extractMetaContent(html, "property", "og:video:secure_url");
  if (ogVideo) addMedia(ogVideo, "video", title);

  for (const m of html.matchAll(/<video\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    addMedia(m[1], "video");
  }
  for (const m of html.matchAll(/<source\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const tag = m[0]!;
    const isVid = /type\s*=\s*["']video\//i.test(tag) || /\.(mp4|webm|mov)(\?|$)/i.test(m[1]!);
    if (isVid) addMedia(m[1], "video");
  }
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0]!;
    const src = /\b(?:src|data-src)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (!src || src.startsWith("data:")) continue;
    const alt = /\balt\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    addMedia(src, "image", alt);
  }

  return { title, description, ogImage, tags, mediaUrls };
}

async function searchDuckDuckGoInstant(query: string, limit: number): Promise<ResearchWebResultItem[]> {
  const endpoint = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const { bytes } = await safeFetch(endpoint, {
    accept: "application/json",
    timeoutMs: 5_000,
    maxBytes: 512 * 1024,
  });
  type DdgTopic = { Text?: string; FirstURL?: string; Icon?: { URL?: string }; Topics?: DdgTopic[] };
  const data = JSON.parse(new TextDecoder().decode(bytes)) as {
    Heading?: string;
    AbstractText?: string;
    AbstractURL?: string;
    Image?: string;
    RelatedTopics?: DdgTopic[];
  };
  const out: ResearchWebResultItem[] = [];
  if (data.AbstractURL && /^https:\/\//i.test(data.AbstractURL)) {
    out.push({
      title: cleanText(data.Heading || query, 160),
      url: data.AbstractURL,
      source: "web",
      ...(data.AbstractText ? { snippet: cleanText(data.AbstractText, 300) } : {}),
      ...(data.Image ? { imageUrl: resolveHttps(data.Image, "https://duckduckgo.com") } : {}),
    });
  }
  const topics = (data.RelatedTopics ?? []).flatMap((t) => (Array.isArray(t.Topics) ? t.Topics : [t]));
  for (const t of topics) {
    if (out.length >= limit) break;
    if (!t.FirstURL || !/^https:\/\//i.test(t.FirstURL) || !t.Text) continue;
    const text = cleanText(t.Text, 300);
    const dash = text.indexOf(" - ");
    out.push({
      title: dash > 0 ? text.slice(0, dash) : text.slice(0, 100),
      url: t.FirstURL,
      source: "web",
      snippet: text,
      ...(t.Icon?.URL ? { imageUrl: resolveHttps(t.Icon.URL, "https://duckduckgo.com") } : {}),
    });
  }
  return out;
}

export async function researchWeb(scope: StoreScope, input: ResearchWebInput): Promise<ResearchWebOutput> {
  const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 10)), 25);
  const query = input.query?.trim() ?? "";
  const directUrl = input.url?.trim() || (/^https:\/\//i.test(query) ? query : undefined);
  const explicitSources = input.sources?.length
    ? new Set(input.sources.map((s) => s.trim().toLowerCase()).filter(Boolean))
    : null;

  const want = (name: string, aliases: string[] = []): boolean => {
    if (!explicitSources) return true;
    return explicitSources.has(name) || aliases.some((a) => explicitSources.has(a));
  };

  const results: ResearchWebResultItem[] = [];
  const warnings: string[] = [];

  // 1. Direct URL inspection
  if (directUrl && want("url", ["web", "page", "fetch"])) {
    try {
      const fetched = await safeFetch(directUrl, {
        accept: "text/html,application/xhtml+xml,image/*,video/*;q=0.9,*/*;q=0.5",
        timeoutMs: HTML_TIMEOUT_MS,
        maxBytes: HTML_MAX_BYTES,
      });
      if (fetched.contentType.includes("html") || fetched.contentType === "application/xhtml+xml") {
        const html = new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes);
        const meta = parseHtmlPage(html, fetched.finalUrl);
        results.push({
          title: meta.title,
          url: fetched.finalUrl,
          source: "url",
          ...(meta.description ? { snippet: meta.description } : {}),
          ...(meta.ogImage ? { imageUrl: meta.ogImage } : {}),
          ...(meta.tags.length ? { tags: meta.tags } : {}),
        });
        for (const m of meta.mediaUrls) {
          if (results.length >= limit) break;
          results.push({
            title: m.alt || `${meta.title} (${m.kind})`,
            url: m.url,
            source: "url",
            snippet: `${m.kind} extracted from ${new URL(fetched.finalUrl).hostname}`,
            ...(m.kind === "image" ? { imageUrl: m.url } : {}),
            tags: [m.kind, ...meta.tags.slice(0, 4)],
          });
        }
      } else {
        const sniffed = sniffUpload(fetched.bytes);
        const host = new URL(fetched.finalUrl).hostname;
        results.push({
          title: decodeURIComponent(new URL(fetched.finalUrl).pathname.split("/").pop() || host).slice(0, 160),
          url: fetched.finalUrl,
          source: "url",
          snippet: `${sniffed?.mime ?? (fetched.contentType || "remote asset")} (${fetched.bytes.byteLength} bytes)`,
          ...(sniffed?.kind === "image" ? { imageUrl: fetched.finalUrl } : {}),
          ...(sniffed ? { tags: [sniffed.kind, sniffed.ext] } : {}),
        });
      }
    } catch (e) {
      warnings.push(`URL inspection failed: ${e instanceof Error ? e.message : "unknown error"}`);
    }
  }

  // 2. Query-based adapters (only when a non-URL text query is present)
  const textQuery = query && query !== directUrl ? query : "";
  if (textQuery) {
    // 2a. Local inspo catalog (offline, fast, deterministic)
    if (want("inspo", ["catalog", "local"])) {
      try {
        const inspo = searchInspo({ words: inspoWords(textQuery), tags: [] }, Math.min(limit, 8));
        for (const hit of inspo.hits) {
          results.push({
            title: hit.title,
            url: hit.liveUrl ?? hit.pageUrl,
            source: "inspo",
            snippet: `${hit.kind} reference from local inspo catalog`,
            tags: hit.tags,
          });
        }
      } catch (e) {
        warnings.push(`inspo catalog search failed: ${e instanceof Error ? e.message : "unknown error"}`);
      }
    }

    // 2b. Awwwards web references
    if (want("awwwards")) {
      try {
        const set = await searchWebReferences(
          { q: textQuery, source: "awwwards", limit: Math.min(limit, 6) },
          scope,
        );
        for (const r of set.results) {
          results.push({
            title: r.title,
            url: r.liveUrl ?? r.pageUrl,
            source: "awwwards",
            snippet: [r.studio, ...r.awards].filter(Boolean).join(" · ") || "Awwwards web reference",
            tags: r.tags,
          });
        }
      } catch (e) {
        warnings.push(`Awwwards unavailable: ${e instanceof Error ? e.message : "network error"}`);
      }
    }

    // 2c. 21st.dev components (when TWENTYFIRST_API_KEY is configured or explicitly requested)
    if (want("21st", ["21st.dev", "twentyfirst"]) && (process.env.TWENTYFIRST_API_KEY?.trim() || explicitSources?.has("21st") || explicitSources?.has("21st.dev") || explicitSources?.has("twentyfirst"))) {
      try {
        const found = await searchComponents(textQuery);
        if (found.mode === "results") {
          for (const c of found.results) {
            results.push({
              title: c.name,
              url: c.url,
              source: "21st.dev",
              snippet: [c.from, c.used, c.motion ? "animated" : null].filter(Boolean).join(" · ") || "21st.dev component",
              tags: c.motion ? ["component", "motion"] : ["component"],
            });
          }
        } else if (explicitSources) {
          warnings.push(`21st.dev search returned links only (${found.reason})`);
        }
      } catch (e) {
        warnings.push(`21st.dev search failed: ${e instanceof Error ? e.message : "unknown error"}`);
      }
    }

    // 2d. General web search adapter
    if (want("web", ["search"])) {
      try {
        const webHits = await searchDuckDuckGoInstant(textQuery, Math.min(limit, 6));
        results.push(...webHits);
      } catch (e) {
        warnings.push(`web search unavailable: ${e instanceof Error ? e.message : "network error"}`);
      }
    }
  }

  if (!textQuery && !directUrl) {
    warnings.push("provide a search query or a public https:// url");
  }

  // Deduplicate by URL preserving priority order
  const deduped: ResearchWebResultItem[] = [];
  const seenUrls = new Set<string>();
  for (const r of results) {
    const key = r.url.trim().toLowerCase();
    if (!key || seenUrls.has(key)) continue;
    seenUrls.add(key);
    deduped.push(r);
    if (deduped.length >= limit) break;
  }

  return { results: deduped, warnings };
}

function defaultRights(sourceUrl: string, title: string, nowIso: string): Rights {
  return {
    use: "educational",
    educationalUse: true,
    commercialUse: false,
    redistribution: false,
    attribution: `${title} (${sourceUrl})`,
    note: "Saved from the web as a design reference; verify ownership before commercial use.",
    basis: "web research asset saved to workspace library",
    setAt: nowIso.slice(0, 10),
  };
}

function findExistingByHashOrUrl(items: StashItem[], sha256: string, url: string): StashItem | null {
  for (const item of items) {
    const meta = item.provenance.sourceMeta as Record<string, unknown> | undefined;
    if (meta && typeof meta.sha256 === "string" && meta.sha256 === sha256) return item;
    if (item.provenance.sourceUrl === url) return item;
  }
  return null;
}

export async function saveWebAsset(scope: StoreScope, input: SaveWebAssetInput): Promise<SaveWebAssetOutput> {
  const store = getStore(scope);
  if (input.boardId && !store.getBoard(input.boardId)) {
    throw new AgentHttpError(404, "board not found");
  }
  if (!HttpUrlSchema.safeParse(input.url).success) {
    throw new AgentHttpError(400, "invalid url");
  }

  const fetched = await safeFetch(input.url, {
    accept: "image/*,video/*,text/html;q=0.8,*/*;q=0.5",
    timeoutMs: ASSET_TIMEOUT_MS,
    maxBytes: ASSET_MAX_BYTES,
  });

  const tags = [...new Set((input.tags ?? []).map((t) => cleanText(t, 60)).filter(Boolean))].slice(0, 30);
  const notes = input.notes ? cleanText(input.notes, 2000) : null;
  const now = new Date().toISOString();
  const existingItems = store.listItems();

  const saveToBoardIfRequested = (item: StashItem, deduplicated: boolean): SaveWebAssetOutput => {
    if (input.boardId) {
      store.addSaves(input.boardId, [item.id]);
    }
    return { item, ...(input.boardId ? { boardId: input.boardId } : {}), deduplicated };
  };

  // Case 1: Direct binary image or video supported by saveUpload
  const directSniff = sniffUpload(fetched.bytes);
  if (directSniff && input.kind !== "link") {
    const sha256 = createHash("sha256").update(fetched.bytes).digest("hex");
    const duplicate = findExistingByHashOrUrl(existingItems, sha256, fetched.finalUrl);
    if (duplicate) return saveToBoardIfRequested(duplicate, true);

    const saved = saveUpload(fetched.bytes, store);
    try {
      const fallbackTitle = decodeURIComponent(new URL(fetched.finalUrl).pathname.split("/").pop() || new URL(fetched.finalUrl).hostname);
      const title = cleanText(input.title || fallbackTitle, 200) || "Web asset";
      const rights = defaultRights(fetched.finalUrl, title, now);
      const origin = {
        source: "web-research",
        sourceUrl: fetched.finalUrl,
        rights,
        sourceMeta: {
          sha256,
          originalUrl: input.url,
          mime: saved.mime,
          bytes: saved.bytes,
          ...(notes ? { notes } : {}),
        },
      };

      let item: StashItem;
      if (saved.kind === "image") {
        const info = inspectImage(fetched.bytes);
        item = buildUserItem(
          CreateItemInputSchema.parse({
            kind: "image",
            title,
            summary: notes,
            tags,
            sourceUrl: fetched.finalUrl,
            payload: {
              media: { root: "store", path: saved.path },
              width: info?.width ?? null,
              height: info?.height ?? null,
            },
          }),
          { now, origin },
        );
      } else {
        item = buildUserItem(
          CreateItemInputSchema.parse({
            kind: "video",
            title,
            summary: notes,
            tags,
            payload: {
              media: { root: "store", path: saved.path },
              poster: null,
              width: null,
              height: null,
              durationS: null,
            },
          }),
          { now, origin },
        );
      }
      store.putItem(item);
      return saveToBoardIfRequested(item, false);
    } catch (e) {
      deleteUploads([saved.path], store);
      throw e;
    }
  }

  // Case 2: HTML page (optionally ingesting its og:image cover) or SVG / generic link
  const isHtml = fetched.contentType.includes("html") || fetched.contentType === "application/xhtml+xml";
  const meta = isHtml
    ? parseHtmlPage(new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes), fetched.finalUrl)
    : null;

  const title = cleanText(input.title || meta?.title || new URL(fetched.finalUrl).hostname, 200) || "Web reference";
  const mergedTags = [...new Set([...tags, ...(meta?.tags ?? [])])].slice(0, 30);

  // If the page exposes an og:image and caller wants an image or site-template, try downloading the preview image safely
  if (meta?.ogImage && input.kind !== "link") {
    try {
      const imgRes = await safeFetch(meta.ogImage, {
        accept: "image/*",
        timeoutMs: HTML_TIMEOUT_MS,
        maxBytes: 8 * 1024 * 1024,
      });
      const imgSniff = sniffUpload(imgRes.bytes);
      if (imgSniff && imgSniff.kind === "image") {
        const sha256 = createHash("sha256").update(imgRes.bytes).digest("hex");
        const duplicate = findExistingByHashOrUrl(existingItems, sha256, fetched.finalUrl);
        if (duplicate) return saveToBoardIfRequested(duplicate, true);

        const saved = saveUpload(imgRes.bytes, store);
        try {
          const info = inspectImage(imgRes.bytes);
          const rights = defaultRights(fetched.finalUrl, title, now);
          const item = buildUserItem(
            CreateItemInputSchema.parse({
              kind: "site-template",
              title,
              summary: notes ?? meta.description ?? null,
              tags: mergedTags,
              payload: {
                demoUrl: fetched.finalUrl,
                pages: [
                  {
                    name: "Home",
                    url: fetched.finalUrl,
                    media: {
                      media: { root: "store", path: saved.path },
                      width: info?.width ?? null,
                      height: info?.height ?? null,
                    },
                  },
                ],
                tech: [],
                palette: [],
              },
            }),
            {
              now,
              origin: {
                source: "web-research",
                sourceUrl: fetched.finalUrl,
                rights,
                sourceMeta: {
                  sha256,
                  originalUrl: input.url,
                  ogImage: meta.ogImage,
                  ...(notes ? { notes } : {}),
                },
              },
            },
          );
          store.putItem(item);
          return saveToBoardIfRequested(item, false);
        } catch (e) {
          deleteUploads([saved.path], store);
          throw e;
        }
      }
    } catch {
      // Fall through cleanly to saving as a link reference
    }
  }

  // Fallback: save as a link item with SHA-256 deduplication on body/URL
  const sha256 = createHash("sha256")
    .update(fetched.bytes.byteLength > 0 ? fetched.bytes : Buffer.from(fetched.finalUrl, "utf8"))
    .digest("hex");
  const duplicate = findExistingByHashOrUrl(existingItems, sha256, fetched.finalUrl);
  if (duplicate) return saveToBoardIfRequested(duplicate, true);

  const description = notes ?? meta?.description ?? null;
  const item = buildUserItem(
    CreateItemInputSchema.parse({
      kind: "link",
      title,
      summary: description,
      tags: mergedTags,
      payload: {
        url: fetched.finalUrl,
        description,
      },
    }),
    {
      now,
      origin: {
        source: "web-research",
        sourceUrl: fetched.finalUrl,
        rights: defaultRights(fetched.finalUrl, title, now),
        sourceMeta: {
          sha256,
          originalUrl: input.url,
          contentType: fetched.contentType || "unknown",
          ...(notes ? { notes } : {}),
        },
      },
    },
  );
  store.putItem(item);
  return saveToBoardIfRequested(item, false);
}
