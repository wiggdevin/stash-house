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

// A page comes from another site and may be broken or hostile, so everything here passes over it once: a search that
// found nothing is never repeated from a later start.
const ATTR = Object.fromEntries(["href", "title", "src", "srcset", "data-src"].map((name) => [name, new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i")]));
const attr = (tag: string, name: string): string | null => ATTR[name]!.exec(tag)?.slice(1).find((v) => v !== undefined) ?? null;
const absolute = (raw: string | null | undefined, base: string): URL | null => {
  if (!raw) return null;
  try { const u = new URL(raw.replace(/&amp;/g, "&").trim(), base); return u.protocol === "https:" && !u.username && !u.password && u.href.length <= 2048 ? u : null; }
  catch { return null; }
};
/** The widest candidate up to 1000 px, or the smallest one above it. Candidates split at whitespace, since addresses may hold commas. */
export function pickFromSrcset(raw: string | null): string | null {
  if (!raw) return null;
  const found: { url: string; w: number }[] = [], address = /\S+/g, size = /\s+(\d+(?:\.\d+)?)(w|x)\s*(?:,|$)/y;
  for (let m = address.exec(raw); m; m = address.exec(raw)) {
    size.lastIndex = address.lastIndex;
    const s = size.exec(raw);
    if (!s) continue;
    found.push({ url: m[0], w: s[2] === "x" ? Number(s[1]) * 500 : Number(s[1]) });
    address.lastIndex = size.lastIndex;
  }
  found.sort((a, b) => a.w - b.w);
  return (found.filter((f) => f.w <= 1000).at(-1) ?? found[0])?.url ?? null;
}
const titleFromPath = (path: string) => (path.split("/").filter(Boolean).at(-1) ?? "").replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (c) => c.toUpperCase());

const HIDDEN = /<(script|style|noscript|template)\b/gi;
/** The page without its scripts, styles, templates and comments; one that never closes stays as it is. */
function visible(html: string): string {
  const closers = new Map<string, { find: RegExp; at: number; end: number }>();
  let out = "", from = 0;
  HIDDEN.lastIndex = 0;
  for (let m = HIDDEN.exec(html); m; m = HIDDEN.exec(html)) {
    const name = m[1]!.toLowerCase(), after = HIDDEN.lastIndex;
    let c = closers.get(name);
    if (!c) closers.set(name, (c = { find: new RegExp(`</${name}\\s*>`, "gi"), at: -1, end: 0 }));
    if (c.at < after) { c.find.lastIndex = after; const hit = c.find.exec(html); c.at = hit?.index ?? Infinity; c.end = c.find.lastIndex; }
    if (c.at === Infinity) continue;
    out += html.slice(from, m.index) + " ";
    from = HIDDEN.lastIndex = c.end;
  }
  const page = out + html.slice(from);
  out = ""; from = 0;
  for (let open = page.indexOf("<!--"); open >= 0; open = page.indexOf("<!--", from)) {
    const close = page.indexOf("-->", open + 4);
    if (close < 0) break;
    out += page.slice(from, open) + " ";
    from = close + 3;
  }
  return out + page.slice(from);
}

/** For every place in the text, where a tag read from there ends: its first ">" outside quotes, or -1. */
function tagEnds(text: string): Int32Array {
  const ends = new Int32Array(text.length + 1).fill(-1);
  let double = -1, single = -1;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text.charCodeAt(i);
    if (c === 62) ends[i] = i;
    else if (c === 34) { if (double >= 0) ends[i] = ends[double + 1]!; double = i; }
    else if (c === 39) { if (single >= 0) ends[i] = ends[single + 1]!; single = i; }
    else ends[i] = ends[i + 1]!;
  }
  return ends;
}

/** Reads the cards of a gallery page: each link to a card page, paired with the first picture that belongs to it. */
export function parseCards(html: string, base: string, rule: CardRule, max: number): Find[] {
  const body = visible(html), ends = tagEnds(body), tags = /<(\/a|a|img)\b/gi;
  const host = new URL(base).hostname, cards = new Map<string, { page: string; image: string | null; title: string }>();
  // `elsewhere`: inside a link that is not a card's, whose picture belongs to no card.
  let link: string | null = null, waiting: string | null = null, elsewhere = false;
  for (let m = tags.exec(body); m; m = tags.exec(body)) {
    const kind = m[1]!.toLowerCase();
    if (kind === "/a") { elsewhere = false; continue; }
    const start = tags.lastIndex, end = ends[start]!;
    if (end < 0) continue;
    const tag = body.slice(start, end);
    tags.lastIndex = end + 1;
    if (kind === "a") {
      const u = absolute(attr(tag, "href"), base);
      elsewhere = !u || u.hostname !== host || !rule.detail.test(u.pathname);
      if (!u || elsewhere) { link = null; if (u && u.hostname !== host) waiting = null; continue; }
      link = u.origin + u.pathname;
      const held = cards.get(link) ?? { page: link, image: null, title: "" };
      const text = cleanText(/^[^<]*/.exec(body.slice(end + 1, end + 201))![0], 200) || cleanText(attr(tag, "title"), 200);
      if (text && !held.title) held.title = text;
      if (waiting && !held.image) held.image = waiting;
      waiting = null;
      cards.set(link, held);
    } else {
      if (elsewhere) continue;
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
