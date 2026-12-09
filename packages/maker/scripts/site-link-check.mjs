#!/usr/bin/env node
/**
 * Link check of an exported (or built) site folder (S3a-1 done check 2). Reads every page with parse5 and proves:
 * - with --pages a,b,c: each page's first <header> links to every listed page, and exactly the link to the current
 *   page carries aria-current="page";
 * - at least one in-page `#anchor-…` link exists and has its target (with --pages);
 * - every href resolves: `#x` to an id on the same page, `page.html[#x]` to a file in the folder and an id on it;
 *   mailto:, tel: and http(s) links are external and only counted;
 * - with --warnings <json file> (an array of strings): no removed-link and no missing-target line.
 *
 *   node packages/maker/scripts/site-link-check.mjs <folder> [--pages index,programs,contact] [--warnings w.json]
 *
 * Exits 1 on any failure. Page text is data; nothing in it is run.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "parse5";

const args = process.argv.slice(2);
const folder = args[0];
const flag = (n) => (args.indexOf(n) >= 0 ? args[args.indexOf(n) + 1] : null);
const pages = flag("--pages")?.split(",") ?? null;
const warningsFile = flag("--warnings");
if (!folder || !existsSync(folder)) {
  console.error("usage: site-link-check.mjs <folder> [--pages a,b,c] [--warnings file.json]");
  process.exit(2);
}

const attr = (n, name) => n.attrs?.find((a) => a.name === name)?.value ?? null;
function walk(node, fn, inside = []) {
  if (node.tagName) fn(node, inside);
  const next = node.tagName ? [...inside, node.tagName] : inside;
  for (const c of node.childNodes ?? []) walk(c, fn, next);
  if (node.content) walk(node.content, fn, next);
}

const files = readdirSync(folder).filter((f) => f.endsWith(".html")).sort();
const docs = new Map();
for (const f of files) {
  const doc = parse(readFileSync(join(folder, f), "utf8"));
  const ids = new Map();
  const links = [];
  let header = null;
  walk(doc, (n, inside) => {
    const id = attr(n, "id");
    if (id !== null) ids.set(id, (ids.get(id) ?? 0) + 1);
    if (n.tagName === "header" && !header && !inside.includes("main")) header = n;
    if (n.tagName === "a" && attr(n, "href") !== null) links.push({ href: attr(n, "href"), current: attr(n, "aria-current"), node: n });
  });
  docs.set(f, { ids, links, header });
}

const fail = [];
let total = 0;
let dead = 0;
let external = 0;
let anchorLinks = 0;
for (const [f, d] of docs) {
  for (const [id, n] of d.ids) if (n > 1) fail.push(`${f}: id "${id}" is used ${n} times`);
  for (const { href } of d.links) {
    total++;
    if (/^(mailto:|tel:|https?:)/i.test(href)) {
      external++;
      continue;
    }
    const m = /^([^#]*)(?:#(.*))?$/.exec(href);
    const file = m[1] === "" ? f : m[1];
    const frag = m[2];
    const target = docs.get(file);
    let why = null;
    if (!target) why = existsSync(join(folder, file)) ? null : `no file ${file}`;
    else if (frag !== undefined && !target.ids.has(frag)) why = `no id "${frag}" on ${file}`;
    if (frag?.startsWith("anchor-") && m[1] === "" && !why) anchorLinks++;
    if (why) {
      dead++;
      fail.push(`${f}: dead link ${href} (${why})`);
    }
  }
  if (pages) {
    const page = f.replace(/\.html$/, "");
    if (!d.header) {
      fail.push(`${f}: no shared <header>`);
      continue;
    }
    const inHeader = [];
    walk(d.header, (n) => {
      if (n.tagName === "a" && attr(n, "href") !== null) inHeader.push({ href: attr(n, "href"), current: attr(n, "aria-current") });
    });
    for (const p of pages) if (!inHeader.some((l) => l.href === `${p}.html`)) fail.push(`${f}: header has no link to ${p}.html`);
    const current = inHeader.filter((l) => l.current === "page");
    if (current.length !== 1 || current[0].href !== `${page}.html`) fail.push(`${f}: aria-current="page" on ${JSON.stringify(current.map((l) => l.href))}, expected exactly ["${page}.html"]`);
    const anyCurrent = d.links.filter((l) => l.current !== null && l.current !== "page");
    if (anyCurrent.length) fail.push(`${f}: aria-current with another value`);
  }
}
if (pages) {
  for (const p of pages) if (!docs.has(`${p}.html`)) fail.push(`missing page ${p}.html`);
  if (!anchorLinks) fail.push("no in-page #anchor-… link with a target");
}
if (warningsFile) {
  const warnings = JSON.parse(readFileSync(warningsFile, "utf8"));
  for (const w of warnings) if (/removed links|has no target|no such anchor/i.test(w)) fail.push(`build warning: ${w}`);
}

console.log(`pages: ${files.join(", ")}`);
for (const [f, d] of docs) console.log(`  ${f}: ${d.links.length} links, ${d.ids.size} ids, header ${d.header ? "yes" : "no"}`);
console.log(`links: ${total}, external: ${external}, in-page #anchor- links with a target: ${anchorLinks}, dead: ${dead}`);
if (fail.length) {
  console.log(`FAIL (${fail.length}):`);
  for (const l of fail) console.log(`  ${l}`);
  process.exit(1);
}
console.log("OK: zero dead links");
