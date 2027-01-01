import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { describe, expect, it } from "vitest";
import { expandSiteRows, SITE_SECTION_NODES_MAX, SiteSpecSchema, STASH_ID_PATTERN, type SiteSpec } from "@stash/schema";
import {
  buildSite, compileSiteCss, cssMediaNames, exportSite, htmlProblems, injectPreviewScript, maxStashCounter,
  newPlaceholderHits, pageMediaNames, placeholderHits, popoverProblems, rebuildSiteSection, safeClassTokens, safeHref,
  sanitizeFragment, sectionRange, SELECTION_SCRIPT, SELECTION_SCRIPT_HASH, SITE_PREVIEW_CSP, SiteExportError, specMediaRefs,
} from "../src/site";
import { buildRev, tmpDir } from "./site-browser";
import { SCENE_START_CSS, SCROLL_FONT_CSS } from "../src/site/scroll";

const pages = new Set(["index", "about"]);
let seq = 0;
const opts = (media: (r: { itemId: string; part: string | null }) => string | null = () => "media/a.jpg") => ({ nextId: () => `s0${(seq++).toString(36).padStart(3, "0")}`, pages, media });
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("sanitizeFragment, placeholders & rows/popovers", () => {
  it("keeps allowed tags/attrs, drops scripts/styles/frames/bad media/links/classes, keeps inert forms", () => {
    const r = sanitizeFragment(`<div class="p-8 bg-p1" onclick="x()" style="color:red"><script>alert(1)</script><h1 class="text-6xl">Hi &amp; <b>you</b></h1><iframe src="https://x"></iframe><custom-el><p>kept</p></custom-el><svg><circle/></svg></div>`, opts());
    expect(r.html).not.toMatch(/script|onclick|style=|iframe|svg|custom-el/);
    expect([r.html.includes("<h1"), r.html.includes("Hi &amp; <b"), r.html.includes("<p data-stash-id=")]).toEqual([true, true, true]);
    expect([...r.classes]).toEqual(["p-8", "bg-p1", "text-6xl"]);
    expect(r.warnings.join(" ")).toMatch(/removed <script>/);
    for (const m of r.html.matchAll(/data-stash-id="([^"]+)"/g)) expect(STASH_ID_PATTERN.test(m[1]!)).toBe(true);

    const seen: unknown[] = [];
    const m = sanitizeFragment(`<img src="stash:lib_1#assets[2]" alt="Hero"><img src="https://evil.example/a.png"><img src="javascript:alert(1)"><video src="stash:v1" autoplay loop></video>`, opts((ref) => (seen.push(ref), `media/${ref.itemId}.jpg`)));
    expect(seen).toEqual([{ itemId: "lib_1", part: "assets[2]" }, { itemId: "v1", part: null }]);
    expect(m.html).toContain('src="media/lib_1.jpg"');
    expect(m.html).not.toMatch(/evil|javascript/);
    expect(m.html.match(/<img/g)).toHaveLength(1);
    expect(m.html).toMatch(/<video[^>]* autoplay loop muted>/);

    const l = sanitizeFragment(`<a href="about">A</a><a href="/">H</a><a href="java\tscript:alert(1)">X</a><a href="https://example.com/x">E</a><a href="#top">T</a>`, opts());
    for (const s of ['href="about.html"', 'href="index.html"', 'href="https://example.com/x" rel="noopener noreferrer"', 'href="#top"']) expect(l.html).toContain(s);
    expect(l.html).not.toMatch(/script/i);
    expect(safeClassTokens("p-4 bg-[url(https://x/a.png)] bg-[image-set(a)] text-[//x] font-['Inter']").kept).toEqual(["p-4", "font-['Inter']"]);
    expect([safeHref("data:text/html,x", pages), safeHref("about.html#team", pages), safeHref("missing", pages)]).toEqual([null, "about.html#team", null]);

    const form = sanitizeFragment(`<div role="group" aria-label="Join the list (form preview, not connected)" class="max-w-md space-y-3"><p class="text-sm opacity-80">Form preview: not connected yet.</p><span class="block text-sm font-medium">Email</span><div class="flex h-11 items-center rounded-md border px-3 opacity-70"><span>Your email</span></div><button class="h-11 rounded-md bg-p1 px-5 text-p3">Join the list</button></div>`, opts(() => null));
    expect(form.warnings).toEqual([]);
    expect(form.html).toContain('role="group"');
    expect(form.html).toContain('aria-label="Join the list (form preview, not connected)"');
    expect(form.html).toMatch(/<button[^>]*\stype="button"[^>]*>Join the list<\/button>/);
    expect(form.html).not.toMatch(/<form|<input|mailto:/);
  });

  it("placeholderHits & newPlaceholderHits scan text/alt/title/aria-label, skip script/style/classes, cap at 20x40", () => {
    for (const [html, hits] of [
      ["<h1>[Studio name]</h1>", ["[Studio name]"]], ["<p>Write to [contact@email] today</p>", ["[contact@email]"]],
      ["<p>Hello {{name}}</p>", ["{{name}}"]], ["<p>Lorem ipsum dolor sit amet</p>", ["Lorem ipsum"]], ["<p>LOREM IPSUM</p>", ["LOREM IPSUM"]],
      ["<h2>[Название]</h2>", ["[Название]"]], ['<img src="stash:it_1" alt="[Hero photo]">', ["[Hero photo]"]],
      ['<a href="index" title="[Link title]">Home</a>', ["[Link title]"]], ['<div role="group" aria-label="[Form name]"><p>Ok</p></div>', ["[Form name]"]],
      [`<!doctype html><html><head><title>Site</title><style>[data-sc-act]{x:1}</style></head><body><p>[Brand name]</p><script>const a = "[Not a hit]";</script></body></html>`, ["[Brand name]"]],
    ] as const) expect(placeholderHits(html)).toEqual(hits);
    for (const html of [
      "<p>See note [1] below</p>", '<div class="w-[320px] bg-[#ffffff] grid-cols-[1fr_2fr]"><p>Fine</p></div>',
      "<p>$49 / month</p>", "<p>€12,50</p>", '<a href="#anchor-x">Jump</a>', '<a href="https://example.com/[path]">Link</a>',
      '<img src="stash:it_1#assets[0]" alt="A real photo">', "<p>「東京」の店舗で</p>", "<p>[x]</p>",
      "<script>document.querySelector('[data-sc-act]')</script><style>[data-x]{color:red}</style><p>Ok</p>",
    ]) expect(placeholderHits(html)).toEqual([]);
    const hits = placeholderHits(Array.from({ length: 30 }, (_, i) => `<p>[Placeholder number ${i} ${"x".repeat(35)}]</p>`).join(""));
    expect(hits).toHaveLength(20);
    for (const h of hits) expect(h.length).toBeLessThanOrEqual(40);
    expect(hits[0]!.startsWith("[Placeholder number 0 ")).toBe(true);
    const thirty = Array.from({ length: 30 }, (_, i) => `<p>{{field${i}}}</p>`).join("");
    expect([newPlaceholderHits(thirty, null).count, newPlaceholderHits(thirty, null).samples.length]).toEqual([30, 20]);
    expect(newPlaceholderHits(thirty, thirty)).toEqual({ count: 0, samples: [] });
    const stem = `[${"a".repeat(45)}`;
    expect(newPlaceholderHits(`<p>${stem} new]</p>`, `<p>${stem} old]</p>`)).toEqual({ count: 1, samples: [stem.slice(0, 40)] });
    expect(newPlaceholderHits(`<p>[Old name]</p><p>[Old name]</p>`, `<p>[Old name]</p>`).count).toBe(1);
  });

  it("row expander node count matches sanitizer, links match safeHref, and popoverProblems checks pairs", () => {
    type Node = DefaultTreeAdapterMap["node"];
    const count = (ns: Node[]): number => ns.reduce((n, x) => n + 1 + ("childNodes" in x ? count(x.childNodes as Node[]) : 0), 0);
    const entries = Array.from({ length: 300 }, (_, i) => ({ label: `Entry ${i + 1}`, links: [{ href: "https://example.com/a" }, { href: "about", text: "More" }], ...(i % 2 ? { panel: "Panel text" } : {}) }));
    const x = expandSiteRows({ heading: "List", classes: { item: "p-2", panel: "p-6" }, entries }, { idBase: "Grid", pages: new Set(["about"]), where: "op" });
    expect([x.problems, x.nodes, x.nodes < SITE_SECTION_NODES_MAX]).toEqual([[], count(parseFragment(x.html).childNodes as Node[]), true]);
    const s = sanitizeFragment(x.html, { nextId: () => `t${seq++}`, pages: new Set(["about"]), media: () => null, popover: true });
    expect([s.warnings, s.html.match(/popovertarget="anchor-grid-\d+"/g)?.length, s.html.match(/<a /g)?.length]).toEqual([[], 150, 600]);
    expect(expandSiteRows({ id: "Bad Id", entries: [{ label: " ", links: [{ href: "a" }, { href: "b" }, { href: "c" }] }] }, { idBase: "g", pages: new Set(), where: "operation 3 rows" }).problems).toEqual([
      'operation 3 rows: id "Bad Id" must be 1 to 24 characters of a-z, 0-9 and -, starting with a letter or digit',
      "operation 3 rows: entry 1 label is empty", "operation 3 rows: entry 1 has 3 links; at most 2",
      'operation 3 rows: entry 1 link 1 "a" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL',
      'operation 3 rows: entry 1 link 2 "b" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL',
      'operation 3 rows: entry 1 link 3 "c" is not a page of this site, #anchor-…, mailto:, tel: or an http(s) URL',
    ]);
    const hrefs = ["https://example.com?x=1&y=2", "https://Example.com/home", "/about", "about.html"];
    const rx = expandSiteRows({ entries: hrefs.map((href, i) => ({ label: `E${i}`, links: [{ href }] })) }, { idBase: "g", pages, where: "op" });
    const kept = [...rx.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
    expect([rx.problems, kept, kept.map((h) => safeHref(h, pages))]).toEqual([[], ["https://example.com/?x=1&y=2", "https://example.com/home", "about.html", "about.html"], kept]);

    const pair = `<button popovertarget="anchor-a">Open</button><div popover="auto" id="anchor-a"><p>x</p></div>`;
    expect(popoverProblems(pair, "index")).toEqual([]);
    expect(popoverProblems(`<button popovertarget="anchor-b">Open</button>`, "index")).toEqual(['page "index": a button opens panel "anchor-b", which is missing from this page; add <div popover="auto" id="anchor-b"> or fix the button']);
    expect(popoverProblems(pair + `<h2 id="anchor-a">Twin</h2>`, "index").join("\n")).toMatch(/duplicate id "anchor-a".*\n.*ambiguous: 2 elements/);
    expect(popoverProblems(`<button popovertarget="anchor-c">Open</button><h2 id="anchor-c">x</h2>`, "about")).toEqual(['page "about": a button opens "anchor-c", which is a <h2>, not a panel; use <div popover="auto" id="anchor-c">']);
    expect(popoverProblems(`<div popover="auto"><p>x</p></div>`, "index")).toEqual(['page "index": a popover panel has no id; give it its own id="anchor-…"']);
  });
});

const spec = (over: Partial<SiteSpec> = {}): SiteSpec => SiteSpecSchema.parse({
  title: "North Studio", palette: ["#0e0e0e", "#fdfdfd"], fontItemIds: [],
  pages: [
    { path: "index", title: "Home", sections: [{ name: "Hero", html: `<div class="min-h-[60vh] bg-p1 text-p2 p-12"><h1 class="text-6xl font-display">North</h1><img class="w-full" src="stash:img_1" alt="Work"></div>` }, { name: "Footer", html: `<footer class="p-6"><a href="about">About</a></footer>` }] },
    { path: "about", title: "About", sections: [{ name: "About us", html: `<p class="text-lg md:text-2xl">We make things.</p>` }] },
  ], ...over,
});
async function built(s = spec()) {
  const root = tmpDir(), img = join(root, "src.jpg");
  writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return buildRev(s, { root, resolveMedia: (ref) => (ref.itemId === "img_1" ? { file: img, bytes: 4 } : null) });
}

describe("buildSite, edit, preview, export & keyed sections", () => {
  it("writes HTML, compiled Tailwind, byte-named media, enforces limits/slots/remote CSS and warns on missing media", async () => {
    const a = await built(), b = await built(), index = a.page("index"), css = a.css();
    expect([a.out.pages.map((p) => p.file), readdirSync(a.outDir).sort(), readdirSync(a.mediaDir).length, a.out.sources]).toEqual([["index.html", "about.html"], ["about.html", "index.html", "styles.css"], 1, [{ itemId: "img_1", part: null, role: "media" }]]);
    expect(index).toContain('<link rel="stylesheet" href="styles.css">');
    expect(index).toMatch(/<section data-stash-id="s0000" id="hero" aria-label="Hero">/);
    expect(index).toMatch(/<footer data-stash-id="s0[0-9a-z]{3}" class="p-6">/);
    expect(index).toMatch(/src="media\/m-[0-9a-f]{16}\.jpg"/);
    expect(index).not.toMatch(/<script|style=/);
    expect([css.includes("--color-p1: #0e0e0e"), /\.min-h-\\\[60vh\\\]/.test(css), /md\\:text-2xl/.test(css), b.page("index")]).toEqual([true, true, true, index]);

    const root = tmpDir(), img = join(root, "src.jpg");
    writeFileSync(img, Buffer.alloc(2000, 7));
    const base = { spec: spec(), mediaDir: join(root, "media"), resolveMedia: (ref: { itemId: string }) => (ref.itemId === "img_1" ? { file: img, bytes: 2000 } : null), fonts: [], defaultFont: null };
    await expect(buildSite({ ...base, outDir: join(root, "big"), maxBytes: 1000 })).rejects.toThrow(/larger than/);
    expect(existsSync(join(root, "media")) ? readdirSync(join(root, "media")) : []).toEqual([]);
    await buildSite({ ...base, outDir: join(root, "r1") });
    const first = readdirSync(join(root, "media"));
    writeFileSync(img, Buffer.alloc(2000, 9));
    await buildSite({ ...base, outDir: join(root, "r2") });
    const second = readdirSync(join(root, "media"));
    expect([first.length, second.length]).toEqual([1, 2]);
    expect(readFileSync(join(root, "r2", "index.html"), "utf8")).toContain(`media/${second.find((f) => !first.includes(f))}`);

    const slots: string[] = [];
    const sv = spec({ pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: `<img src="stash:img_1"><video src="stash:img_1" poster="stash:img_1"></video>` }] }] });
    await expect(buildRev(sv, { resolveMedia: (ref, slot) => (slots.push(`${ref.itemId}@${slot}`), { file: img, bytes: 4 }) })).rejects.toThrow(/video source resolved to an image/);
    expect(slots.sort()).toEqual(["img_1@any", "img_1@image"]);

    const sm = spec({ pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: `<img src="stash:nope#cover"><img src="stash:img_1">` }] }] });
    expect(specMediaRefs(sm)).toEqual([{ itemId: "nope", part: "cover" }, { itemId: "img_1", part: null }]);
    expect((await built(sm)).out.warnings.join(" ")).toMatch(/media nope#cover is not available/);
    expect((await built(spec({ pages: [{ path: "work", title: "Work", sections: [{ name: "A", html: "<p>x</p>" }] }] }))).out.pages[0]!.file).toBe("index.html");
    await expect(compileSiteCss(["bg-[url(https://x/a.png)]"], { palette: [], families: [], faces: [], defaultFamily: "Inter Variable" })).rejects.toThrow(/remote/);
  });

  it("preview CSP, exportSite, htmlProblems and rev media references", async () => {
    expect(SELECTION_SCRIPT_HASH).toBe(`sha256-${createHash("sha256").update(SELECTION_SCRIPT).digest("base64")}`);
    for (const s of ['type:"stash-site-key",key:"Escape"', 'type:"stash-site-key",key:"undo"', 'type:"stash-site-key",key:"zoom-exit"', "{passive:false,capture:true}"]) expect(SELECTION_SCRIPT).toContain(s);
    expect(SITE_PREVIEW_CSP).toBe(`default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; media-src 'self'; script-src '${SELECTION_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`);
    expect(injectPreviewScript("<html><body><p>x</p></body></html>")).toBe(`<html><body><p>x</p><script>${SELECTION_SCRIPT}</script></body></html>`);

    const { root, outDir, mediaDir } = await built();
    writeFileSync(join(mediaDir, "unused.png"), "x");
    const exOut = join(root, "export"), ex = exportSite(outDir, mediaDir, exOut);
    expect([ex.files.filter((f) => !f.startsWith("media/")), ex.files.filter((f) => f.startsWith("media/")).length, existsSync(join(exOut, "media", "unused.png"))]).toEqual([["about.html", "index.html", "styles.css"], 1, false]);

    const r2 = tmpDir();
    mkdirSync(join(r2, "media"), { recursive: true });
    writeFileSync(join(r2, "media", "m-1.png"), "png");
    writeFileSync(join(r2, "index.html"), `<html><body><p>see media/missing.png and media/..</p><img src="media/m-1.png" alt=""></body></html>`);
    writeFileSync(join(r2, "styles.css"), "");
    expect(exportSite(r2, join(r2, "media"), join(r2, "out")).files).toEqual(["index.html", "styles.css", "media/m-1.png"]);

    const r3 = tmpDir(), secret = join(tmpDir(), "secret.png");
    writeFileSync(secret, "private");
    mkdirSync(join(r3, "media"), { recursive: true });
    symlinkSync(secret, join(r3, "media", "m-1.png"));
    writeFileSync(join(r3, "index.html"), `<html><body><img src="media/m-1.png" alt=""></body></html>`);
    writeFileSync(join(r3, "styles.css"), "");
    mkdirSync(join(r3, "out"));
    writeFileSync(join(r3, "out", "keep.txt"), "old export");
    expect(() => exportSite(r3, join(r3, "media"), join(r3, "out"))).toThrow(/missing/);
    expect(readFileSync(join(r3, "out", "keep.txt"), "utf8")).toBe("old export");

    expect(htmlProblems(`<img src="https://x/a.png"><script type="module">import "x"</script><link rel="stylesheet" href="https://cdn/x.css">`)).toHaveLength(3);
    for (const bad of [`<svg><use href="https://evil.example/x.svg#a"></use></svg>`, `<svg><image xlink:href="https://evil.example/x.png"></image></svg>`, `<svg><filter><feImage href="https://evil.example/x.png"/></filter></svg>`, `<meta http-equiv="refresh" content="0;url=https://evil.example">`, `<base href="https://evil.example/">`, `<form action="https://evil.example/p"></form>`]) expect(htmlProblems(bad).length, bad).toBeGreaterThan(0);
    expect(htmlProblems(`<svg><use href="#icon"></use></svg><img src="media/m-ab12.jpg">`)).toEqual([]);
    const r4 = tmpDir();
    writeFileSync(join(r4, "index.html"), `<html><body><img src="//cdn.example/a.png"></body></html>`);
    writeFileSync(join(r4, "styles.css"), "");
    expect(() => exportSite(r4, join(r4, "media"), join(r4, "out"))).toThrow(SiteExportError);

    expect([...pageMediaNames(`<img src="media/m-a.png"><video poster="media/m-b.jpg" src="media/m-c.mp4"></video><a href="media/m-d.pdf">d</a><p data-x="media/m-e.png">media/m-f.png src="media/m-g.png"</p><img src="media/m-h.png?x=1"><img alt='src="media/m-i.png"'>`)].sort()).toEqual(["m-a.png", "m-b.jpg", "m-c.mp4", "m-d.pdf"]);
    expect([...cssMediaNames(`@font-face{src:url(media/f-1.woff2) format("woff2"),url("media/f-2.woff2"),url('media/f-3.woff2')}.x{content:"url(media/f-4.woff2"}.y{background:url(media/f-5.woff2x)}`)].sort()).toEqual(["f-1.woff2", "f-2.woff2", "f-3.woff2", "f-5.woff2x"]);
  });

  it("keyed sections: marks roots, rebuilds without touching other edits, refuses missing key and bad popovers", async () => {
    const sSpec = (hero = `<section class="p-8"><h1 class="text-6xl">Old hero</h1></section>`) => SiteSpecSchema.parse({
      title: "Studio", palette: ["#111111", "#f5f5f5"], fontItemIds: [],
      pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: hero }, { key: "about", name: "About", html: `<h2 class="text-3xl">About</h2><p class="mt-4">We make things.</p>` }, { name: "Plain", html: `<footer><p>Footer</p></footer>` }] }],
    });
    const r1 = await buildRev(sSpec()), v1 = r1.page();
    expect(v1).toMatch(/<section data-stash-section="hero" data-stash-id="s0000"/);
    expect(v1).toMatch(/<section data-stash-id="s0002" data-stash-section="about" id="about"/);
    expect(v1).not.toMatch(/data-stash-section="[^"]*"[^>]*>\s*<p>Footer/);
    expect([sectionRange(v1, "hero") !== null, sectionRange(v1, "nope"), maxStashCounter(v1, 0) > 3]).toEqual([true, null, true]);
    expect((await buildRev(sSpec(`<section data-stash-section="about" class="p-8"><h1>Hi</h1></section>`))).page().match(/data-stash-section="about"/g)).toHaveLength(1);

    const v2 = v1.replace("We make things.", "We make websites.");
    const rb = (hero: string, html: string, dir: string) => rebuildSiteSection({ spec: sSpec(hero), key: "hero", current: [{ path: "index", title: "Home", file: "index.html", html }], outDir: join(r1.root, dir), mediaDir: r1.mediaDir, resolveMedia: () => null, fonts: [], defaultFont: null });
    const out = await rb(`<section class="py-24 bg-p1"><h1 class="text-7xl tracking-tight">New hero</h1><p class="text-xl">Sub</p></section>`, v2, "r2");
    const v3 = readFileSync(join(r1.root, "r2", "index.html"), "utf8"), bRange = sectionRange(v2, "hero")!, aRange = sectionRange(v3, "hero")!;
    expect([v3.slice(0, aRange.start), v3.slice(aRange.end), v3.includes("We make websites."), v3.includes("New hero"), v3.includes("Old hero")]).toEqual([v2.slice(0, bRange.start), v2.slice(bRange.end), true, true, false]);
    const ids = [...v3.matchAll(/data-stash-id="([^"]+)"/g)].map((m) => m[1]);
    expect([new Set(ids).size, out.pages.map((p) => p.file)]).toEqual([ids.length, ["index.html"]]);
    expect(readFileSync(join(r1.root, "r2", "styles.css"), "utf8")).toMatch(/tracking-tight[\s\S]*text-3xl|text-3xl[\s\S]*tracking-tight/);
    await expect(rb(`<section></section>`, v1.replace(/ data-stash-section="hero"/, ""), "r-nokey")).rejects.toThrow(/not on this version/);
    await expect(rb(`<button popovertarget="anchor-gone">Open</button>`, v1, "r-badpop")).rejects.toThrow(/anchor-gone.*missing/);
    await rb(`<button popovertarget="anchor-p">Open</button><div popover="auto" id="anchor-p"><p>In</p></div>`, v1, "r-okpop");
    expect(readFileSync(join(r1.root, "r-okpop", "index.html"), "utf8")).toMatch(/<button [^>]*popovertarget="anchor-p"/);
    expect(readFileSync(join(r1.root, "r-okpop", "styles.css"), "utf8")).toContain("position-area");
  });

  const GOLDEN: Record<"static" | "scroll", Record<string, string>> = {
    static: { "about.html": "62e5f141732a5c7746170160813b2d1441d7d99b8213d16ce83f5e6f70858670", "index.html": "d12d1b1b376358a3daef262db008c2a6fd6b3ef0129156a283a4df1c9a918287", "rebuild-about.html": "87d6b6098b170e001c64099447b35022bb04c56888c5922e75117c60f2ae712b", "rebuild-index.html": "d12d1b1b376358a3daef262db008c2a6fd6b3ef0129156a283a4df1c9a918287", "rebuild-styles.css": "0b2b581ae73734699e9a22ea4b1fe063bcc9ca21d0ce475c8826e6cfb41f6d80", "styles.css": "30ae937b5d4ea87323197a4bf6fb648fa5c9aac777d10e967b10fc24d4768e2f" },
    scroll: { "about.html": "ed65f5b832f0c3a830edbbdb794cad8acfe8d6dc04d8ce497633d9f1cef6582b", "index.html": "d4dd6c41a66546fd9cd5effaa2f5bf7aac651aefb73ee0c1bed959a0dbab06cf", "rebuild-about.html": "8064b87d91a04b50a3099bc181503b2ba1616c25263637ec7c629bb57b2a42ba", "rebuild-index.html": "d4dd6c41a66546fd9cd5effaa2f5bf7aac651aefb73ee0c1bed959a0dbab06cf", "rebuild-styles.css": "f092aef5c0127eb5597d3407e5f1ff4e14f613d5ddd7555b8c8f1193d907228c", "styles.css": "bdbcc4cd9403872acb0afcd25c257696551796a0924539a94c6b4a6427976912" },
  };
  it.each(["static", "scroll"] as const)("legacy spec builds byte-identically (%s)", async (mode) => {
    const legacy = SiteSpecSchema.parse({
      title: "Legacy Studio", mode, palette: ["#101010", "#fafafa", "#c84b31"], fontItemIds: [],
      pages: [
        { path: "index", title: "Home", sections: [
          { key: "hero", name: "Hero", html: `<section class="p-[4cqw] bg-p1 text-p2"><h1 class="text-6xl">Legacy</h1><img src="stash:img_1" class="w-full"><a href="about">About us</a> <a href="#work">Work</a></section>` },
          { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><ul class="grid grid-cols-2"><li>One</li><li>Two</li></ul><a href="/about#team">Team</a>` },
          ...(mode === "scroll" ? [{ name: "Act", html: `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage"><p data-sc-kinetic="lines" data-sc-cue="0.3">Slow words</p></div></section>` }] : []),
          { name: "Footer", html: `<footer class="py-8"><p>Made here</p><a href="mailto:hi@example.com">Mail</a></footer>` },
        ] },
        { path: "about", title: "About", sections: [
          { key: "team", name: "Team", html: `<p class="max-w-[40ch]">We make things.</p><script>alert(1)</script><a href="index">Home</a>` },
          { name: "Work", html: `<p>Same name as a home section.</p>` },
          { name: "Work", html: `<p id="team-intro" class="mt-4">Same name twice on one page; an id that is dropped.</p><a href="about">This page</a> <a href="./about.html#work">Own anchor</a>` },
        ] },
      ],
    });
    const root = tmpDir(), img = join(root, "img.jpg");
    writeFileSync(img, "fake-jpeg-bytes");
    const b = await buildRev(legacy, { root, dir: "out", resolveMedia: (ref) => (ref.itemId === "img_1" ? { file: img, bytes: 15 } : null) });
    const files: Record<string, string> = {};
    for (const f of readdirSync(b.outDir).sort()) if (f.endsWith(".html") || f === "styles.css") files[f] = readFileSync(join(b.outDir, f), "utf8");
    const next: SiteSpec = { ...legacy, pages: legacy.pages.map((p) => ({ ...p, sections: p.sections.map((s) => (s.key === "team" ? { ...s, html: `<section class="py-12"><h2 class="text-4xl">New team</h2><a href="index#work">Work</a></section>` } : s)) })) };
    await rebuildSiteSection({ spec: next, key: "team", current: b.current, outDir: join(root, "rebuilt"), mediaDir: b.mediaDir, resolveMedia: () => null, fonts: [], defaultFont: null });
    for (const f of readdirSync(join(root, "rebuilt")).sort()) if (f.endsWith(".html") || f === "styles.css") files[`rebuild-${f}`] = readFileSync(join(root, "rebuilt", f), "utf8");
    // The scene start and font rules came later; without them the bytes are the ones that older sites hold (cssMatchesBase).
    for (const f of ["styles.css", "rebuild-styles.css"]) for (const rule of [SCENE_START_CSS, SCROLL_FONT_CSS]) expect(files[f]!.includes(rule)).toBe(mode === "scroll");
    expect(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v.replace(SCROLL_FONT_CSS, "").replace(SCENE_START_CSS, ""))]))).toEqual(GOLDEN[mode]);
  });
});
