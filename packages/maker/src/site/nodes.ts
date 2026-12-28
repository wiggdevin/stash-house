// Reading and escaping parsed HTML. No Node imports, so code that also runs in the browser can use it.
import type { DefaultTreeAdapterMap } from "parse5";

export type HtmlNode = DefaultTreeAdapterMap["node"];
export type HtmlElement = DefaultTreeAdapterMap["element"];
export const isEl = (n: HtmlNode): n is HtmlElement => "tagName" in n;
export const kids = (n: HtmlNode): HtmlNode[] => ("childNodes" in n ? (n.childNodes as HtmlNode[]) : []);
export const attrVal = (el: HtmlElement, name: string): string | undefined => el.attrs.find((a) => a.name === name)?.value;
export const escText = (s: string): string => s.replace(/[&<>]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"));
export const escAttr = (s: string): string => s.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));

export function elementsInOrder(root: HtmlNode, includeTemplates = false): HtmlElement[] {
  const out: HtmlElement[] = [], stack: HtmlNode[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (isEl(n)) out.push(n);
    const ch = isEl(n) && n.tagName === "template" && !includeTemplates ? [] : kids(n);
    if (includeTemplates && "content" in n && n.content) stack.push(n.content as HtmlNode);
    for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]!);
  }
  return out;
}
