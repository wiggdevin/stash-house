/** W5-E5: the row form's node count is the sanitizer's, and the page-level popover check names each problem. */
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { describe, expect, it } from "vitest";
import { expandSiteRows, SITE_SECTION_NODES_MAX } from "@stash/schema";
import { popoverProblems, safeHref, sanitizeFragment } from "../src/site";

type Node = DefaultTreeAdapterMap["node"];
const count = (nodes: Node[]): number => nodes.reduce((n, x) => n + 1 + ("childNodes" in x ? count(x.childNodes as Node[]) : 0), 0);
const entries = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ label: `Entry ${i + 1}`, links: [{ href: "https://example.com/a" }, { href: "about", text: "More" }], ...(i % 2 ? { panel: "Panel text" } : {}) }));

describe("W5-E5 row form expander", () => {
  it("counts parsed nodes exactly as the sanitizer walks them, and the sanitizer keeps the whole section", () => {
    const x = expandSiteRows({ heading: "List", classes: { item: "p-2", panel: "p-6" }, entries: entries(300) }, { idBase: "Grid", pages: new Set(["about"]), where: "op" });
    expect(x.problems).toEqual([]);
    expect(x.nodes).toBe(count(parseFragment(x.html).childNodes as Node[]));
    expect(x.nodes).toBeLessThan(SITE_SECTION_NODES_MAX);
    let n = 0;
    const s = sanitizeFragment(x.html, { nextId: () => `t${n++}`, pages: new Set(["about"]), media: () => null, popover: true });
    expect(s.warnings).toEqual([]);
    expect(s.html.match(/popovertarget="anchor-grid-\d+"/g)).toHaveLength(150);
    expect(s.html.match(/<a /g)).toHaveLength(600);
  });

  it("lists every problem with its number", () => {
    const x = expandSiteRows({ id: "Bad Id", entries: [{ label: " ", links: [{ href: "a" }, { href: "b" }, { href: "c" }] }] }, { idBase: "g", pages: new Set(), where: "operation 3 rows" });
    expect(x.problems).toEqual([
      'operation 3 rows: id "Bad Id" must be 1 to 24 characters of a-z, 0-9 and -, starting with a letter or digit',
      "operation 3 rows: entry 1 label is empty",
      "operation 3 rows: entry 1 has 3 links; at most 2",
      'operation 3 rows: entry 1 link 1 "a" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL',
      'operation 3 rows: entry 1 link 2 "b" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL',
      'operation 3 rows: entry 1 link 3 "c" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL',
    ]);
  });
});

describe("W5-E5 fix 5: row links take the hand-written HTML link rule", () => {
  it("accepts and normalises what safeHref accepts", () => {
    const pages = new Set(["index", "about"]);
    const hrefs = ["https://example.com?x=1&y=2", "https://Example.com/home", "/about", "about.html"];
    const x = expandSiteRows({ entries: hrefs.map((href, i) => ({ label: `E${i}`, links: [{ href }] })) }, { idBase: "g", pages, where: "op" });
    expect(x.problems).toEqual([]);
    const kept = [...x.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
    expect(kept).toEqual(["https://example.com/?x=1&y=2", "https://example.com/home", "about.html", "about.html"]);
    expect(kept.map((h) => safeHref(h, pages))).toEqual(kept);
  });
});

describe("W5-E5 popoverProblems", () => {
  it("passes a matched pair and names a missing, duplicate, ambiguous or non-panel target", () => {
    const pair = `<button popovertarget="anchor-a">Open</button><div popover="auto" id="anchor-a"><p>x</p></div>`;
    expect(popoverProblems(pair, "index")).toEqual([]);
    expect(popoverProblems(`<button popovertarget="anchor-b">Open</button>`, "index")).toEqual([
      'page "index": a button opens panel "anchor-b", which is missing from this page; add <div popover="auto" id="anchor-b"> or fix the button',
    ]);
    expect(popoverProblems(pair + `<h2 id="anchor-a">Twin</h2>`, "index").join("\n")).toMatch(/duplicate id "anchor-a".*\n.*ambiguous: 2 elements/);
    expect(popoverProblems(`<button popovertarget="anchor-c">Open</button><h2 id="anchor-c">x</h2>`, "about")).toEqual([
      'page "about": a button opens "anchor-c", which is a <h2>, not a panel; use <div popover="auto" id="anchor-c">',
    ]);
    expect(popoverProblems(`<div popover="auto"><p>x</p></div>`, "index")).toEqual(['page "index": a popover panel has no id; give it its own id="anchor-…"']);
  });
});
