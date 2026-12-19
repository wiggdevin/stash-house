/**
 * Packet doc.md cleaner, shown in the item sheet. Captured docs carry the seller's site chrome and marketing (nav,
 * "Get it for FREE", builder promo links, price and PageSpeed lines); only what describes the thing stays: what it
 * is, its design features, palette, type, facts, and every prompt. Pure functions; the files on disk never change.
 *
 * Ported from stash-library `mock-server/lib/doccleaner.mjs` (branch feat/excalidraw-canvas, the user's own repo) to
 * TypeScript with the same rules. Owner: Maker-B.
 */

const norm = (s: unknown): string => String(s ?? '').trim().toLowerCase();

/** The source folder a packet lives in ("packets/webestica/x" -> "webestica"), or null. */
export function sourceOf(packetPath: string | null | undefined): string | null {
  const parts = String(packetPath ?? '').split('/').filter(Boolean);
  const at = parts.indexOf('packets');
  return (at >= 0 ? parts[at + 1] : parts.length > 1 ? parts[parts.length - 2] : null) ?? null;
}

// ---- Markdown sections ------------------------------------------------------------------------

/** Splits a doc into { head: lines before the first `## `, sections: [{ title, lines }] }. Fences are respected. */
type Section = { title: string; lines: string[] };
type Doc = { head: string[]; sections: Section[] };

function split(text: string): Doc {
  const head: string[] = [];
  const sections: Section[] = [];
  let cur: Section | null = null;
  let fence: string | null = null;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const t = line.trim();
    const open = /^(`{3,}|~{3,})/.exec(t);
    if (fence) {
      if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length && t === open[1]) fence = null;
    } else if (open) {
      fence = open[1]!;
    } else if (/^## /.test(line)) {
      cur = { title: line.slice(3).trim(), lines: [] };
      sections.push(cur);
      continue;
    }
    (cur ? cur.lines : head).push(line);
  }
  return { head, sections };
}

// Sections whose text is copied or run as it is: never edited, not even whitespace.
const PROTECTED = /^(prompt|html code|source code|css)\b/i;

const tidy = (text: string): string => `${text.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim()}\n`;

/** The doc as text. Whitespace is tidied outside the protected sections only. */
function join({ head, sections }: Doc): string {
  const parts = [tidy(head.join('\n')).trimEnd()];
  for (const s of sections) {
    const body = PROTECTED.test(s.title) ? s.lines.join('\n').replace(/^\n+/, '\n').replace(/\n+$/, '') : tidy(s.lines.join('\n')).trimEnd();
    parts.push(`## ${s.title}\n${body.startsWith('\n') ? body : `\n${body}`}`);
  }
  return `${parts.filter((x) => x.trim()).join('\n\n').trim()}\n`;
}

const sectionBody = (s: Section): string => s.lines.join('\n').trim();

// ---- Generic rules ----------------------------------------------------------------------------

/** A whole line of builder or marketing chrome. Exact phrases only: design text that mentions a word stays. */
const NOISE_LINE = [
  /^(get it|get it on|buy|buy now|buy on|use for free|use it for free|get it for free)\b.{0,40}$/i,
  /^(open this design in|remix with|build with)\b/i,
  /^(contact us|view all templates|more templates|live preview|back to top|back to all templates)$/i,
  /\ball[- ]access pass\b/i,
  /^(framer|webflow|bootstrap|tailwind|figma)( website)? templates( support)?$/i,
  /feel free to contact us\.?$/i,
  /^©\s*\d{4}\b/,
  /^- [A-Za-z][A-Za-z \/]*:\s*$/,
];
const isNoiseLine = (line: string): boolean => NOISE_LINE.some((re) => re.test(line.trim()));

/** Provenance tags the rebrand write-ups carry on every sentence. */
const stripMarkers = (line: string): string => line.replace(/^(\s*)\[(?:Source|Observation|Inference)\]\s*/, '$1').replace(/\s*\[(?:Source|Observation|Inference)\](?!\()/g, '');

/** True for a section that only holds a placeholder ("Not documented.", "(no description text)"). */
const isPlaceholder = (body: string): boolean => body === '' || /^(not documented\.?|n\/a|none\.?|\(.*(gives no|no description|not available).*\))$/i.test(body);

const SECTION_DROP: Record<string, RegExp[]> = {
  motionsites: [/^links$/i, /^motionsites detail links$/i, /^shipped asset bundle$/i],
  'rebrand-shots': [/^shots$/i, /^sources$/i, /^links$/i],
  'rebrand-bentos': [/^shots in gallery order$/i, /^sources$/i, /^links$/i],
  fonts: [/^licen[cs]e\b/i],
  'cta-gallery': [],
  logosystem: [],
  'brand-guidelines': [],
  'refero-styles': [],
};

/** Whole lines of one source that only restate what the packet's own fields or links already show. */
const LINE_DROP: Record<string, RegExp[]> = {
  'cta-gallery': [/^Groups:\s.*judge score/i],
  logosystem: [/^- (Logosystem entry|Original source):\s*https?:/i],
};

function genericClean(source: string, text: string): Doc {
  const doc = split(text);
  const drops = SECTION_DROP[source] ?? [];
  // Fenced lines (a code or prompt block) are kept verbatim. A fence closes only with its own character,
  // at least as long as the opening one: a ``` example inside a ```` block is plain content.
  const cleanLines = (lines: string[]): string[] => {
    const out: string[] = [];
    let fence: string | null = null;
    for (const raw of lines) {
      const t = raw.trim();
      const mark = /^(`{3,}|~{3,})/.exec(t);
      if (fence) {
        out.push(raw);
        if (mark && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && t === mark[1]) fence = null;
      } else if (mark) {
        fence = mark[1]!;
        out.push(raw);
      } else if (!isNoiseLine(t) && !(LINE_DROP[source] ?? []).some((re) => re.test(t))) {
        out.push(stripMarkers(raw));
      }
    }
    return out;
  };
  doc.head = cleanLines(doc.head);
  doc.sections = doc.sections
    .filter((s) => !drops.some((re) => re.test(s.title)))
    .map((s) => (PROTECTED.test(s.title) ? s : { ...s, lines: cleanLines(s.lines) }))
    .filter((s) => !isPlaceholder(sectionBody(s)));
  return doc;
}

// ---- Per-source rules -------------------------------------------------------------------------

/** MotionSites: "X design study ..." boiler plate, the detail-link line, raw stylesheet URLs after a typeface name. */
export function cleanSummary<T>(source: string | null | undefined, summary: T): T | string {
  if (typeof summary !== 'string') return summary;
  if (source === 'motionsites' || /^MotionSites design study/.test(summary)) {
    const m = /^MotionSites design study for .+? in the (.+?) category\.\s*(?:The supplied design uses (.+?)\.?)?\s*$/.exec(summary.trim());
    if (m) return m[2] ? `${m[1]} design with ${m[2]}.` : `${m[1]} design.`;
  }
  if (source === 'webestica') return cleanBuilderLead(summary);
  return summary;
}

function motionsites(text: string): Doc {
  const doc = genericClean('motionsites', text);
  doc.head = doc.head
    .filter((l) => !/^\[MotionSites detail\]\(/.test(l.trim()))
    .map((l) => {
      const m = /^MotionSites design study for .+? in the (.+?) category\.\s*(?:The supplied design uses (.+?)\.?)?\s*$/.exec(l.trim());
      return m ? (m[2] ? `${m[1]} design with ${m[2]}.` : `${m[1]} design.`) : l;
    });
  for (const s of doc.sections) {
    if (/^typefaces$/i.test(s.title)) {
      s.lines = s.lines.map((l) => l.replace(/\s*\((?:https?:\/\/)[^)]*\)\s*$/, ''));
    }
  }
  return doc;
}

// Webestica product pages: the page text is a flat list of paragraphs. Keep the title, what the thing
// is, and its feature list; drop the nav, how-to-edit and launch steps, builder, SEO, performance,
// responsive and pricing items, "what's included", audiences, page lists, upsells, HTML-export notes
// and the footer.
// A line that is about the seller's package, not the design. "responsive" and "support" alone are not
// enough: "Touch swipe supported carousel" is a UI feature, "Fully responsive" and "RTL support" are not.
const WEB_FEATURE_DROP = /(\bseo\b|performance|easy (?:to )?customi[sz](?:ation|e)|free (design assets|fonts|google fonts|icons)|no code|without code|pagespeed|lifetime|money[- ]back|\bsupport\b|ticket|documentation|updates|figma|bootstrap|jquery|\bsass\b|\bgulp\b|\brtl\b|font awesome|browsersync|webflow|framer|tailwind|cms-ready|editor|automated workflow|^(fully |100% )?responsive$)/i;
// Pure sales copy: says nothing about what the thing is or looks like.
const WEB_SLOGAN = /(perfect for your|handcrafted|attention to detail|^amazing\b|versatile and modern|premium choice|superior option)/i;
const WEB_NAV = /^(framer|webflow|bootstrap|tailwind) templates$|^contact us$|^back to all templates$|^reviewed by\b|^\d+ months? technical support$|^100%\s*\(|^live preview$/i;

function paragraphs(lines: string[]): string[] {
  return lines.join('\n').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

const BUILDER_WORD = /\b(bootstrap|webflow|framer|tailwind|wordpress|html5? theme|figma)\b/i;
const BUILDER_NAMES = '(?:Bootstrap|Webflow|Framer|Tailwind(?:\\s*CSS)?|WordPress|Figma)';
// "..., built in Framer" / "is built with Bootstrap 5" / "Built on Bootstrap 5": the clause goes, the sentence stays.
const BUILDER_CLAUSE = new RegExp(`\\s*,?\\s*(?:\\b(?:is|are|was|were|has been|have been)\\s+)?\\b(?:built|made|created|designed|coded|crafted|developed)\\s+(?:in|on|with|using|for)\\s+(?:the\\s+)?(?:latest\\s+)?${BUILDER_NAMES}\\b(?:\\s*\\d+(?:\\.\\d+)?)?(?:\\s+HTML5?)?`, 'gi');
const BUILDER_ADJECTIVE = new RegExp(`\\b${BUILDER_NAMES}(?:\\s*\\d+(?:\\.\\d+)?)?(?:\\s+HTML5?)?\\s+(?=theme|template)`, 'gi');
// Selling, not describing: whole sentences, trailing claims about the product, and filler words.
const SELL_SENTENCE = /(search should end|look no further|you can edit and publish|without (?:writing )?(?:any )?code|no code\b|utilize its|showcase your creativity|superior option|easily customi[sz]e)/i;
const SELL_CLAUSE = /\s*,?\s*(?:[A-Z][\w-]*\s+)?stands? out as\b[^.!?]*/g;
const FLUFF = /\b(?:outstanding|effortlessly|truly)\s+|\bpremium,\s*/gi;

/** A paragraph without its builder clauses, sales sentences and filler; null when nothing is left. */
function withoutBuilder(paragraph: string): string | null {
  const sentences = paragraph.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g) ?? [paragraph];
  const kept = sentences.map((x) => x.replace(BUILDER_CLAUSE, '').replace(BUILDER_ADJECTIVE, '').replace(SELL_CLAUSE, '').replace(FLUFF, '').replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ').trim())
    .filter((x) => /[A-Za-z0-9]/.test(x) && !BUILDER_WORD.test(x) && !SELL_SENTENCE.test(x));
  return kept.length ? kept.join(' ') : null;
}

/** "Mizzle — Mizzle – Bootstrap Technology Template" -> "Mizzle — Technology Template". */
function cleanTitle(line: string): string {
  let t = line.replace(/^#\s+/, '').replace(/\b(Bootstrap|Webflow|Framer|Tailwind)\b( \d+)?\s*/gi, '').replace(/\s+/g, ' ').trim();
  const m = /^(.+?) — \1\s*[–-]\s*(.+)$/.exec(t);
  if (m) t = `${m[1]} — ${m[2]}`;
  return `# ${t}`;
}

const WEB_WHAT = /^what (is|are)\b.{0,60}\?$/i;

function webestica(text: string): string {
  const { head, sections } = split(text);
  const titleLine = head.find((l) => /^# /.test(l))?.trim();
  const title = titleLine ? cleanTitle(titleLine) : '';
  const body = sections.find((s) => /^product page text/i.test(s.title));
  const paras = paragraphs(body ? body.lines : []);
  const at = (re: RegExp, from = 0) => { const i = paras.findIndex((p, k) => k >= from && re.test(p)); return i < 0 ? paras.length : i; };

  const about: string[] = [];
  const features: string[] = [];

  const featHead = paras.findIndex((p) => /^(.+ )?features$|^feature list$/i.test(p) && p.length < 60);
  const overview = paras.findIndex((p) => /^overview$/i.test(p));
  const first = paras.findIndex((p) => !WEB_NAV.test(p));

  if (overview >= 0) {
    // Bootstrap pages: the paragraph under "Overview" is the pitch.
    if (paras[overview + 1]) about.push(paras[overview + 1]!);
  } else if (first >= 0) {
    // Webflow and Framer pages: the lead paragraph and the answer to "What is X?"; the pitch after it is selling.
    // A Framer page opens on the question itself: the answer is the lead.
    if (WEB_WHAT.test(paras[first]!)) {
      if (paras[first + 1]) about.push(paras[first + 1]!);
    } else {
      about.push(paras[first]!);
      const what = paras.findIndex((p, k) => k > first && WEB_WHAT.test(p));
      if (what >= 0 && paras[what + 1]) about.push(paras[what + 1]!);
    }
  }

  if (featHead >= 0) {
    const end = at(/^(what[’']s included|who .+ is for|pages in |support$|notes?:?$|looking for)/i, featHead + 1);
    const rows = paras.slice(featHead + 1, end);
    if (overview >= 0) {
      // Bootstrap: one feature per line.
      for (const row of rows) {
        for (const line of row.split('\n').map((l) => l.trim()).filter(Boolean)) {
          if (!WEB_FEATURE_DROP.test(line) && !WEB_SLOGAN.test(line) && !/^view (demo|all)/i.test(line) && !/\s[–-]$/.test(line)) features.push(line.replace(/\s*[–-]\s*$/, ''));
        }
      }
    } else {
      // "Label:" then its sentence.
      for (let i = 0; i < rows.length; i += 1) {
        const label = /^(.{2,70}):$/.exec(rows[i]!);
        if (!label) {
          // A standalone feature row (Framer pages list one feature per paragraph).
          for (const line of rows[i]!.split('\n').map((l) => l.trim()).filter(Boolean)) {
            if (!WEB_FEATURE_DROP.test(line) && !WEB_SLOGAN.test(line)) features.push(line.replace(/[.\s]+$/, ''));
          }
          continue;
        }
        const detail = rows[i + 1] && !/:$/.test(rows[i + 1]!) ? rows[i + 1]! : '';
        i += detail ? 1 : 0;
        if (WEB_FEATURE_DROP.test(label[1]!) || WEB_FEATURE_DROP.test(detail)) continue;
        features.push(detail ? `**${label[1]}:** ${detail}` : `**${label[1]}**`);
      }
    }
  }

  const cleanAbout = about.map(withoutBuilder).filter((p): p is string => !!p);
  const out: string[] = [];
  if (title) out.push(title, '');
  if (cleanAbout.length) out.push('## About', '', ...cleanAbout.flatMap((p) => [p, '']));
  if (features.length) out.push('## Features', '', ...features.map((f) => `- ${f}`), '');
  return out.join('\n');
}

// ---- Entry point ------------------------------------------------------------------------------

// ---- Final polish (all sources) ---------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: '&', nbsp: ' ', quot: '"', apos: "'", lt: '<', gt: '>', '#39': "'", '#x27': "'" };
const decodeEntities = (line: string): string =>
  line.replace(/(`[^`]*`)|&(amp|nbsp|quot|apos|lt|gt|#39|#x27);/g, (_m, code: string | undefined, name: string) => code ?? ENTITIES[name] ?? _m);
const headingTitle = (t: string): string => norm(t.replace(/\s+[—–-]\s+.*$/, '').replace(/[^\p{L}\p{N}]+/gu, ' '));

/**
 * Structure fixes after the per-source rules, outside code fences and protected sections:
 * no "(verbatim)" labels in headings, no second document title (a nested `# Title` that repeats the doc
 * title is dropped, any other is demoted to `##`), no empty headings or headings with nothing under them,
 * no punctuation-only list items, no random catalogue ids, HTML entities decoded, and a fence left open
 * at the end is closed.
 */
export function polish(text: string): string {
  if (typeof text !== 'string' || !text.trim()) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let fence: string | null = null;
  let protectedSection = false;
  let title: string | null = null;
  for (const line of lines) {
    const t = line.trim();
    const open = /^(`{3,}|~{3,})/.exec(t);
    if (fence) {
      if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length && t === open[1]) fence = null;
      out.push(line);
      continue;
    }
    if (open) { fence = open[1]!; out.push(line); continue; }
    const h = /^(#{1,6})\s*(.*?)\s*#*\s*$/.exec(line);
    if (h && /^#{1,6}(\s|$)/.test(line)) {
      let hashes = h[1]!;
      let text = h[2]!;
      text = text.replace(/\s*\((?:verbatim|rebrand|raw)\b[^)]*\)\s*$/i, '').trim();
      if (!text) continue;
      if (hashes === '#') {
        if (title === null) { title = text; }
        else if (headingTitle(text) === headingTitle(title)) continue;
        else hashes = '##';
      }
      if (hashes === '##') protectedSection = PROTECTED.test(text);
      out.push(`${hashes} ${text}`);
      continue;
    }
    if (protectedSection) { out.push(line); continue; }
    if (/^\s*(?:[-*•]\s*)?[).,;:]+\s*$/.test(line)) continue;
    if (/^Original catalogue title:\s*[a-z0-9]{6,16}\s*$/i.test(t)) continue;
    out.push(decodeEntities(line));
  }
  if (fence) {
    while (out.length && !out[out.length - 1]!.trim()) out.pop();
    out.push(fence);
  }
  // A heading with nothing under it before the next heading of the same or a higher level.
  const level = (l: string): number => { const m = /^(#{1,6})\s/.exec(l); return m ? m[1]!.length : 0; };
  const kept: string[] = [];
  let inFence: string | null = null;
  const fenceAt: boolean[] = [];
  for (const l of out) {
    const o = /^(`{3,}|~{3,})/.exec(l.trim());
    fenceAt.push(!!inFence || !!o);
    if (inFence) { if (o && o[1]![0] === inFence[0] && o[1]!.length >= inFence.length && l.trim() === o[1]) inFence = null; }
    else if (o) inFence = o[1]!;
  }
  for (let i = 0; i < out.length; i++) {
    const lv = fenceAt[i] ? 0 : level(out[i]!);
    if (lv > 1) {
      let j = i + 1;
      while (j < out.length && !out[j]!.trim()) j++;
      const next = j < out.length && !fenceAt[j] ? level(out[j]!) : 0;
      if (j >= out.length || (next && next <= lv)) continue;
    }
    // Collapse blank runs outside fences only: code keeps its own spacing.
    if (!fenceAt[i] && !out[i]!.trim() && kept.length && !kept[kept.length - 1]!.trim()) continue;
    kept.push(out[i]!);
  }
  return `${kept.join('\n').trim()}\n`;
}

/**
 * The doc text the app shows. `source` is the packet's source folder (see `sourceOf`). Never empty and never without
 * its `## Prompt`: when a rule would cut a doc to nothing, or cut a prompt, the generic clean (or at last the
 * original) is used instead.
 */
export function cleanDoc(doc: string, source?: string | null): string {
  if (typeof doc !== 'string' || !doc.trim()) return doc;
  const src = norm(source);
  const hadPrompt = /^## prompt\b/im.test(doc);
  const keeps = (text: string) => text.trim() !== '' && (!hadPrompt || /^## prompt\b/im.test(text));
  let out: string | null = null;
  try {
    if (src === 'webestica') {
      out = tidy(webestica(doc));
    } else {
      out = join(src === 'motionsites' ? motionsites(doc) : genericClean(src, doc));
    }
  } catch { out = null; }
  try { if (out) out = polish(out); } catch { /* keep the unpolished text */ }
  if (out && keeps(out)) return out;
  try {
    const fallback = polish(join(genericClean(src, doc)));
    if (keeps(fallback)) return fallback;
  } catch { /* fall through to the original */ }
  return doc;
}

// ---- Links and tags ---------------------------------------------------------------------------

// "Referenced in design" links are dependencies and assets the design loads (Three.js, fonts, images): they stay.
const PROMO_LABEL = /^(open this design in|remix with|build with|buy now|buy on|use for free)\b/i;
const PROMO_URL = /[?&]utm_[a-z]+=|^https?:\/\/claude\.ai\/new\b/i;

/** Links without the builder promo entries (open in Claude / Remix / Google AI Studio / Manus / Buy now / raw hosts). */
export function cleanLinks<T extends { label?: unknown; url?: unknown }>(links: readonly T[]): T[] {
  if (!Array.isArray(links)) return [];
  return links.filter((l) => l && !PROMO_LABEL.test(String(l.label ?? '').trim()) && !PROMO_URL.test(String(l.url ?? '').trim()));
}

/** Display tags: trimmed, `-` and `_` read as spaces, first letter upper case, no duplicates, no empties. */
export function cleanTags(tags: readonly unknown[]): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const words = raw.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!words) continue;
    const key = words.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(words.charAt(0).toUpperCase() + words.slice(1));
  }
  return out;
}

const BUILDER_LEAD = /^(?:Free\s+)?(?:Framer|Webflow|Bootstrap(?:\s*\d+)?|Tailwind(?:\s*CSS)?)\s+/i;

/** "Webflow template for a clinic." -> "Site for a clinic."; "Bootstrap 5 blog theme: ..." -> "Blog site: ...". */
export function cleanBuilderLead(text: string): string {
  if (typeof text !== 'string' || !BUILDER_LEAD.test(text)) return text;
  let out = text.replace(BUILDER_LEAD, '');
  out = /^(?:template|theme)\b/i.test(out)
    ? out.replace(/^(?:template|theme)\b/i, 'Site')
    : out.replace(/\b(?:template|theme)\b(?=[^.:]*[.:]|\s*$)/i, 'site');
  return out.charAt(0).toUpperCase() + out.slice(1);
}

/** Asset captions without the page URL or seller domain in brackets: "Pricing page (https://x.webflow.io/pricing) — full page" -> "Pricing page — full page". */
export function cleanAssetLabel(label: string): string {
  if (typeof label !== 'string') return label;
  return label
    .replace(/\s*\((?:https?:\/\/[^)\s]+|(?:[\w-]+\.)+(?:com|io|co|net|app))\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
