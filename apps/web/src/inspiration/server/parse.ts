import { cleanText } from "@/agent-server/research";

export interface Find { title: string; pageUrl: string; imageUrl: string; tags: string[] }
/** How one gallery page lays out its cards. */
export interface CardRule {
  /** Path of a card's own page on the gallery. */
  detail: RegExp;
  /** Image addresses that are a card's picture, not an icon or a logo. */
  image: RegExp;
  /** Whether the picture comes before or inside/after its link. */
  order: "link-first" | "image-first";
}

const attr = (tag: string, name: string): string | null => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag)?.slice(1).find((v) => v !== undefined) ?? null;
const absolute = (raw: string | null | undefined, base: string): URL | null => {
  if (!raw) return null;
  try { const u = new URL(raw.replace(/&amp;/g, "&").trim(), base); return u.protocol === "https:" && !u.username && !u.password && u.href.length <= 2048 ? u : null; }
  catch { return null; }
};
/** The widest candidate up to 1000 px, or the smallest one above it. Candidates split at whitespace, since addresses may hold commas. */
export function pickFromSrcset(raw: string | null): string | null {
  if (!raw) return null;
  const found = [...raw.matchAll(/(\S+)\s+(\d+(?:\.\d+)?)(w|x)\s*(?:,|$)/g)].map((m) => ({ url: m[1]!, w: m[3] === "x" ? Number(m[2]) * 500 : Number(m[2]) })).sort((a, b) => a.w - b.w);
  return (found.filter((f) => f.w <= 1000).at(-1) ?? found[0])?.url ?? null;
}
const titleFromPath = (path: string) => (path.split("/").filter(Boolean).at(-1) ?? "").replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());

/** Reads the cards of a gallery page: each link to a card page, paired with the first picture that belongs to it. */
export function parseCards(html: string, base: string, rule: CardRule, max: number): Find[] {
  const body = html.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const host = new URL(base).hostname, cards = new Map<string, { page: string; image: string | null; title: string }>();
  let link: string | null = null, waiting: string | null = null;
  for (const m of body.matchAll(/<(a|img)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([^<]{0,200})/gi)) {
    const tag = m[2]!;
    if (m[1]!.toLowerCase() === "a") {
      const u = absolute(attr(tag, "href"), base);
      if (!u || u.hostname !== host || !rule.detail.test(u.pathname)) { if (u && rule.order === "image-first" && u.hostname !== host) waiting = null; continue; }
      link = u.origin + u.pathname;
      const held = cards.get(link) ?? { page: link, image: null, title: "" };
      const text = cleanText(m[3], 200) || cleanText(attr(tag, "title"), 200);
      if (text && !held.title) held.title = text;
      if (rule.order === "image-first" && waiting && !held.image) { held.image = waiting; waiting = null; }
      cards.set(link, held);
    } else {
      const src = [pickFromSrcset(attr(tag, "srcset")), attr(tag, "src"), attr(tag, "data-src")].map((s) => absolute(s, base)).find((u) => u && rule.image.test(u.href));
      if (!src) continue;
      if (rule.order === "image-first") { waiting = src.href; continue; }
      const held = link ? cards.get(link) : undefined;
      if (held && !held.image) held.image = src.href;
    }
  }
  const out: Find[] = [], images = new Set<string>();
  for (const c of cards.values()) {
    if (!c.image || images.has(c.image)) continue;
    images.add(c.image);
    out.push({ title: c.title || titleFromPath(new URL(c.page).pathname) || host, pageUrl: c.page, imageUrl: c.image, tags: [] });
    if (out.length >= max) break;
  }
  return out;
}
