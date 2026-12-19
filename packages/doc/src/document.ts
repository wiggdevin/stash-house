import * as Y from "yjs";
import type { Origin } from "./ops.ts";

const CONTENT_FIELD = "content";
const ESCAPABLE = "\\*_#-+.)";
const BLOCK_CONTAINERS = new Set(["blockquote", "doc", "listItem"]);
const WORD = /[\p{L}\p{N}]/u;
interface Span { text: string; bold?: boolean; italic?: boolean }
export interface Block { type: "paragraph" | "heading"; level?: number; list?: "bullet" | "ordered"; index?: number; spans: Span[] }
function parseInline(s: string): Span[] {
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
  if ((m = /^\s*[-*+]\s+(.*)$/.exec(l))) return { kind: "bullet", text: m[1]! };
  if ((m = /^\s*(\d{1,9})[.)]\s+(.*)$/.exec(l))) return { kind: "ordered", start: Number(m[1]), text: m[2]! };
  return { kind: "text", text: l.trim() };
}
function textNode(text: string): Y.XmlText {
  const t = new Y.XmlText();
  let at = 0;
  for (const sp of parseInline(text)) {
    if (!sp.text) continue;
    t.insert(at, sp.text, { bold: sp.bold ? {} : null, italic: sp.italic ? {} : null });
    at += sp.text.length;
  }
  return t;
}
function el(name: string, children: (Y.XmlElement | Y.XmlText)[], attrs: Record<string, unknown> = {}): Y.XmlElement {
  const e = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as never);
  if (children.length) e.insert(0, children);
  return e;
}
const para = (text: string) => el("paragraph", text ? [textNode(text)] : []);
function markdownToNodes(markdown: string): Y.XmlElement[] {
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
    if (l.kind === "blank") { flushPara(); flushList(); }
    else if (l.kind === "heading") { flushPara(); flushList(); nodes.push(el("heading", l.text ? [textNode(l.text)] : [], { level: l.level })); }
    else if (l.kind === "bullet" || l.kind === "ordered") {
      flushPara();
      if (list && list.kind !== l.kind) flushList();
      list ??= { kind: l.kind, start: l.kind === "ordered" ? l.start : 1, items: [] };
      list.items.push(l.text);
    } else if (list) list.items[list.items.length - 1] += " " + l.text;
    else paraLines.push(l.text);
  }
  flushPara();
  flushList();
  return nodes.length ? nodes : [para("")];
}
export function setDocumentText(subdoc: Y.Doc, markdown: string, origin: Origin): void {
  const frag = subdoc.getXmlFragment(CONTENT_FIELD);
  subdoc.transact(() => {
    if (frag.length) frag.delete(0, frag.length);
    frag.insert(0, markdownToNodes(markdown));
  }, origin);
}
const spansOf = (t: Y.XmlText): Span[] =>
  (t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[])
    .filter((d) => typeof d.insert === "string")
    .map((d) => ({ text: d.insert as string, ...(d.attributes?.bold ? { bold: true } : {}), ...(d.attributes?.italic ? { italic: true } : {}) }));
function inline(n: Y.XmlElement | Y.XmlText | Y.XmlHook): Span[] {
  if (n instanceof Y.XmlText) return spansOf(n);
  if (n instanceof Y.XmlElement) return n.nodeName === "hardBreak" ? [{ text: " " }] : n.toArray().flatMap((c) => inline(c as Y.XmlElement | Y.XmlText));
  return [];
}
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
    n.toArray().forEach((c, i) => walk(c as Y.XmlElement, out, starts, i === 0 ? list : undefined, i === 0 ? index : undefined));
    return;
  }
  const b: Block = name === "heading"
    ? { type: "heading", level: Math.min(6, Math.max(1, Number(n.getAttribute("level")) || 1)), spans: inline(n) }
    : { type: "paragraph", spans: inline(n) };
  if (list) { b.list = list; if (list === "ordered") b.index = index; }
  out.push(b);
}
function blocksOf(subdoc: Y.Doc, starts = new Set<Block>()): Block[] {
  const out: Block[] = [];
  for (const n of subdoc.getXmlFragment(CONTENT_FIELD).toArray()) walk(n as Y.XmlElement | Y.XmlText, out, starts);
  return out;
}
export const documentBlocks = (subdoc: Y.Doc): Block[] => blocksOf(subdoc);
function escapeInline(t: string): string {
  let o = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    o += c === "*" ? "\\*" : c === "\\" ? "\\\\" : c === "_" ? (WORD.test(t[i - 1] ?? "") && WORD.test(t[i + 1] ?? "") ? "_" : "\\_") : c;
  }
  return o;
}
function spanMd(s: Span): string {
  if (!s.text.trim() || (!s.bold && !s.italic)) return escapeInline(s.text);
  const [, pre, core, post] = /^(\s*)([\s\S]*?)(\s*)$/.exec(s.text)!;
  const mark = s.bold && s.italic ? "***" : s.bold ? "**" : "*";
  return `${pre}${mark}${escapeInline(core!)}${mark}${post}`;
}
export function documentText(subdoc: Y.Doc): string {
  const starts = new Set<Block>();
  let out = "";
  let prev: Block | undefined;
  for (const b of blocksOf(subdoc, starts)) {
    let text = b.spans.map(spanMd).join("").trim();
    if (b.type === "heading") text = text.replace(/(^|\s)(#+)$/, "$1\\$2");
    else if (!b.list) text = text.replace(/^(#{1,6}(?:\s|$)|[-+]\s)/, "\\$1").replace(/^(\d{1,9})([.)]\s)/, "$1\\$2");
    const line = b.type === "heading" ? `${"#".repeat(b.level ?? 1)} ${text}` : b.list === "bullet" ? `- ${text}` : b.list === "ordered" ? `${b.index}. ${text}` : text;
    if (out) out += !!b.list && prev?.list === b.list && !starts.has(b) ? "\n" : "\n\n";
    out += line;
    prev = b;
  }
  return out.trim();
}
