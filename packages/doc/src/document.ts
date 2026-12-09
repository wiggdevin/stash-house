// Ported from morphic-studio-clone/packages/doc/src/document.ts (study clone). Strict-mode fixes only.
// Document body text. A doc-artboard's text lives in its own Y.Doc (`project:<fileId>:doc:<subdocGuid>`) as a
// TipTap/ProseMirror tree in getXmlFragment("content"), synced by y-prosemirror (Morphic bundle: StarterKit +
// Collaboration field "content"). Node names are TipTap's: paragraph, heading (attr level: number), bulletList,
// orderedList, listItem (holds paragraphs). Marks are Y.XmlText format attributes keyed by mark name with the mark's
// attrs as value: { bold: {} }, { italic: {} }.
import * as Y from "yjs";
import type { Origin } from "./ops.ts";

export const DOC_CONTENT_FIELD = "content";

export interface Span { text: string; bold?: boolean; italic?: boolean }
/** One rendered line of a document. List items carry `list`; `index` is 1-based for ordered lists. */
export interface Block { type: "paragraph" | "heading"; level?: number; list?: "bullet" | "ordered"; index?: number; spans: Span[] }

// ---------- markdown (small subset) -> tree ----------

/** Characters a backslash makes literal (CommonMark escapes that matter to this subset). */
const ESCAPABLE = "\\*_#-+.)";

/**
 * Inline `**bold**`, `*italic*` / `_italic_`, `***both***`. `\*`, `\_`, `\\` (and `\# \- \+ \. \)`) are literal.
 * A marker only opens before and closes after a non-space that is not the marker itself, and needs a matching
 * closer, so stray or unmatched markers stay literal. `_` inside a word (my_file_name) is text.
 */
export function parseInline(s: string): Span[] {
  // Escaped characters become a placeholder that can never be a marker; `chars` keeps the real text per index.
  const chars: string[] = [];
  let masked = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && i + 1 < s.length && ESCAPABLE.includes(s[i + 1]!)) { chars.push(s[++i]!); masked += "\uE000"; }
    else { chars.push(s[i]!); masked += s[i]!; }
  }
  const text = (a: number, b: number) => chars.slice(a, b).join("");
  const out: Span[] = [];
  const re = /(\*\*\*|\*\*|\*)(?=[^\s*])([\s\S]*?[^\s*])\1|(?<![\p{L}\p{N}])_(?=[^\s_])([\s\S]*?[^\s_])_(?![\p{L}\p{N}])/gu;
  let last = 0;
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    if (m.index > last) out.push({ text: text(last, m.index) });
    const t = m[1] ?? "_";
    const open = m.index + t.length;
    out.push({ text: text(open, open + (m[2] ?? m[3] ?? "").length), ...(t === "***" || t === "**" ? { bold: true } : {}), ...(t !== "**" ? { italic: true } : {}) });
    last = m.index + m[0].length;
  }
  if (last < masked.length) out.push({ text: text(last, masked.length) });
  return out;
}

type Line = { kind: "heading"; level: number; text: string } | { kind: "bullet"; text: string } | { kind: "ordered"; start: number; text: string } | { kind: "text"; text: string } | { kind: "blank" };

function lineOf(raw: string): Line {
  const l = raw.trimEnd();
  if (!l.trim()) return { kind: "blank" };
  let m = /^\s{0,3}(#{1,6})(?:\s+(.*))?$/.exec(l);
  if (m) return { kind: "heading", level: m[1]!.length, text: (m[2] ?? "").replace(/(^|\s+)#+\s*$/, "") };
  m = /^\s*[-*+]\s+(.*)$/.exec(l);
  if (m) return { kind: "bullet", text: m[1]! };
  m = /^\s*(\d{1,9})[.)]\s+(.*)$/.exec(l);
  if (m) return { kind: "ordered", start: Number(m[1]), text: m[2]! };
  return { kind: "text", text: l.trim() };
}

function textNode(text: string): Y.XmlText {
  const t = new Y.XmlText();
  let at = 0;
  for (const sp of parseInline(text)) {
    if (!sp.text) continue;
    // Explicit nulls: Y.Text.insert without attributes inherits the previous character's marks.
    t.insert(at, sp.text, { bold: sp.bold ? {} : null, italic: sp.italic ? {} : null });
    at += sp.text.length;
  }
  return t;
}
function el(name: string, children: (Y.XmlElement | Y.XmlText)[], attrs: Record<string, unknown> = {}): Y.XmlElement {
  const e = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as any);
  if (children.length) e.insert(0, children);
  return e;
}
const para = (text: string) => el("paragraph", text ? [textNode(text)] : []);

/** Build the TipTap node list for `markdown` (unattached Y types; insert them into a fragment). */
export function markdownToNodes(markdown: string): Y.XmlElement[] {
  const nodes: Y.XmlElement[] = [];
  let paraLines: string[] = [];
  let list: { kind: "bullet" | "ordered"; start: number; items: string[] } | null = null;
  const flushPara = () => { if (paraLines.length) nodes.push(para(paraLines.join(" "))); paraLines = []; };
  const flushList = () => {
    if (list) nodes.push(el(list.kind === "bullet" ? "bulletList" : "orderedList", list.items.map((t) => el("listItem", [para(t)])), list.kind === "ordered" ? { start: list.start } : {}));
    list = null;
  };
  for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const l = lineOf(raw);
    if (l.kind === "blank") { flushPara(); flushList(); continue; }
    if (l.kind === "heading") { flushPara(); flushList(); nodes.push(el("heading", l.text ? [textNode(l.text)] : [], { level: l.level })); continue; }
    if (l.kind === "bullet" || l.kind === "ordered") {
      flushPara();
      if (list && list.kind !== l.kind) flushList();
      // An ordered list keeps the number of its first item as `start` (later numbers do not matter, as in CommonMark).
      list ??= { kind: l.kind, start: l.kind === "ordered" ? l.start : 1, items: [] };
      list.items.push(l.text);
      continue;
    }
    // A plain line right after a list item continues that item (lazy continuation).
    if (list) { const items: string[] = list.items; items[items.length - 1] += " " + l.text; continue; }
    paraLines.push(l.text);
  }
  flushPara();
  flushList();
  // Morphic seeds an empty document as one empty paragraph.
  return nodes.length ? nodes : [para("")];
}

/** Replace the document body with `markdown` in one transaction. Empty text leaves one empty paragraph. */
export function setDocumentText(subdoc: Y.Doc, markdown: string, origin: Origin): void {
  const frag = subdoc.getXmlFragment(DOC_CONTENT_FIELD);
  subdoc.transact(() => {
    if (frag.length) frag.delete(0, frag.length);
    frag.insert(0, markdownToNodes(markdown));
  }, origin);
}

// ---------- tree -> blocks / markdown ----------

function spansOf(t: Y.XmlText): Span[] {
  return (t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[])
    .filter((d) => typeof d.insert === "string")
    .map((d) => ({ text: d.insert as string, ...(d.attributes?.bold ? { bold: true } : {}), ...(d.attributes?.italic ? { italic: true } : {}) }));
}
/** All inline content of a node, in order (text of unknown inline nodes included, hard breaks as spaces). */
function inline(n: Y.XmlElement | Y.XmlText | Y.XmlHook): Span[] {
  if (n instanceof Y.XmlText) return spansOf(n);
  if (n instanceof Y.XmlElement) {
    if (n.nodeName === "hardBreak") return [{ text: " " }];
    return n.toArray().flatMap((c) => inline(c as Y.XmlElement | Y.XmlText));
  }
  return [];
}
const BLOCK_CONTAINERS = new Set(["blockquote", "doc", "listItem"]);

/** `starts` collects the first block of each list, so the writer can keep two adjacent lists apart. */
function walk(n: Y.XmlElement | Y.XmlText, out: Block[], starts: Set<Block>, list?: "bullet" | "ordered", index?: number): void {
  if (n instanceof Y.XmlText) { const spans = spansOf(n); if (spans.length) out.push({ type: "paragraph", spans }); return; }
  const name = n.nodeName;
  if (name === "bulletList" || name === "orderedList") {
    const kind = name === "bulletList" ? "bullet" : "ordered";
    const s = Number(n.getAttribute("start"));
    const start = Number.isInteger(s) && s >= 0 ? s : 1;
    const first = out.length;
    n.toArray().forEach((item, i) => walk(item as Y.XmlElement, out, starts, kind, start + i));
    if (out.length > first) starts.add(out[first]!);
    return;
  }
  if (BLOCK_CONTAINERS.has(name)) {
    let first = true;
    for (const c of n.toArray()) {
      // Only the first paragraph of a list item gets the bullet; later ones are plain continuation paragraphs.
      walk(c as Y.XmlElement, out, starts, first ? list : undefined, first ? index : undefined);
      first = false;
    }
    return;
  }
  const spans = inline(n);
  const b: Block = name === "heading"
    ? { type: "heading", level: Math.min(6, Math.max(1, Number(n.getAttribute("level")) || 1)), spans }
    : { type: "paragraph", spans };
  if (list) { b.list = list; if (list === "ordered") b.index = index; }
  out.push(b);
}

/** The body as flat blocks, for rendering. Unknown node types become paragraphs of their text. */
export function documentBlocks(subdoc: Y.Doc): Block[] {
  return blocksOf(subdoc, new Set());
}
function blocksOf(subdoc: Y.Doc, starts: Set<Block>): Block[] {
  const out: Block[] = [];
  for (const n of subdoc.getXmlFragment(DOC_CONTENT_FIELD).toArray()) walk(n as Y.XmlElement | Y.XmlText, out, starts);
  return out;
}

const WORD = /[\p{L}\p{N}]/u;
/** Escape text so parseInline reads it back literally: every `*` and `\`, and `_` unless inside a word. */
function escapeInline(t: string): string {
  let o = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "*") o += "\\*";
    else if (c === "_") o += WORD.test(t[i - 1] ?? "") && WORD.test(t[i + 1] ?? "") ? "_" : "\\_";
    // Always, not only before an escapable character: what follows depends on span boundaries the reader may merge.
    else if (c === "\\") o += "\\\\";
    else o += c;
  }
  return o;
}

function spanMd(s: Span): string {
  if (!s.text.trim() || (!s.bold && !s.italic)) return escapeInline(s.text);
  // Markdown cannot open or close emphasis on whitespace: keep edge spaces outside the markers. Split before
  // escaping, so a backslash that ends the core is escaped (it would otherwise escape the closing marker).
  const [, pre, core, post] = /^(\s*)([\s\S]*?)(\s*)$/.exec(s.text)!;
  const mark = s.bold && s.italic ? "***" : s.bold ? "**" : "*";
  return `${pre}${mark}${escapeInline(core!)}${mark}${post}`;
}

/** Escape a paragraph's start where lineOf would read a heading, bullet or numbered item. */
const escapeLineStart = (md: string) => md.replace(/^(#{1,6}(?:\s|$)|[-+]\s)/, "\\$1").replace(/^(\d{1,9})([.)]\s)/, "$1\\$2");

/**
 * The body as markdown (the subset setDocumentText reads). An empty document returns "". For content in the
 * subset, setDocumentText(documentText(doc)) rebuilds the same tree, except: whitespace at the start or end of a
 * block, or at the edge of a bold/italic span, comes back unformatted or trimmed; newlines inside text become
 * spaces; empty paragraphs between blocks are dropped; a list item's second paragraph becomes a plain paragraph.
 */
export function documentText(subdoc: Y.Doc): string {
  const starts = new Set<Block>();
  let out = "";
  let prev: Block | undefined;
  for (const b of blocksOf(subdoc, starts)) {
    // Block-edge whitespace cannot survive lineOf, so the writer drops it and stays a fixed point.
    let text = b.spans.map(spanMd).join("").trim();
    // A heading's trailing ` #` would be read as a closing sequence; a paragraph start as a list or heading.
    if (b.type === "heading") text = text.replace(/(^|\s)(#+)$/, "$1\\$2");
    else if (!b.list) text = escapeLineStart(text);
    const line = b.type === "heading" ? `${"#".repeat(b.level ?? 1)} ${text}` : b.list === "bullet" ? `- ${text}` : b.list === "ordered" ? `${b.index}. ${text}` : text;
    // Items of one list sit on consecutive lines; everything else (a new list too) is separated by a blank line.
    const sameList = !!b.list && prev?.list === b.list && !starts.has(b);
    if (out) out += sameList ? "\n" : "\n\n";
    out += line;
    prev = b;
  }
  return out.trim();
}
