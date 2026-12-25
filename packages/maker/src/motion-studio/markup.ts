/**
 * The markup of a spec. It is rebuilt from the parse, so only what is on these lists can ever reach a page. Messages
 * are read by the model that wrote the markup: each names the part and says how to fix it.
 */
import { MOTION_STUDIO_LIMITS, MotionStudioIdSchema } from "@stash/schema";
import { parseFragment } from "parse5";
import { escAttr, escText, isEl, kids, type HtmlNode } from "../site/nodes";

export interface MotionIssue { path: string; part?: string; message: string }
export interface MotionEl { tag: string; part?: string; group?: string; slot?: string; attrs: [string, string][]; children: MotionNode[] }
export type MotionNode = string | MotionEl;
export interface MotionPartInfo { el: MotionEl; parent: string | null; /** Shows words of its own. */ text: boolean }
export interface MotionMarkup { nodes: MotionNode[]; parts: Map<string, MotionPartInfo>; groups: Record<string, string[]> }

const INLINE = ["span", "strong", "em", "b", "i", "small", "sup", "sub"];
const TAGS = new Set([...INLINE, "div", "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "button", "section", "header", "footer", "nav", "main", "article", "aside", "figure", "figcaption", "blockquote", "img", "video", "br"]);
export const isInlineTag = (tag: string): boolean => INLINE.includes(tag);
export const isMediaTag = (tag: string): boolean => tag === "img" || tag === "video";
const NO_DRAWING = "drawings are not allowed; use an image slot, or live text";
const TAG_HELP: Record<string, string> = {
  svg: NO_DRAWING, canvas: NO_DRAWING, math: NO_DRAWING, picture: "use <img data-slot> with an image slot",
  script: "the player runs the piece; describe motion with tracks", style: "put the look in styles", link: "put fonts in brand.fonts and the look in styles",
  iframe: "nothing from other pages can be embedded", object: "nothing from other pages can be embedded", embed: "nothing from other pages can be embedded",
  a: "use a span or button; links are added where the component is used", input: "use a div with a text part for what it shows", textarea: "use a div with a text part for what it shows", audio: "add an audio slot; it needs no markup",
};
const ATTR = /^(?:role|lang|dir|aria-[a-z]+)$/;
const attrHelp = (name: string): string => {
  if (name === "style" || name === "class" || name === "id") return `${name} is not allowed; name the element with data-part and put its look in styles`;
  if (name.startsWith("on")) return `${name} is not allowed; use interactions`;
  if (["src", "srcset", "href", "poster", "alt"].includes(name)) return `${name} is not allowed; use data-slot and put the media and its alt text in the slot`;
  return `attribute ${name} is not allowed; use data-part, data-group, data-slot, role, lang, dir or aria-*`;
};

export function readMotionMarkup(html: string, check = true): { markup: MotionMarkup; issues: MotionIssue[] } {
  const issues: MotionIssue[] = [], parts = new Map<string, MotionPartInfo>(), groups: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  const say = (part: string | null, message: string) => issues.push({ path: "html", ...(part ? { part } : {}), message: part ? `${part}: ${message}` : message });
  const read = (n: HtmlNode, owner: string | null, depth: number): MotionNode | null => {
    if (n.nodeName === "#text" && "value" in n) {
      const value = n.value.replace(/[ \t\n\r\f]+/g, " ");
      if (value.trim()) { const info = owner === null ? undefined : parts.get(owner); if (info) info.text = true; else say(null, `the text "${value.trim().slice(0, 40)}" is in no part; put it in an element with data-part`); }
      return value;
    }
    if (!isEl(n)) return null;
    const near = n.attrs.find((a) => a.name === "data-part")?.value ?? owner;
    if (!TAGS.has(n.tagName)) { say(near, `<${n.tagName}> is not allowed; ${TAG_HELP[n.tagName] ?? "use div, span, p, h1 to h6, ul, ol, li, button, img or video"}`); return null; }
    // The parser mends broken nesting by moving things around; the writer should hear of it instead.
    if (n.tagName !== "img" && n.tagName !== "br" && !n.sourceCodeLocation?.endTag) { say(near, `<${n.tagName}> is not closed, or holds something HTML does not allow in it (a <p> cannot hold a <div>, another <p> or a list); close it, or use a <div>`); return null; }
    if (depth > 40) { say(near, "elements are nested more than 40 deep; flatten the markup"); return null; }
    const el: MotionEl = { tag: n.tagName, attrs: [], children: [] };
    for (const { name, value } of n.attrs) {
      if (name === "data-part" || name === "data-group" || name === "data-slot") {
        const ok = MotionStudioIdSchema.safeParse(value);
        if (!ok.success) { say(null, `${name}="${value.slice(0, 80)}": ${ok.error.issues[0]?.message ?? "not a valid name"}`); continue; }
        el[name === "data-part" ? "part" : name === "data-group" ? "group" : "slot"] = value;
      } else if (ATTR.test(name)) el.attrs.push([name, value.slice(0, 500)]);
      else say(near, attrHelp(name));
    }
    if (el.part !== undefined) {
      if (parts.has(el.part)) say(el.part, "this data-part is used twice; give each element its own name");
      else parts.set(el.part, { el, parent: owner, text: false });
      if (el.group !== undefined) (groups[el.group] ??= []).push(el.part);
    } else if (el.group !== undefined || el.slot !== undefined) say(near, `an element with data-${el.slot === undefined ? "group" : "slot"}="${el.slot ?? el.group}" also needs a data-part`);
    if (isMediaTag(el.tag)) { if (el.slot === undefined) say(near, `<${el.tag}> needs data-slot="…", naming the slot with its media`); if (kids(n).some((c) => isEl(c) || ("value" in c && c.value.trim()))) say(near, `<${el.tag}> must be empty`); return el; }
    const inside = el.part ?? owner;
    for (const child of kids(n)) { const c = read(child, inside, depth + 1); if (c !== null) el.children.push(c); }
    if (el.slot !== undefined) {
      if (el.children.some((c) => typeof c !== "string" || c.trim())) say(near, `leave the element with data-slot="${el.slot}" empty; its words are in the slot`);
      el.children = [];
      const info = el.part === undefined ? undefined : parts.get(el.part);
      if (info) info.text = true;
    }
    return el;
  };
  const nodes = kids(parseFragment(html, { scriptingEnabled: false, sourceCodeLocationInfo: true })).flatMap((n) => read(n, null, 0) ?? []);
  tidy(nodes, false, parts);
  if (parts.size > MOTION_STUDIO_LIMITS.maxParts) say(null, `there are ${parts.size} parts and ${MOTION_STUDIO_LIMITS.maxParts} are allowed; use splits for letters and words`);
  if (parts.size === 0) say(null, "there are no parts; name each element that shows something with data-part");
  if (check && !issues.length) {
    // What a browser would rebuild from our output must be our output. This also catches nesting HTML does not allow.
    const once = writeMotionMarkup(nodes);
    if (html !== once) { const again = readMotionMarkup(once, false); if (again.issues.length || writeMotionMarkup(again.markup.nodes) !== once) say(null, "the markup is not nested the way HTML allows; for example, a <p> cannot hold a <div>"); }
  }
  return { markup: { nodes, parts, groups }, issues };
}

/** Drops the white space that only indents the source, so it can neither shift a layout nor lead a line of text. */
function tidy(nodes: MotionNode[], inText: boolean, parts: MotionMarkup["parts"], edge = true) {
  const keep = nodes.filter((n) => typeof n !== "string" || n.trim() || inText);
  if (edge) {
    const first = keep[0], last = keep[keep.length - 1];
    if (typeof first === "string") keep[0] = first.trimStart();
    if (typeof last === "string") keep[keep.length - 1] = (keep[keep.length - 1] as string).trimEnd();
  }
  nodes.splice(0, nodes.length, ...keep.filter((n) => n !== ""));
  for (const n of nodes) if (typeof n !== "string") tidy(n.children, n.part === undefined ? inText : (parts.get(n.part)?.text ?? false), parts, n.part !== undefined);
}

export function writeMotionMarkup(nodes: readonly MotionNode[]): string {
  return nodes.map((n) => {
    if (typeof n === "string") return escText(n);
    const own: [string, string | undefined][] = [["data-part", n.part], ["data-group", n.group], ["data-slot", n.slot], ...n.attrs];
    const open = `<${n.tag}${own.map(([k, v]) => (v === undefined ? "" : ` ${k}="${escAttr(v)}"`)).join("")}>`;
    return n.tag === "img" || n.tag === "br" ? open : `${open}${writeMotionMarkup(n.children)}</${n.tag}>`;
  }).join("");
}

/** The parts inside a part, itself first, in document order. */
export function partsWithin(el: MotionEl): string[] {
  return [...(el.part === undefined ? [] : [el.part]), ...el.children.flatMap((c) => (typeof c === "string" ? [] : partsWithin(c)))];
}
/** The literal words of an element, line breaks included. */
export const wordsOf = (el: MotionEl): string => el.children.map((c) => (typeof c === "string" ? c : c.tag === "br" ? "\n" : wordsOf(c))).join("");
