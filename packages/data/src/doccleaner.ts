const norm = (s: unknown): string => String(s ?? "").trim().toLowerCase();

export function sourceOf(packetPath: string | null | undefined): string | null {
  const parts = String(packetPath ?? "").split("/").filter(Boolean), at = parts.indexOf("packets");
  return (at >= 0 ? parts[at + 1] : parts.length > 1 ? parts[parts.length - 2] : null) ?? null;
}

type Section = { title: string; lines: string[] };
type Doc = { head: string[]; sections: Section[] };
const PROTECTED = /^(prompt|html code|source code|css)\b/i;
const tidy = (text: string): string => `${text.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim()}\n`;

function stepFence(fence: string | null, trimmed: string): { next: string | null; inFence: boolean } {
  const m = /^(`{3,}|~{3,})/.exec(trimmed);
  if (fence) return { next: m && m[1]![0] === fence[0] && m[1]!.length >= fence.length && trimmed === m[1] ? null : fence, inFence: true };
  return m ? { next: m[1]!, inFence: true } : { next: null, inFence: false };
}

function split(text: string): Doc {
  const head: string[] = [], sections: Section[] = [];
  let cur: Section | null = null, fence: string | null = null;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const step = stepFence(fence, line.trim());
    fence = step.next;
    if (!step.inFence && /^## /.test(line)) { sections.push((cur = { title: line.slice(3).trim(), lines: [] })); continue; }
    (cur ? cur.lines : head).push(line);
  }
  return { head, sections };
}

function join({ head, sections }: Doc): string {
  const parts = [tidy(head.join("\n")).trimEnd()];
  for (const s of sections) {
    const body = PROTECTED.test(s.title) ? s.lines.join("\n").replace(/^\n+/, "\n").replace(/\n+$/, "") : tidy(s.lines.join("\n")).trimEnd();
    parts.push(`## ${s.title}\n${body.startsWith("\n") ? body : `\n${body}`}`);
  }
  return `${parts.filter((x) => x.trim()).join("\n\n").trim()}\n`;
}

const NOISE_LINE = [
  /^(get it|get it on|buy|buy now|buy on|use for free|use it for free|get it for free)\b.{0,40}$/i,
  /^(open this design in|remix with|build with)\b/i, /^(contact us|view all templates|more templates|live preview|back to top|back to all templates)$/i,
  /\ball[- ]access pass\b/i, /^(framer|webflow|bootstrap|tailwind|figma)( website)? templates( support)?$/i,
  /feel free to contact us\.?$/i, /^©\s*\d{4}\b/, /^- [A-Za-z][A-Za-z \/]*:\s*$/,
];
const stripMarkers = (line: string) => line.replace(/^(\s*)\[(?:Source|Observation|Inference)\]\s*/, "$1").replace(/\s*\[(?:Source|Observation|Inference)\](?!\()/g, "");
const isPlaceholder = (body: string) => body === "" || /^(not documented\.?|n\/a|none\.?|\(.*(gives no|no description|not available).*\))$/i.test(body);
const SECTION_DROP: Record<string, RegExp[]> = { motionsites: [/^links$/i, /^motionsites detail links$/i, /^shipped asset bundle$/i], "rebrand-shots": [/^shots$/i, /^sources$/i, /^links$/i], "rebrand-bentos": [/^shots in gallery order$/i, /^sources$/i, /^links$/i], fonts: [/^licen[cs]e\b/i] };
const LINE_DROP: Record<string, RegExp[]> = { "cta-gallery": [/^Groups:\s.*judge score/i], logosystem: [/^- (Logosystem entry|Original source):\s*https?:/i] };

function genericClean(source: string, text: string): Doc {
  const doc = split(text), drops = SECTION_DROP[source] ?? [], lineDrops = LINE_DROP[source] ?? [];
  const cleanLines = (lines: string[]): string[] => {
    const out: string[] = [];
    let fence: string | null = null;
    for (const raw of lines) {
      const t = raw.trim(), step = stepFence(fence, t);
      fence = step.next;
      if (step.inFence) out.push(raw);
      else if (!NOISE_LINE.some((re) => re.test(t)) && !lineDrops.some((re) => re.test(t))) out.push(stripMarkers(raw));
    }
    return out;
  };
  doc.head = cleanLines(doc.head);
  doc.sections = doc.sections.filter((s) => !drops.some((re) => re.test(s.title)))
    .map((s) => (PROTECTED.test(s.title) ? s : { ...s, lines: cleanLines(s.lines) }))
    .filter((s) => !isPlaceholder(s.lines.join("\n").trim()));
  return doc;
}

function motionsites(text: string): Doc {
  const doc = genericClean("motionsites", text);
  doc.head = doc.head.filter((l) => !/^\[MotionSites detail\]\(/.test(l.trim())).map((l) => {
    const m = /^MotionSites design study for .+? in the (.+?) category\.\s*(?:The supplied design uses (.+?)\.?)?\s*$/.exec(l.trim());
    return m ? (m[2] ? `${m[1]} design with ${m[2]}.` : `${m[1]} design.`) : l;
  });
  for (const s of doc.sections) if (/^typefaces$/i.test(s.title)) s.lines = s.lines.map((l) => l.replace(/\s*\((?:https?:\/\/)[^)]*\)\s*$/, ""));
  return doc;
}

const WEB_FEATURE_DROP = /(\bseo\b|performance|easy (?:to )?customi[sz](?:ation|e)|free (design assets|fonts|google fonts|icons)|no code|without code|pagespeed|lifetime|money[- ]back|\bsupport\b|ticket|documentation|updates|figma|bootstrap|jquery|\bsass\b|\bgulp\b|\brtl\b|font awesome|browsersync|webflow|framer|tailwind|cms-ready|editor|automated workflow|^(fully |100% )?responsive$)/i;
const WEB_SLOGAN = /(perfect for your|handcrafted|attention to detail|^amazing\b|versatile and modern|premium choice|superior option)/i;
const WEB_NAV = /^(framer|webflow|bootstrap|tailwind) templates$|^contact us$|^back to all templates$|^reviewed by\b|^\d+ months? technical support$|^100%\s*\(|^live preview$/i;
const WEB_WHAT = /^what (is|are)\b.{0,60}\?$/i;
const BUILDER_WORD = /\b(bootstrap|webflow|framer|tailwind|wordpress|html5? theme|figma)\b/i;
const BUILDER_NAMES = "(?:Bootstrap|Webflow|Framer|Tailwind(?:\\s*CSS)?|WordPress|Figma)";
const BUILDER_CLAUSE = new RegExp(`\\s*,?\\s*(?:\\b(?:is|are|was|were|has been|have been)\\s+)?\\b(?:built|made|created|designed|coded|crafted|developed)\\s+(?:in|on|with|using|for)\\s+(?:the\\s+)?(?:latest\\s+)?${BUILDER_NAMES}\\b(?:\\s*\\d+(?:\\.\\d+)?)?(?:\\s+HTML5?)?`, "gi");
const BUILDER_ADJECTIVE = new RegExp(`\\b${BUILDER_NAMES}(?:\\s*\\d+(?:\\.\\d+)?)?(?:\\s+HTML5?)?\\s+(?=theme|template)`, "gi");
const SELL_SENTENCE = /(search should end|look no further|you can edit and publish|without (?:writing )?(?:any )?code|no code\b|utilize its|showcase your creativity|superior option|easily customi[sz]e)/i;
const SELL_CLAUSE = /\s*,?\s*(?:[A-Z][\w-]*\s+)?stands? out as\b[^.!?]*/g;
const FLUFF = /\b(?:outstanding|effortlessly|truly)\s+|\bpremium,\s*/gi;

function withoutBuilder(paragraph: string): string | null {
  const kept = (paragraph.match(/[^.!?]+(?:[.!?]+(?=\s|$)|$)/g) ?? [paragraph])
    .map((x) => x.replace(BUILDER_CLAUSE, "").replace(BUILDER_ADJECTIVE, "").replace(SELL_CLAUSE, "").replace(FLUFF, "").replace(/\s+,/g, ",").replace(/\s{2,}/g, " ").trim())
    .filter((x) => /[A-Za-z0-9]/.test(x) && !BUILDER_WORD.test(x) && !SELL_SENTENCE.test(x));
  return kept.length ? kept.join(" ") : null;
}

function webestica(text: string): string {
  const { head, sections } = split(text), titleLine = head.find((l) => /^# /.test(l))?.trim();
  let title = "";
  if (titleLine) {
    const t = titleLine.replace(/^#\s+/, "").replace(/\b(Bootstrap|Webflow|Framer|Tailwind)\b( \d+)?\s*/gi, "").replace(/\s+/g, " ").trim();
    const m = /^(.+?) — \1\s*[–-]\s*(.+)$/.exec(t);
    title = `# ${m ? `${m[1]} — ${m[2]}` : t}`;
  }
  const paras = (sections.find((s) => /^product page text/i.test(s.title))?.lines ?? []).join("\n").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const about: string[] = [], features: string[] = [];
  const featHead = paras.findIndex((p) => /^(.+ )?features$|^feature list$/i.test(p) && p.length < 60);
  const overview = paras.findIndex((p) => /^overview$/i.test(p)), first = paras.findIndex((p) => !WEB_NAV.test(p));

  if (overview >= 0) { if (paras[overview + 1]) about.push(paras[overview + 1]!); }
  else if (first >= 0) {
    if (WEB_WHAT.test(paras[first]!)) { if (paras[first + 1]) about.push(paras[first + 1]!); }
    else { about.push(paras[first]!); const what = paras.findIndex((p, k) => k > first && WEB_WHAT.test(p)); if (what >= 0 && paras[what + 1]) about.push(paras[what + 1]!); }
  }
  if (featHead >= 0) {
    const endIdx = paras.findIndex((p, k) => k >= featHead + 1 && /^(what[’']s included|who .+ is for|pages in |support$|notes?:?$|looking for)/i.test(p));
    const rows = paras.slice(featHead + 1, endIdx < 0 ? paras.length : endIdx);
    if (overview >= 0) {
      for (const row of rows) for (const line of row.split("\n").map((l) => l.trim()).filter(Boolean))
        if (!WEB_FEATURE_DROP.test(line) && !WEB_SLOGAN.test(line) && !/^view (demo|all)/i.test(line) && !/\s[–-]$/.test(line)) features.push(line.replace(/\s*[–-]\s*$/, ""));
    } else {
      for (let i = 0; i < rows.length; i++) {
        const label = /^(.{2,70}):$/.exec(rows[i]!);
        if (!label) {
          for (const line of rows[i]!.split("\n").map((l) => l.trim()).filter(Boolean))
            if (!WEB_FEATURE_DROP.test(line) && !WEB_SLOGAN.test(line)) features.push(line.replace(/[.\s]+$/, ""));
          continue;
        }
        const detail = rows[i + 1] && !/:$/.test(rows[i + 1]!) ? rows[i + 1]! : "";
        i += detail ? 1 : 0;
        if (!WEB_FEATURE_DROP.test(label[1]!) && !WEB_FEATURE_DROP.test(detail)) features.push(detail ? `**${label[1]}:** ${detail}` : `**${label[1]}**`);
      }
    }
  }
  const cleanAbout = about.map(withoutBuilder).filter((p): p is string => !!p), out: string[] = [];
  if (title) out.push(title, "");
  if (cleanAbout.length) out.push("## About", "", ...cleanAbout.flatMap((p) => [p, ""]));
  if (features.length) out.push("## Features", "", ...features.map((f) => `- ${f}`), "");
  return out.join("\n");
}

const ENTITIES: Record<string, string> = { amp: "&", nbsp: " ", quot: '"', apos: "'", lt: "<", gt: ">", "#39": "'", "#x27": "'" };
const decodeEntities = (line: string) => line.replace(/(`[^`]*`)|&(amp|nbsp|quot|apos|lt|gt|#39|#x27);/g, (_m, code: string | undefined, name: string) => code ?? ENTITIES[name] ?? _m);
const headingTitle = (t: string) => norm(t.replace(/\s+[—–-]\s+.*$/, "").replace(/[^\p{L}\p{N}]+/gu, " "));

export function polish(text: string): string {
  if (typeof text !== "string" || !text.trim()) return text;
  const out: string[] = [];
  let fence: string | null = null, protectedSection = false, title: string | null = null;
  for (const line of text.split("\n")) {
    const t = line.trim(), step = stepFence(fence, t);
    fence = step.next;
    if (step.inFence) { out.push(line); continue; }
    const h = /^(#{1,6})\s*(.*?)\s*#*\s*$/.exec(line);
    if (h && /^#{1,6}(\s|$)/.test(line)) {
      let hashes = h[1]!;
      const cleaned = h[2]!.replace(/\s*\((?:verbatim|rebrand|raw)\b[^)]*\)\s*$/i, "").trim();
      if (!cleaned) continue;
      if (hashes === "#") { if (title === null) title = cleaned; else if (headingTitle(cleaned) === headingTitle(title)) continue; else hashes = "##"; }
      if (hashes === "##") protectedSection = PROTECTED.test(cleaned);
      out.push(`${hashes} ${cleaned}`);
      continue;
    }
    if (protectedSection) { out.push(line); continue; }
    if (/^\s*(?:[-*•]\s*)?[).,;:]+\s*$/.test(line) || /^Original catalogue title:\s*[a-z0-9]{6,16}\s*$/i.test(t)) continue;
    out.push(decodeEntities(line));
  }
  if (fence) { while (out.length && !out[out.length - 1]!.trim()) out.pop(); out.push(fence); }
  const level = (l: string) => /^(#{1,6})\s/.exec(l)?.[1]!.length ?? 0;
  let inFence: string | null = null;
  const fenceAt = out.map((l) => { const step = stepFence(inFence, l.trim()); inFence = step.next; return step.inFence; }), kept: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const lv = fenceAt[i] ? 0 : level(out[i]!);
    if (lv > 1) {
      let j = i + 1; while (j < out.length && !out[j]!.trim()) j++;
      const next = j < out.length && !fenceAt[j] ? level(out[j]!) : 0;
      if (j >= out.length || (next && next <= lv)) continue;
    }
    if (!fenceAt[i] && !out[i]!.trim() && kept.length && !kept[kept.length - 1]!.trim()) continue;
    kept.push(out[i]!);
  }
  return `${kept.join("\n").trim()}\n`;
}

export function cleanDoc(doc: string, source?: string | null): string {
  if (typeof doc !== "string" || !doc.trim()) return doc;
  const src = norm(source), hadPrompt = /^## prompt\b/im.test(doc);
  const keeps = (t: string) => t.trim() !== "" && (!hadPrompt || /^## prompt\b/im.test(t));
  let out: string | null = null;
  try { out = src === "webestica" ? tidy(webestica(doc)) : join(src === "motionsites" ? motionsites(doc) : genericClean(src, doc)); } catch { out = null; }
  try { if (out) out = polish(out); } catch {}
  if (out && keeps(out)) return out;
  try { const fb = polish(join(genericClean(src, doc))); if (keeps(fb)) return fb; } catch {}
  return doc;
}
