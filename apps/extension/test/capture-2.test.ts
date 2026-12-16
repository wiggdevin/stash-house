// Saver capture 2 (docs/plans/2026-12-09-saver-capture-2-brief.md): "Stash" wording, small items, media under
// overlays, background images, SVG, best source, the real source link, "Scan more", cross-origin access and the
// typeface of the hover button. Scan functions run as Chrome runs them: rebuilt from their source text with only page
// globals. Worker tests bundle the real sw.ts and drive its own listeners with a fake chrome and fetch.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import * as api from "../src/api.ts";
import * as hoverLogic from "../src/hover-logic.ts";
import * as scan from "../src/scan.ts";

const H = hoverLogic as any;
const S = scan as any;
const here = fileURLToPath(new URL(".", import.meta.url));
const src = (p: string) => readFileSync(join(here, "..", p), "utf8");
const PAGE = "https://page.example/gallery";
const SERVER = "http://127.0.0.1:5640";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

// --- A small structural DOM (no jsdom in this package).
class El {
  static base = PAGE;
  tagName: string;
  parentElement: El | null = null;
  children: El[] = [];
  shadowRoot: El | null = null;
  attrs: Record<string, string>;
  props: Record<string, unknown> = {};
  style: Record<string, string> = {};
  rect = { left: 0, top: 0, width: 0, height: 0 };
  localName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  nodeType = 1;
  constructor(tag: string, attrs: Record<string, string> = {}, kids: El[] = []) {
    this.localName = tag;
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    for (const k of kids) (k.parentElement = this), this.children.push(k);
  }
  getAttribute(n: string) {
    return this.attrs[n] ?? null;
  }
  /** As the DOM's NamedNodeMap: xlink:, xml: and xmlns attributes carry their namespace. */
  get attributes() {
    const nsOf = (n: string) =>
      n.startsWith("xlink:") ? "http://www.w3.org/1999/xlink" : n.startsWith("xml:") ? "http://www.w3.org/XML/1998/namespace" : n === "xmlns" || n.startsWith("xmlns:") ? "http://www.w3.org/2000/xmlns/" : null;
    return Object.entries(this.attrs).map(([name, value]) => ({ name, value, localName: name.includes(":") ? name.slice(name.indexOf(":") + 1) : name, namespaceURI: nsOf(name) }));
  }
  getBoundingClientRect() {
    const r = this.rect;
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height };
  }
  querySelectorAll(sel: string): El[] {
    const out: El[] = [];
    const names = sel.split(",").map((s) => s.trim().toUpperCase());
    const walk = (n: El) => n.children.forEach((c) => ((sel === "*" || names.includes(c.tagName)) && out.push(c), walk(c)));
    walk(this);
    return out;
  }
  closest(sel: string): El | null {
    const names = sel.split(",").map((s) => s.trim().replace(/\[.*\]$/, "").toUpperCase());
    for (let n: El | null = this; n; n = n.parentElement) if (names.includes(n.tagName) && (!sel.includes("[href]") || n.attrs.href !== undefined)) return n;
    return null;
  }
  get href() {
    return this.attrs.href === undefined ? "" : new URL(this.attrs.href, El.base).href;
  }
  get src() {
    return this.attrs.src === undefined ? "" : new URL(this.attrs.src, El.base).href;
  }
  get srcset() {
    return this.attrs.srcset ?? "";
  }
  get media() {
    return this.attrs.media ?? "";
  }
  get type() {
    return this.attrs.type ?? "";
  }
  get alt() {
    return this.attrs.alt ?? "";
  }
  get currentSrc() {
    return (this.props.currentSrc as string) ?? this.src;
  }
  get naturalWidth() {
    return (this.props.naturalWidth as number) ?? 0;
  }
  get naturalHeight() {
    return (this.props.naturalHeight as number) ?? 0;
  }
  get width() {
    return this.rect.width;
  }
  get height() {
    return this.rect.height;
  }
  get outerHTML() {
    return `<${this.tagName.toLowerCase()} ${Object.entries(this.attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}>${this.children.map((c) => c.outerHTML).join("")}</${this.tagName.toLowerCase()}>`;
  }
}
const sized = <T extends El>(e: T, w: number, h: number, left = 0, top = 0) => ((e.rect = { left, top, width: w, height: h }), e);
const img = (src: string, w: number, h: number, attrs: Record<string, string> = {}) => {
  const i = sized(new El("img", { src, ...attrs }), w, h);
  i.props.naturalWidth = w * 2;
  i.props.naturalHeight = h * 2;
  return i;
};

/** Run a self-contained page function from its source text with only the page globals it may use. */
function inPage<T>(fn: (...a: any[]) => T, body: El, args: unknown[] = [], extra: { matchMedia?: (q: string) => { matches: boolean }; DOMParser?: unknown } = {}): T {
  El.base = PAGE;
  const html = new El("html", {}, [body]);
  const document = {
    title: "Gallery",
    images: html.querySelectorAll("img"),
    baseURI: PAGE,
    documentElement: html,
    body,
    querySelectorAll: (s: string) => html.querySelectorAll(s),
    querySelector: () => null,
    getElementById: (id: string) => html.querySelectorAll("*").find((e) => e.attrs.id === id) ?? null,
  };
  const getComputedStyle = (e: El) => ({ backgroundImage: e.style.backgroundImage ?? "none", getPropertyValue: (p: string) => e.style[p] ?? "" });
  const matchMedia = extra.matchMedia ?? ((q: string) => ({ matches: q === "" || q === "(min-width: 600px)" }));
  const f = new Function("document", "location", "getComputedStyle", "matchMedia", "innerWidth", "innerHeight", "DOMParser", "args", `return (${fn.toString()})(...args);`);
  return f(document, { href: PAGE }, getComputedStyle, matchMedia, 1280, 800, extra.DOMParser, args) as T;
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Wording: no user-visible "Save" left in the built extension.
const ALLOWED = new Set(["save", "save-image", "save-video", "save-link", "hover-save", "hover-save-svg", "#save", "/api/ext/saves", "saves", "save-id", "x-stash-client-save-id", "/api/ext/saves/recent?limit=${limit}", "/api/ext/saves/${itemId}/cover"]);
/** String literals and template parts of a bundle (esbuild drops comments). */
function literals(code: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  for (const m of code.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}
test("wording: no user-visible Save / Saving / Saved / saves in the built hover, panel, worker, panel.html or manifest", async () => {
  const out = await build({
    entryPoints: { sw: join(here, "../src/sw.ts"), panel: join(here, "../src/panel/panel.ts"), hover: join(here, "../src/hover.ts") },
    bundle: true,
    format: "iife",
    write: false,
    outdir: join(tmpdir(), "saver-wording"),
    target: "chrome121",
    legalComments: "none",
    logLevel: "silent",
  });
  const word = /\bsav(e|es|ed|ing)\b/i;
  const bad: string[] = [];
  for (const f of out.outputFiles) for (const s of literals(f.text)) if (word.test(s) && !ALLOWED.has(s)) bad.push(s.slice(0, 80));
  const manifest = JSON.parse(src("manifest.json"));
  for (const s of [manifest.description, manifest.action.default_title, ...Object.values(manifest.commands).map((c: any) => c.description), src("src/panel/panel.html")]) if (word.test(s)) bad.push(String(s).slice(0, 80));
  assert.deepEqual(bad, []);
  assert.match(manifest.description, /Stash images, videos and pages/);
  assert.equal(manifest.name, "Stash House Saver", "the product name stays");
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. 48 px rule and the compact button.
test("48 px rule: media of 48 px or more on its shorter side qualifies; under 48 px nothing shows", () => {
  assert.equal(hoverLogic.HOVER_MIN, 48);
  assert.equal(hoverLogic.eligible({ left: 0, top: 0, width: 48, height: 48 }, 1280, 800), true);
  assert.equal(hoverLogic.eligible({ left: 0, top: 0, width: 400, height: 47 }, 1280, 800), false, "an avatar or icon strip");
  assert.equal(hoverLogic.eligible({ left: 0, top: 0, width: 235, height: 132 }, 1280, 800), true, "a logosystem.co tile");
});
test("compact button: the icon and the word scaled (mockup C5 'compact'), 24 px high, under 160 px on a side; never covers more than a third of the tile", async () => {
  assert.equal(H.HOVER_COMPACT, 24);
  assert.equal(H.COMPACT_WORD_SCALE, 0.82);
  const W = H.compactWidth(40);
  assert.equal(W, Math.ceil(8 + 11 + 4 + 40 * 0.82 + 9));
  assert.equal(H.isCompact({ left: 0, top: 0, width: 235, height: 132 }), true);
  assert.equal(H.isCompact({ left: 0, top: 0, width: 160, height: 160 }), false);
  // The built hover script keeps the word in the compact form: only the error sentence is hidden there.
  const hover = readFileSync(new URL("../src/hover.ts", import.meta.url), "utf8");
  assert.doesNotMatch(hover, /data-compact\] \.word[^{]*\{[^}]*display: none/);
  assert.match(hover, /data-compact\] \.word \{ height:/);
  // Room inside: placed inside the top-left corner.
  const inside = H.placeCompact({ left: 100, top: 100, width: 235, height: 132 }, 1280, 800, W)!;
  assert.equal(inside.outside, false);
  assert.ok(inside.x >= 100 && inside.y >= 100);
  // A 48 × 48 tile: the button inside would cover more than a third of it, so it sits just outside the top-left corner.
  const out = H.placeCompact({ left: 300, top: 300, width: 48, height: 48 }, 1280, 800, W)!;
  assert.equal(out.outside, true);
  assert.ok(out.x < 300 && out.y < 300, `at ${out.x},${out.y}`);
  const cov = (r: { left: number; top: number; width: number; height: number }, p: { x: number; y: number }) =>
    Math.max(0, Math.min(p.x + W, r.left + r.width) - Math.max(p.x, r.left)) * Math.max(0, Math.min(p.y + 24, r.top + r.height) - Math.max(p.y, r.top));
  assert.ok(cov({ left: 300, top: 300, width: 48, height: 48 }, out) <= (48 * 48) / 3, "covers at most a third");
  for (const r of [{ left: 60, top: 60, width: 48, height: 52 }, { left: 0, top: 0, width: 90, height: 60 }, { left: 1200, top: 760, width: 80, height: 50 }, { left: 40, top: 40, width: 150, height: 100 }]) {
    const p = H.placeCompact(r, 1280, 800, W)!;
    assert.ok(cov(r, p) <= (r.width * r.height) / 3 + 0.5, `${JSON.stringify(r)} covered ${cov(r, p)}`);
    assert.ok(p.x >= 0 && p.y >= 0 && p.x + W <= 1280 && p.y + 24 <= 800, "on screen");
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Media under an overlay (hover and right-click).
test("overlay: an image under a link overlay, a caption or a pointer-events:none layer is found through the stack", () => {
  const pic = sized(img("https://cdn.example.com/logo.png", 235, 132), 235, 132, 10, 10);
  const figure = sized(new El("figure", {}, [pic]), 235, 132, 10, 10);
  const overlay = sized(new El("div", { class: "overlay" }), 235, 132, 10, 10);
  const describe = (e: El) => ({ opaque: e.style.opaque === "1", tag: e.tagName });
  // elementsFromPoint order: topmost first. The img itself is not in the stack (pointer-events: none).
  const got = H.mediaUnder([overlay, figure], { x: 50, y: 50 }, describe);
  assert.equal(got, pic);
  const top = H.mediaUnder([pic, figure], { x: 50, y: 50 }, describe);
  assert.equal(top, pic, "an image on top is itself");
  const card = sized(new El("div"), 400, 400, 0, 0);
  card.style.opaque = "1";
  assert.equal(H.mediaUnder([card, figure], { x: 50, y: 50 }, describe), null, "an opaque card over the gallery hides it");
  const two = sized(new El("div", {}, [sized(img("https://a.example/1.png", 60, 60), 60, 60, 0, 0), sized(img("https://a.example/2.png", 60, 60), 60, 60, 0, 0)]), 60, 60);
  assert.equal(H.mediaUnder([two], { x: 30, y: 30 }, describe), null, "two images at the point: none is guessed");
});

test("fix W3: a candidate that is not shown (display none, visibility hidden, opacity 0, empty box) is skipped", () => {
  assert.equal(typeof H.isShown, "function", "hover-logic exports isShown");
  const box = { width: 40, height: 40 };
  assert.equal(H.isShown({ display: "block", visibility: "visible", opacity: "1" }, box), true);
  assert.equal(H.isShown({ display: "none", visibility: "visible", opacity: "1" }, box), false, "display: none");
  assert.equal(H.isShown({ display: "block", visibility: "hidden", opacity: "1" }, box), false, "visibility: hidden");
  assert.equal(H.isShown({ display: "block", visibility: "collapse", opacity: "1" }, box), false, "visibility: collapse");
  assert.equal(H.isShown({ display: "block", visibility: "visible", opacity: "0" }, box), false, "opacity 0");
  assert.equal(H.isShown({ display: "block", visibility: "visible", opacity: "1" }, { width: 0, height: 40 }), false, "empty box");
  const describe = (e: El) => ({ opaque: false, shown: e.style.hidden !== "1" });
  // A wrapper holds the painted image and an invisible one over the same bounds: the invisible one is not counted.
  const pic = sized(img("https://cdn.example.com/a.png", 100, 100), 100, 100, 0, 0);
  const ghost = sized(img("https://cdn.example.com/ghost.png", 100, 100), 100, 100, 0, 0);
  ghost.style.hidden = "1";
  const tile = sized(new El("div", {}, [pic, ghost]), 100, 100, 0, 0);
  const overlay = sized(new El("div"), 100, 100, 0, 0);
  assert.equal(H.mediaUnder([overlay, tile], { x: 50, y: 50 }, describe), pic, "the hidden image is skipped");
  // A hidden image on top of the stack is not returned; the shown one below is.
  assert.equal(H.mediaUnder([ghost, tile], { x: 50, y: 50 }, describe), pic, "a hidden image in the stack is passed over");
  // Only a hidden image under the point: nothing.
  const lone = sized(new El("div", {}, [ghost]), 100, 100, 0, 0);
  assert.equal(H.mediaUnder([overlay, lone], { x: 50, y: 50 }, describe), null, "only a hidden image: none");
});

test("fix W3: two candidates at the same depth give none; a single shallowest one is picked", () => {
  const describe = (e: El) => ({ opaque: false, shown: true });
  const a = sized(img("https://a.example/1.png", 60, 60), 60, 60, 0, 0);
  const badge = sized(img("https://a.example/badge.png", 60, 60), 60, 60, 0, 0);
  const tile = sized(new El("div", {}, [a, sized(new El("span", {}, [badge]), 60, 60, 0, 0)]), 60, 60, 0, 0);
  assert.equal(H.mediaUnder([tile], { x: 30, y: 30 }, describe), a, "the shallowest candidate wins over a deeper one");
  const b = sized(img("https://a.example/2.png", 60, 60), 60, 60, 0, 0);
  const c = sized(img("https://a.example/3.png", 60, 60), 60, 60, 0, 0);
  const pair = sized(new El("div", {}, [sized(new El("span", {}, [b]), 60, 60, 0, 0), sized(new El("span", {}, [c]), 60, 60, 0, 0)]), 60, 60, 0, 0);
  assert.equal(H.mediaUnder([pair], { x: 30, y: 30 }, describe), null, "two at the same depth: none");
});

test("fix W3: the hover script re-resolves the target on pointermove, once per animation frame, and checks the direct target is shown", () => {
  const hover = readFileSync(new URL("../src/hover.ts", import.meta.url), "utf8");
  assert.match(hover, /document\.addEventListener\("pointermove", onMove, opts\)/, "listens for pointermove");
  assert.match(hover, /document\.removeEventListener\("pointermove", onMove, opts\)/, "teardown removes it");
  assert.match(hover, /const onMove = [\s\S]*?requestAnimationFrame\(/, "onMove is throttled to one per animation frame");
  assert.match(hover, /cancelAnimationFrame\(/, "teardown cancels a pending frame");
  assert.match(hover, /const mediaOf = [^\n]*shownEl\(/, "the direct image target is checked for being shown");
  assert.match(hover, /shown: shownEl\(el\)/, "stack candidates are checked for being shown");
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. CSS background-image.
test("background: an http(s) url() on an element of eligible size is an image candidate; body, gradients and small ones are not", () => {
  assert.equal(H.bgUrl('url("https://cdn.example.com/hero.jpg"), linear-gradient(red, blue)'), "https://cdn.example.com/hero.jpg");
  assert.equal(H.bgUrl("linear-gradient(red, blue)"), null);
  assert.equal(H.bgUrl('url("data:image/png;base64,AAAA")'), null);
  const tile = sized(new El("div"), 300, 200);
  tile.style.backgroundImage = 'url("https://cdn.example.com/tile.jpg")';
  const icon = sized(new El("i"), 24, 24);
  icon.style.backgroundImage = 'url("https://cdn.example.com/icon.png")';
  const body = new El("body", {}, [tile, icon]);
  body.style.backgroundImage = 'url("https://cdn.example.com/page-bg.jpg")';
  const r = inPage(scan.scanPage, body);
  assert.deepEqual(r.items.map((c) => c.url), ["https://cdn.example.com/tile.jpg"]);
  assert.equal(r.items[0]!.kind, "image");
});
test("audit2: a CSS background candidate carries no size (0 × 0): the element box is not the file's size", () => {
  const hero = sized(new El("div"), 1440, 600);
  hero.style.backgroundImage = 'url("https://cdn.example.com/photo.jpg")';
  const r = inPage(scan.scanPage, new El("body", {}, [hero]));
  assert.equal(r.items[0]!.url, "https://cdn.example.com/photo.jpg");
  assert.deepEqual([r.items[0]!.w, r.items[0]!.h], [0, 0]);
});

// ---------------------------------------------------------------------------------------------------------------------
// 5. SVG: the server takes no SVG (sniffUpload), so the Saver sends a PNG; a scripted SVG is refused.
test("svg: scripts, foreignObject, event handlers and external references are refused; a plain logo passes", () => {
  const ok = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"/></defs><path fill="url(#g)" d="M0 0h10v10z"/><use href="#g"/></svg>';
  assert.equal(H.svgRefusal(ok), null);
  for (const bad of [
    '<svg><script>alert(1)</script></svg>',
    '<svg><foreignObject><div/></foreignObject></svg>',
    '<svg><image href="https://evil.example/x.png"/></svg>',
    '<svg><use xlink:href="sprite.svg#a"/></svg>',
    '<svg><rect style="fill:url(https://evil.example/f)"/></svg>',
    '<svg onload="alert(1)"><rect/></svg>',
    '<svg><style>@import "https://evil.example/a.css";</style></svg>',
  ])
    assert.ok(H.svgRefusal(bad), `refused: ${bad}`);
  assert.deepEqual(H.rasterSize(100, 40), { w: 400, h: 160 }, "4x its drawn size");
  assert.deepEqual(H.rasterSize(1000, 500), { w: 2048, h: 1024 }, "capped at 2048 px");
});
test("svg: inline <svg> of eligible size is listed (keyed by its place and content), nested and tiny ones are not", () => {
  const logo = sized(new El("svg", { viewBox: "0 0 100 40" }, [new El("path", { d: "M0 0h1" })]), 200, 80);
  const inner = sized(new El("svg"), 100, 100);
  const outer = sized(new El("svg", {}, [inner]), 120, 120);
  const icon = sized(new El("svg"), 16, 16);
  const a = new El("a", { href: "/logo/acme" }, [logo]);
  const r = inPage(scan.scanPage, new El("body", {}, [a, outer, icon]));
  const svgs = r.items.filter((c: any) => c.svg);
  assert.equal(svgs.length, 2);
  assert.equal((svgs[0] as any).svg.index, 0);
  assert.equal((svgs[1] as any).svg.index, 1, "the nested svg is part of its outer svg");
  assert.equal(svgs[0]!.link, "https://page.example/logo/acme");
  assert.match(svgs[0]!.url, /^inline-svg:0:/);
});

// ---------------------------------------------------------------------------------------------------------------------
// 6. Best source and 7. _next/image.
test("best source: the largest srcset or <picture> candidate, not currentSrc", () => {
  const base = "https://page.example/";
  assert.equal(H.largestSrc(["a.jpg 320w, b.jpg 1280w, c.jpg 640w"], base, 300), "https://page.example/b.jpg");
  assert.equal(H.largestSrc(["a.jpg, b.jpg 2x, c.jpg 3x"], base, 300), "https://page.example/c.jpg");
  assert.equal(H.largestSrc(["https://img.example/w_100,h_100/a.jpg 100w, https://img.example/w_900,h_900/a.jpg 900w"], base, 300), "https://img.example/w_900,h_900/a.jpg", "commas inside an address");
  assert.equal(H.largestSrc([""], base, 300), null);
  const pic = new El("picture", {}, [
    new El("source", { srcset: "/huge-portrait.jpg 4000w", media: "(max-width: 400px)" }),
    new El("source", { srcset: "/wide-1600.webp 1600w, /wide-800.webp 800w", media: "(min-width: 600px)" }),
    img("/small.jpg", 300, 200, { srcset: "/small.jpg 300w, /mid.jpg 900w" }),
  ]);
  const r = inPage(scan.scanPage, new El("body", {}, [pic]));
  assert.equal(r.items[0]!.url, "https://page.example/small.jpg", "the row key stays the shown file");
  assert.equal(r.items[0]!.best, "https://page.example/wide-1600.webp", "a <source> whose media does not match is skipped");
});
test("_next/image: unwrapped to its inner address only when that address passes the Saver's policy", () => {
  const allowed = (u: string) => !/127\.0\.0\.1|localhost/.test(u);
  assert.equal(H.unwrapNext("https://page.example/_next/image?url=%2Fuploads%2Fa.png&w=640&q=75", allowed), "https://page.example/uploads/a.png");
  assert.equal(H.unwrapNext("https://page.example/_next/image?url=https%3A%2F%2Fcdn.example.com%2Fa.png&w=64&q=75", allowed), "https://cdn.example.com/a.png");
  assert.equal(H.unwrapNext("https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64", allowed), "https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64");
  assert.equal(H.unwrapNext("https://page.example/_next/image?url=javascript%3Aalert(1)", allowed), "https://page.example/_next/image?url=javascript%3Aalert(1)");
  assert.equal(H.unwrapNext("https://page.example/a.png", allowed), "https://page.example/a.png");
});

// ---------------------------------------------------------------------------------------------------------------------
// 8. The real source link.
test("source link: the nearest same-site <a href> is the page address; a cross-site link is ignored", () => {
  const tab = "https://logosystem.co/";
  assert.equal(H.sourcePage("https://logosystem.co/logo/femora", tab), "https://logosystem.co/logo/femora");
  assert.equal(H.sourcePage("https://www.logosystem.co/logo/femora", tab), "https://www.logosystem.co/logo/femora", "www. is the same site");
  assert.equal(H.sourcePage("https://evil.example/logo/femora", tab), tab);
  assert.equal(H.sourcePage("https://cdn.logosystem.co.evil.example/x", tab), tab);
  assert.equal(H.sourcePage("javascript:alert(1)", tab), tab);
  assert.equal(H.sourcePage(undefined, tab), tab);
  const a = new El("a", { href: "/logo/femora" }, [new El("figure", {}, [img("https://cdn.logosystem.co/logos/a.png", 235, 132)])]);
  const r = inPage(scan.scanPage, new El("body", {}, [a]));
  assert.equal(r.items[0]!.link, "https://page.example/logo/femora");
  // The hover message carries it only as an http(s) address of bounded length.
  const m = hoverLogic.asHoverSave({ type: "hover-save", url: "https://cdn.example.com/a.png", kind: "image", alt: "", w: 1, h: 1, link: "https://page.example/p/1", best: "https://cdn.example.com/a@2x.png" }) as any;
  assert.equal(m.link, "https://page.example/p/1");
  assert.equal(m.best, "https://cdn.example.com/a@2x.png");
  assert.equal((hoverLogic.asHoverSave({ type: "hover-save", url: "https://cdn.example.com/a.png", link: "javascript:1" }) as any)?.link, undefined);
});

// ---------------------------------------------------------------------------------------------------------------------
// 9. Scan more.
test("scan more: one screen at a time, stops at 20 screens, and the scroll position is restored", async () => {
  const { scanMore } = await import("../src/scan-more.ts");
  let y = 120;
  const log: string[] = [];
  const r = await scanMore({
    begin: async () => y,
    step: async () => ((y += 800), true),
    collect: async () => 3,
    wait: async () => undefined,
    restore: async (to: number) => void log.push(`restore ${to}`),
    stopped: () => false,
  });
  assert.equal(r.screens, 20);
  assert.equal(r.reason, "bound");
  assert.deepEqual(log, ["restore 120"]);
});
test("scan more: stops when two screens add nothing, on Stop, and restores scroll even when a step fails", async () => {
  const { scanMore } = await import("../src/scan-more.ts");
  const added = [4, 0, 2, 0, 0, 5];
  let i = 0;
  const restored: number[] = [];
  const base = { begin: async () => 50, step: async () => true, wait: async () => undefined, restore: async (to: number) => void restored.push(to) };
  const idle = await scanMore({ ...base, collect: async () => added[i++] ?? 0, stopped: () => false });
  assert.equal(idle.reason, "idle");
  assert.equal(idle.screens, 5);
  let n = 0;
  const stop = await scanMore({ ...base, collect: async () => 1, stopped: () => ++n > 3 });
  assert.equal(stop.reason, "stopped");
  const gone = await scanMore({ ...base, collect: async () => { throw new Error("page gone"); }, stopped: () => false });
  assert.equal(gone.reason, "failed", "fix W6: a failed step ends the run with what was collected, no throw");
  assert.deepEqual(restored, [50, 50, 50]);
});
test("scan more: the panel has Scan more and a Stop that stays clickable, and shows the list in pages", () => {
  const panel = src("src/panel/panel.ts");
  assert.match(panel, /"Scan more"/);
  assert.match(panel, /id: "scan-stop"/);
  assert.match(panel, /scanMore\(/);
  assert.match(panel, /PAGE_SIZE/);
  const s = src("src/scan.ts");
  assert.match(s, /scanPage\(check\?: string, cap = 60\)/);
  assert.match(panel, /cap: 300|CAP = 300/);
});

// ---------------------------------------------------------------------------------------------------------------------
// The worker, bundled from source, with a fake chrome and fetch. executeScript answers by injected function name.
type Answer = (url: string, init?: RequestInit) => Promise<Response> | Response;
let bundle: string | null = null;
let loads = 0;
type WorkerOpts = { granted?: boolean; hover?: boolean; tabUrl?: string; perms?: Set<string>; store?: Record<string, unknown>; session?: Record<string, unknown>; docs?: Record<string, string>; cors?: boolean; tab?: Partial<TabState>; probeGate?: () => Promise<void> };
/**
 * Tab 7 as the worker's scan verdict sees it (live-fix review): whether it is its window's active tab, its window, the
 * main frame's document, and whether the Saver can still inject there. A test changes it while the worker runs.
 */
type TabState = { active: boolean; windowId: number; mainDoc: string; noAccess: boolean; mainFrame: number; answer: unknown };
/**
 * Chrome's permissions.remove takes away every held host pattern the removed pattern covers, the manifest's required
 * hosts included (live fix 1, probed in Chrome for Testing 1255: removing http://*\/* left http://127.0.0.1/* not held).
 */
const covers = (wide: string, narrow: string) => {
  const [ws, wh] = wide.split(/:\/\/|\//);
  const [ns, nh] = narrow.split(/:\/\/|\//);
  return (ws === "*" || ws === ns) && (wh === "*" || wh === nh || (wh!.startsWith("*.") && nh!.endsWith(wh!.slice(1))));
};
async function worker(answer: Answer, inject: Record<string, (args: unknown[]) => unknown> = {}, opts: WorkerOpts = {}) {
  bundle ??= (await build({ entryPoints: [join(here, "../src/sw.ts")], bundle: true, format: "esm", write: false, target: "es2022", logLevel: "silent" })).outputFiles[0]!.text;
  // Every listener is kept: the worker adds more than one onInstalled listener (menus, hover reconcile).
  const all: Record<string, ((...a: any[]) => unknown)[]> = {};
  const listen = (name: string) => ({ addListener: (f: (...a: any[]) => unknown) => void (all[name] ??= []).push(f) });
  const on = { installed: (a: object) => (all.installed ?? []).forEach((f) => f(a)), message: (...a: any[]) => all.message![0]!(...a), menu: (...a: any[]) => all.menu![0]!(...a) };
  const posts: { meta: any; file: Blob | null }[] = [];
  const fetched: string[] = [];
  const app: string[] = [];
  const registered: string[] = [];
  const injected: string[] = [];
  const probes: { injectImmediately?: boolean }[] = [];
  const menus: { id: string; contexts?: string[]; title?: string; visible?: boolean }[] = [];
  const updates: [string, object][] = [];
  const badges: string[] = [];
  const titles: string[] = [];
  const session: Record<string, unknown> = opts.session ?? {};
  const store: Record<string, unknown> = opts.store ?? { serverUrl: SERVER, token: "tok", defaultBoardId: "b1", defaultBoardTitle: "Board", hover: opts.hover ?? true };
  // Per-pattern host permissions, as Chrome holds them (fix B3): "granted" means the broad hover patterns are held.
  const perms = opts.perms ?? new Set<string>(opts.granted === false ? [] : ["http://*/*", "https://*/*"]);
  const removed: string[] = [];
  // The main frame holds doc-1 unless the test says otherwise; when doc-1 is gone (opts.docs without it) a new document
  // replaced it, as after a reload or navigation.
  const tab: TabState = { active: true, windowId: 1, mainDoc: opts.docs && !("doc-1" in opts.docs) ? "doc-next" : "doc-1", noAccess: false, mainFrame: 0, answer: true, ...opts.tab };
  const holds = (o: string) => perms.has(o) || perms.has(`${new URL(o.replace("*", "x")).protocol}//*/*`);
  (globalThis as any).chrome = {
    runtime: { id: "ext", getManifest: () => ({ version: "0.1.0", action: { default_title: "Stash House Saver" } }), onMessage: listen("message"), onInstalled: listen("installed"), onStartup: listen("startup") },
    action: { onClicked: listen("action"), setBadgeBackgroundColor: async () => {}, setBadgeText: async (o: { text: string }) => void badges.push(o.text), setTitle: async (o: { title: string }) => void titles.push(o.title) },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    contextMenus: { onClicked: listen("menu"), removeAll: async () => {}, create: (o: any) => void menus.push(o), update: async (id: string, o: object) => void updates.push([id, o]) },
    commands: { onCommand: listen("command") },
    permissions: {
      onRemoved: listen("permRemoved"),
      contains: async ({ origins }: { origins: string[] }) => origins.every(holds),
      remove: async ({ origins }: { origins: string[] }) => {
        removed.push(...origins);
        for (const held of [...perms]) if (origins.some((o) => covers(o, held))) perms.delete(held);
        return true;
      },
    },
    storage: {
      local: { get: async () => ({ ...store }), set: async (o: object) => void Object.assign(store, o), remove: async () => {} },
      // chrome.storage.session outlives the worker, not the browser: tests pass one object to several worker() calls.
      session: { get: async () => structuredClone(session), set: async (o: object) => void Object.assign(session, structuredClone(o)), remove: async () => {} },
    },
    scripting: {
      getRegisteredContentScripts: async () => registered.map((id) => ({ id })),
      registerContentScripts: async (list: { id: string }[]) => void registered.push(...list.map((c) => c.id)),
      unregisterContentScripts: async () => void registered.splice(0),
      executeScript: async ({ func, args, target, injectImmediately }: { func: (...a: unknown[]) => unknown; args: unknown[]; target?: { documentIds?: string[]; frameIds?: number[] }; injectImmediately?: boolean }) => {
        // A document that no longer exists (navigated away, closed) cannot be injected, as in Chrome.
        const docId = target?.documentIds?.[0];
        if (docId && opts.docs && !(docId in opts.docs)) throw new Error(`No document with id: ${docId}`);
        // The worker's scan verdict: a no-op in the main frame (or a document by id), answered as Chrome does.
        if (func.name === "docAlive") {
          probes.push({ injectImmediately });
          if (tab.noAccess) throw new Error("Cannot access contents of the page. Extension manifest must request permission to access the respective host.");
          if (!docId && opts.probeGate) await opts.probeGate(); // a test holds the main-frame probe here
          return docId ? [{ result: true, documentId: docId, frameId: 0 }] : [{ result: tab.answer, documentId: tab.mainDoc, frameId: tab.mainFrame }];
        }
        if (func.name === "docAddress" && !inject.docAddress) return [{ result: (docId && opts.docs?.[docId]) ?? opts.tabUrl ?? PAGE, documentId: docId ?? "doc-1" }];
        // Real Chrome refuses an args array holding undefined ("Value is unserializable").
        if ((args ?? []).some((a) => a === undefined)) throw new Error("Value is unserializable");
        injected.push(func.name);
        const f = inject[func.name];
        if (f) return [{ result: await f(args), documentId: "doc-1" }];
        if (func.name === "fetchInPage") return [{ result: { error: "Failed to fetch" } }];
        return [{ result: { pageUrl: PAGE, pageTitle: "", items: [] }, documentId: "doc-1" }];
      },
    },
    tabs: { get: async () => ({ id: 7, url: opts.tabUrl ?? PAGE, title: "Gallery", active: tab.active, windowId: tab.windowId }), query: async () => [], onRemoved: listen("tabRemoved"), onUpdated: listen("tabUpdated") },
  };
  (globalThis as any).fetch = async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith(SERVER)) {
      // cors: the app sends no CORS header, so a call without host access to it fails as in Chrome (live fix 1).
      if (opts.cors && ![...perms].some((p) => covers(p, `${new URL(SERVER).protocol}//${new URL(SERVER).hostname}/*`))) throw new TypeError("Failed to fetch");
      app.push(url);
      if (!(init.body instanceof FormData)) return new Response(JSON.stringify({ expiresAt: "2027-01-01T00:00:00Z" }), { status: 200, headers: { "content-type": "application/json" } });
      const body = init.body as FormData;
      posts.push({ meta: JSON.parse(String(body.get("meta"))), file: body.get("file") as Blob | null });
      const item = { id: `i${posts.length}`, kind: "image", title: "t", createdAt: "2026-12-09T00:00:00Z", rights: { basis: "personal" } };
      return new Response(JSON.stringify({ item }), { status: 201, headers: { "content-type": "application/json" } });
    }
    fetched.push(url);
    return answer(url, init);
  };
  const file = join(tmpdir(), `saver-cap2-${process.pid}-${++loads}.mjs`);
  writeFileSync(file, bundle);
  try {
    await import(pathToFileURL(file).href);
  } finally {
    rmSync(file, { force: true });
  }
  on.installed({});
  await new Promise((r) => setTimeout(r, 10));
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ok(), "the worker never answered");
  };
  const reply = (msg: unknown, sender: object) => new Promise<{ ok: boolean; data?: any; error?: string }>((resolve) => void on.message(msg, sender, resolve));
  const content = { id: "ext", tab: { id: 7, url: PAGE, title: "Gallery" }, url: PAGE, frameId: 0, documentId: "doc-h" };
  return {
    store,
    session,
    tab,
    probes,
    tabUpdated: async (tabId: number, change: object) => {
      (all.tabUpdated ?? []).forEach((f) => f(tabId, change, {}));
      await new Promise((r) => setTimeout(r, 10));
    },
    tabRemoved: async (tabId: number) => {
      (all.tabRemoved ?? []).forEach((f) => f(tabId, {}));
      await new Promise((r) => setTimeout(r, 10));
    },
    perms,
    removed,
    posts,
    fetched,
    app,
    injected,
    menus,
    updates,
    titles,
    hover: (msg: object) => reply({ type: "hover-save", destination: { id: "b1", title: "Board" }, kind: "image", alt: "", w: 0, h: 0, ...msg }, content),
    content: (msg: object) => reply({ destination: { id: "b1", title: "Board" }, ...msg }, content),
    panelMsg: (msg: object) => reply(msg, { id: "ext", url: "chrome-extension://ext/panel.html" }),
    panel: (items: object[]) => reply({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items, pageUrl: PAGE, pageTitle: "Gallery", boardId: "b1" }, { id: "ext", url: "chrome-extension://ext/panel.html" }),
    async menu(info: object) {
      on.menu({ pageUrl: PAGE, frameId: 0, ...info }, { id: 7, url: PAGE, title: "Gallery" });
      await until(() => badges.includes("✓") || badges.includes("!"));
      return badges.includes("✓") ? "stashed" : "failed";
    },
  };
}
const png = () => new Response(PNG, { headers: { "content-type": "image/png" } });
const head = async (b: Blob | null) => Array.from(new Uint8Array(await b!.arrayBuffer()).subarray(0, 4));
/** The first 24 bytes of a PNG of w × h: signature and IHDR (all the worker's check reads). */
const pngOf = (w: number, h: number) => {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

test("worker svg: an inline SVG is serialised in the page, checked, drawn to PNG and sent as an image (the server takes no SVG)", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><path d="M0 0h10"/></svg>';
  const w = await worker(png, { rebuildSvg: () => ({ svg, w: 100, h: 40 }), svgToPng: (a) => ((a as unknown[])[0] === svg ? { b64: b64(pngOf(400, 160)), w: 400, h: 160 } : { error: "wrong svg" }) });
  const r = await w.content({ type: "hover-save-svg", index: 0, hash: 1, w: 100, h: 40, link: "https://page.example/logo/acme" });
  assert.equal(r.ok, true, r.error);
  assert.equal(w.posts.length, 1);
  assert.deepEqual(await head(w.posts[0]!.file), [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(w.posts[0]!.meta.kind, "image");
  assert.equal(w.posts[0]!.meta.pageUrl, "https://page.example/logo/acme");
  assert.equal(w.posts[0]!.meta.width, 400);
});
test("worker svg: a scripted SVG is refused before it is drawn; nothing is sent", async () => {
  const w = await worker(png, { rebuildSvg: () => ({ svg: '<svg><script>alert(1)</script></svg>', w: 100, h: 40 }), svgToPng: () => ({ b64: b64(PNG), w: 1, h: 1 }) });
  const r = await w.content({ type: "hover-save-svg", index: 0, hash: 1, w: 100, h: 40 });
  assert.equal(r.ok, false);
  assert.match(r.error!, /SVG/);
  assert.equal(w.injected.includes("svgToPng"), false);
  assert.equal(w.posts.length, 0);
});
test("worker svg: an <img> whose file is SVG is drawn to PNG too; the asset address stays the SVG's", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  const w = await worker(() => new Response(svg, { headers: { "content-type": "image/svg+xml" } }), { rebuildSvg: (a) => ((a as unknown[])[2] === svg ? { svg, w: 10, h: 10 } : { error: "not the file" }), svgToPng: () => ({ b64: b64(pngOf(960, 960)), w: 960, h: 960 }) });
  const r = await w.hover({ url: "https://cdn.example.com/logo.svg", w: 240, h: 240 });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(await head(w.posts[0]!.file), [0x89, 0x50, 0x4e, 0x47]);
  assert.equal(w.posts[0]!.meta.assetUrl, "https://cdn.example.com/logo.svg");
});
test("worker best source: the largest srcset file first; when it fails, currentSrc once", async () => {
  const w = await worker((u) => (u.includes("@3x") ? new Response("", { status: 404 }) : png()));
  const r = await w.hover({ url: "https://cdn.example.com/a.png", best: "https://cdn.example.com/a@3x.png" });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(w.fetched, ["https://cdn.example.com/a@3x.png", "https://cdn.example.com/a.png"]);
  assert.equal(w.posts[0]!.meta.assetUrl, "https://cdn.example.com/a.png", "the address actually read");
  const w2 = await worker(png);
  await w2.hover({ url: "https://cdn.example.com/a.png", best: "https://cdn.example.com/a@3x.png" });
  assert.deepEqual(w2.fetched, ["https://cdn.example.com/a@3x.png"]);
  assert.equal(w2.posts[0]!.meta.assetUrl, "https://cdn.example.com/a@3x.png");
});
test("worker _next/image: the inner file is read when policy passes, the wrapper when it does not", async () => {
  const w = await worker(png);
  await w.hover({ url: "https://page.example/_next/image?url=%2Fuploads%2Fa.png&w=640&q=75" });
  assert.deepEqual(w.fetched, ["https://page.example/uploads/a.png"]);
  const w2 = await worker(png);
  await w2.hover({ url: "https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64" });
  assert.deepEqual(w2.fetched, ["https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64"]);
});
test("worker source link: a same-site link from hover, panel or menu becomes pageUrl; a cross-site one is ignored", async () => {
  const w = await worker(png);
  await w.hover({ url: "https://cdn.example.com/a.png", link: "https://page.example/post/9" });
  await w.hover({ url: "https://cdn.example.com/b.png", link: "https://evil.example/post/9" });
  await w.panelMsg({ type: "scan", tabId: 7, cap: 60 }); // fix W2: the panel's link is checked against its scan's document
  await w.panel([{ url: "https://cdn.example.com/c.png", kind: "image", w: 0, h: 0, alt: "", link: "https://page.example/post/10" }]);
  await w.panel([{ url: "https://cdn.example.com/d.png", kind: "image", w: 0, h: 0, alt: "", link: "https://evil.example/post/10" }]);
  assert.deepEqual(w.posts.map((p) => p.meta.pageUrl), ["https://page.example/post/9", PAGE, "https://page.example/post/10", PAGE]);
  assert.deepEqual(w.posts.map((p) => p.meta.assetUrl), ["https://cdn.example.com/a.png", "https://cdn.example.com/b.png", "https://cdn.example.com/c.png", "https://cdn.example.com/d.png"], "assetUrl stays the media address");
  assert.equal(await w.menu({ menuItemId: "save-image", srcUrl: "https://cdn.example.com/e.png", linkUrl: "https://page.example/post/11" }), "stashed");
  assert.equal(w.posts[4]!.meta.pageUrl, "https://page.example/post/11");
});
test("fix B4: no 'stash-under' menu entry; the worker refuses a hover-context message; the native entries stay", async () => {
  const w = await worker(png);
  assert.equal(w.menus.some((m) => m.id === "stash-under"), false, `menus: ${w.menus.map((m) => m.id)}`);
  assert.deepEqual(w.menus.map((m) => [m.id, m.contexts]), [["save-image", ["image"]], ["save-video", ["video"]], ["save-link", ["page", "link"]]]);
  const r = await w.content({ type: "hover-context", media: { type: "hover-save", url: "https://cdn.example.com/under.png", kind: "image", alt: "", w: 0, h: 0 } });
  assert.equal(r.ok, false);
  assert.match(r.error!, /Unknown message/);
  assert.equal(w.updates.length, 0, "no menu visibility update");
  assert.doesNotMatch(src("src/hover.ts"), /hover-context|contextmenu/);
  assert.doesNotMatch(src("src/sw.ts"), /stash-under|underPointer/);
});

// ---------------------------------------------------------------------------------------------------------------------
// 10. Gap 3: an image on another origin with no CORS header (proved in Chrome: .tmp/red-green/gap3-*.txt). The fix asks
// for that one origin from the panel click.
test("worker scan: the panel's cap reaches scanPage as [null, 300]; Chrome refuses an undefined arg", async () => {
  let seen: unknown[] | null = null;
  const w = await worker(png, { scanPage: (a) => ((seen = a as unknown[]), { pageUrl: PAGE, pageTitle: "", items: [] }) });
  const r = await w.panelMsg({ type: "scan", tabId: 7, cap: 300 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.needsClick, undefined, "the scan ran");
  assert.deepEqual(seen, [null, 300]);
});
test("gap 3: when neither the worker nor the page can read a cross-origin image, the panel is told which origin to allow", async () => {
  const w = await worker(() => Promise.reject(new TypeError("Failed to fetch")), {}, { granted: false, hover: false });
  const r = await w.panel([{ url: "https://cdn.other.example/logos/a.png", kind: "image", w: 0, h: 0, alt: "" }]);
  assert.equal(r.data[0].needsAccess, "https://cdn.other.example/*");
  assert.equal(w.posts.length, 0);
  const panel = src("src/panel/panel.ts");
  assert.match(src("src/panel/results.ts"), /needsAccess/);
  assert.match(panel, /onclick: \(\) => \{\s*const asked = chrome\.permissions\.request\(\{ origins: \[/, "asked in the click itself, before any await");
});

// ---------------------------------------------------------------------------------------------------------------------
// Typeface: outlined words on host pages, no font file.
test("typeface: the hover bundle has no @font-face and no font URL; the words are SVG paths in currentColor with an aria-label", async () => {
  const out = await build({ entryPoints: [join(here, "../src/hover.ts")], bundle: true, format: "iife", write: false, target: "chrome121", logLevel: "silent" });
  const code = out.outputFiles[0]!.text;
  assert.doesNotMatch(code, /@font-face/i);
  assert.doesNotMatch(code, /\.(woff2?|ttf|otf)\b|fonts\.(googleapis|gstatic)/i);
  assert.doesNotMatch(code, /Familjen/i, "no font-family name either");
  const words = await import("../src/stash-word.ts");
  for (const k of ["stash", "stashing", "stashed"] as const) assert.ok(words.WORDS[k].d.length > 200 && words.WORDS[k].width > 20);
  const hover = src("src/hover.ts");
  assert.match(hover, /fill="currentColor"|fill: currentColor/);
  assert.match(hover, /aria-label/);
  assert.match(src("fonts/OFL-FamiljenGrotesk.txt"), /SIL Open Font License/);
});

// ---------------------------------------------------------------------------------------------------------------------
// Fix batch W8: a stash result belongs to its submitted row by index, not by URL.
test("fix W8: an image row and a video row with one URL; only the image needs access, and only the image is kept for retry", async () => {
  const mod: any = await import("../src/panel/results.ts").catch(() => ({}));
  assert.equal(typeof mod.blockedRows, "function", "a pure blockedRows(items, out) exists");
  const url = "https://cdn.other.example/media/a";
  const items = [
    { url, kind: "video", w: 0, h: 0, alt: "" },
    { url, kind: "image", w: 0, h: 0, alt: "" },
  ];
  const out = [
    { index: 0, url, error: "Video is larger than 100 MB" },
    { index: 1, url, error: "Chrome blocked reading this file", needsAccess: "https://cdn.other.example/*" },
  ];
  const rows = mod.blockedRows(items, out);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].origin, "https://cdn.other.example/*");
  assert.deepEqual(rows[0].items.map((c: any) => c.kind), ["image"]);
  assert.match(src("src/panel/panel.ts"), /blockedRows\(/);
});
test("fix W8: the worker numbers each result with the index of its submitted item", async () => {
  const w = await worker(png);
  const url = "https://cdn.example.com/same.png";
  const r = await w.panel([{ url, kind: "image", w: 0, h: 0, alt: "" }, { url, kind: "image", w: 0, h: 0, alt: "" }]);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.data.map((o: any) => o.index), [0, 1]);
});
test("audit2: a panel stash of more than 20 picks saves the first 20 and returns an error for each pick past 20", async () => {
  const w = await worker(png);
  const items = Array.from({ length: 25 }, (_, i) => ({ url: `https://cdn.example.com/p${i}.png`, kind: "image", w: 0, h: 0, alt: "" }));
  const r = await w.panel(items);
  assert.equal(r.ok, true, r.error);
  assert.equal(w.posts.length, 20);
  assert.deepEqual(r.data.map((o: any) => o.index), Array.from({ length: 25 }, (_, i) => i));
  assert.deepEqual(r.data.filter((o: any) => o.error).map((o: any) => [o.index, o.url]), items.slice(20).map((c, i) => [20 + i, c.url]));
  assert.match(r.data[24].error, /20/);
});
test("audit2 WARN 7: a second capture on a tab is refused from the first one's start until its screenshot is taken", async () => {
  const picks: ((r: unknown) => void)[] = [];
  const w = await worker(png, { pickRegion: () => new Promise((r) => picks.push(r)) });
  let shots = 0;
  let shoot = () => undefined as void;
  const quiet = { addListener() {}, removeListener() {} };
  Object.assign((globalThis as any).chrome.tabs, {
    query: async () => [{ id: 7, url: PAGE, windowId: 1 }],
    onActivated: quiet,
    onUpdated: quiet,
    onRemoved: quiet,
    captureVisibleTab: () => ((shots++, new Promise((r) => (shoot = () => r("data:image/png;base64,"))))),
  });
  const waitFor = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 2));
    assert.ok(ok());
  };
  const region = () => w.panelMsg({ type: "capture", tabId: 7, kind: "region", boardId: "b1" });
  // A second capture that is not refused waits on its own pick: it is read as "still running" after 300 ms.
  const soon = (r: Promise<{ ok: boolean; error?: string }>) => Promise.race([r, new Promise<{ ok: boolean; error?: string }>((done) => setTimeout(() => done({ ok: true, error: "still running" }), 300))]);
  const a = region();
  await waitFor(() => picks.length === 1);
  const during = await soon(region());
  assert.equal(during.ok, false, "refused while the first region is being dragged");
  assert.match(during.error!, /already/);
  assert.equal(picks.length, 1, "no second overlay is put on the page");
  picks[0]!({ x: 0, y: 0, w: 10, h: 10, viewH: 100 });
  await waitFor(() => shots === 1);
  const beforeShot = await soon(region());
  assert.equal(beforeShot.ok, false, "refused while the first region's screenshot is still to come");
  assert.equal(picks.length, 1);
  shoot();
  await a;
  const after = region();
  await waitFor(() => picks.length === 2);
  picks[1]!(null);
  assert.equal((await after).ok, true, "a capture after the screenshot runs as usual");
});

// Fix batch W7: the compact button is placed for its widest state ("Stashing…"); no fit, no button.
test("fix W7: with the three real word widths an 85 × 55 tile is never covered past a third, and a tile with no fitting place gets no button", async () => {
  const words = await import("../src/stash-word.ts");
  const widths = (["stash", "stashing", "stashed"] as const).map((k) => H.compactWidth(words.WORDS[k].width));
  const widest = Math.max(...widths);
  assert.equal(widest, H.compactWidth(words.WORDS.stashing.width));
  const tile = { left: 300, top: 300, width: 85, height: 55 };
  const p = H.placeCompact(tile, 1280, 800, widest);
  assert.ok(p, "a place exists");
  for (const W of widths) {
    const ix = Math.max(0, Math.min(p.x + W, tile.left + tile.width) - Math.max(p.x, tile.left));
    const iy = Math.max(0, Math.min(p.y + 24, tile.top + tile.height) - Math.max(p.y, tile.top));
    assert.ok(ix * iy <= (85 * 55) / 3, `width ${W} covers ${ix * iy}`);
    assert.ok(p.x >= 0 && p.y >= 0 && p.x + W <= 1280 && p.y + 24 <= 800, "inside the viewport");
  }
  assert.equal(p.outside, true, "Stashing… inside would cover more than a third of 85 × 55");
  // The tile fills a small viewport: inside covers too much, every outside corner is off screen.
  assert.equal(H.placeCompact({ left: 4, top: 4, width: 85, height: 55 }, 93, 63, widest), null);
  const hover = src("src/hover.ts");
  assert.match(hover, /compactWidth\(WORDS\.stashing\.width\)/);
  assert.doesNotMatch(hover, /compactWidth\(WORDS\.stash\.width\)/);
});

// Fix batch W2: the source link is accepted only on the same scheme, port and host (one leading www. removed), with no
// userinfo, against the address of the document the candidate came from.
test("fix W2: the strict source-link rule", () => {
  const doc = "https://logosystem.co/";
  assert.equal(H.sourcePage("https://www.logosystem.co/logo/a", doc), "https://www.logosystem.co/logo/a");
  assert.equal(H.sourcePage("https://logosystem.co/logo/a", "https://www.logosystem.co/"), "https://logosystem.co/logo/a");
  assert.equal(H.sourcePage("https://user:pw@logosystem.co/logo/a", doc), doc, "userinfo");
  assert.equal(H.sourcePage("https://logosystem.co:8443/logo/a", doc), doc, "other port");
  assert.equal(H.sourcePage("http://logosystem.co/logo/a", doc), doc, "other scheme");
  assert.equal(H.sourcePage("https://b.github.io/x", "https://a.github.io/"), "https://a.github.io/", "a.github.io vs b.github.io");
  assert.equal(H.sourcePage("https://xn--bcher-kva.example/p", "https://bücher.example/"), "https://xn--bcher-kva.example/p", "IDN equal");
  assert.equal(H.sourcePage("https://bucher.example/p", "https://bücher.example/"), "https://bücher.example/", "IDN unequal");
  assert.equal(H.sourcePage("https://www.www.logosystem.co/p", doc), doc, "only one www. is removed");
});
test("fix W2: hover compares with its sender document, never a later tabs.get; the panel with its scan's document", async () => {
  // tabs.get says the tab is now on another site: hover still uses the sender document's address.
  const w = await worker(png, {}, { tabUrl: "https://elsewhere.example/" });
  await w.hover({ url: "https://cdn.example.com/a.png", link: "https://page.example/post/1" });
  assert.equal(w.posts[0]!.meta.pageUrl, "https://page.example/post/1");
  assert.equal("docUrl" in w.posts[0]!.meta, false, "the document address stays in the worker");
  // No scan of this document is recorded, and the document is gone: nothing is stashed (live fix 2; it used to post
  // with the page address).
  const w2 = await worker(png, {}, { docs: {} });
  const gone = await w2.panel([{ url: "https://cdn.example.com/b.png", kind: "image", w: 0, h: 0, alt: "", link: "https://page.example/post/2" }]);
  assert.equal(gone.error, STALE_LINE);
  assert.equal(w2.posts.length, 0);
  // Navigation between pick and stash: the tab moved on (same site) after the scan, so the link is not used.
  const w3 = await worker(png, {}, { tabUrl: "https://page.example/next" });
  await w3.panelMsg({ type: "scan", tabId: 7, cap: 60 });
  await w3.panel([{ url: "https://cdn.example.com/c.png", kind: "image", w: 0, h: 0, alt: "", link: "https://page.example/post/3" }]);
  assert.equal(w3.posts[0]!.meta.pageUrl, PAGE);
});

// Fix batch W1: one 30 s deadline for the preferred read and the currentSrc fallback; fall back only on a 404, a 410 or a
// network failure of the preferred address.
const BEST = "https://cdn.example.com/a@3x.png";
const SHOWN = "https://cdn.example.com/a.png";
test("fix W1: the fallback rule as a function (cancel, policy, redirect, size and timeout are final)", async () => {
  const media: any = await import("../src/media.ts");
  assert.equal(typeof media.fallbackAllowed, "function");
  const fail = (m: string, directStatus?: number) => Object.assign(new Error(m), directStatus ? { directStatus } : {});
  assert.equal(media.fallbackAllowed(fail("Could not read the image (HTTP 404)")), true);
  assert.equal(media.fallbackAllowed(fail("Could not read the image (HTTP 410)")), true);
  assert.equal(media.fallbackAllowed(fail("Could not read the image (Failed to fetch)")), true, "network failure");
  assert.equal(media.fallbackAllowed(fail("Could not read the image (Failed to fetch)", 404)), true, "404 direct, page blocked");
  assert.equal(media.fallbackAllowed(fail("Could not read the image (Failed to fetch)", 403)), false, "403 direct, page blocked");
  assert.equal(media.fallbackAllowed(fail("Could not read the image (HTTP 403)")), false);
  assert.equal(media.fallbackAllowed(fail("Could not read the image (HTTP 500)")), false);
  for (const m of ["Cancelled", "Refused: the image address is local or private", "Refused: the image address redirects", "Image is larger than 25 MB", "Image download timed out"]) {
    assert.equal(media.fallbackAllowed(new media.MediaError(m, true)), false, m);
  }
});
test("fix W1: 404, 410 and a network failure of the preferred address fall back to currentSrc", async () => {
  for (const bad of [() => new Response("", { status: 404 }), () => new Response("", { status: 410 }), () => Promise.reject(new TypeError("Failed to fetch"))]) {
    const w = await worker((u) => (u === BEST ? bad() : png()));
    const r = await w.hover({ url: SHOWN, best: BEST });
    assert.equal(r.ok, true, r.error);
    assert.equal(w.posts[0]!.meta.assetUrl, SHOWN);
  }
});
test("fix W1: a policy refusal, a redirect, a size refusal, a 403 or a timeout of the preferred address is final", async () => {
  const cases: [string, string, Answer][] = [
    ["policy", "https://localhost/a@3x.png", () => png()],
    ["redirect", BEST, (u) => (u === BEST ? new Response("", { status: 302, headers: { location: "https://cdn.example.com/x" } }) : png())],
    ["size", BEST, (u) => (u === BEST ? new Response("", { headers: { "content-type": "image/png", "content-length": String(30 * 1024 * 1024) } }) : png())],
    ["403", BEST, (u) => (u === BEST ? new Response("", { status: 403 }) : png())],
  ];
  for (const [name, best, answer] of cases) {
    const w = await worker(answer);
    const r = await w.hover({ url: SHOWN, best });
    assert.equal(r.ok, false, name);
    assert.equal(w.fetched.includes(SHOWN), false, `${name}: currentSrc was not read`);
    assert.equal(w.posts.length, 0, name);
  }
  // Timeout: the preferred read hangs until its deadline (timers of 10 s or more fire at once here).
  const realTimeout = globalThis.setTimeout;
  (globalThis as any).setTimeout = (f: () => void, ms?: number, ...a: unknown[]) => realTimeout(f, (ms ?? 0) >= 10_000 ? 1 : ms, ...a);
  try {
    const hang: Answer = (u, init) => (u === BEST ? new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError")))) : png());
    const w = await worker(hang);
    const r = await w.hover({ url: SHOWN, best: BEST });
    assert.equal(r.ok, false);
    assert.match(r.error!, /timed out/);
    assert.equal(w.fetched.includes(SHOWN), false, "timeout: currentSrc was not read");
  } finally {
    (globalThis as any).setTimeout = realTimeout;
  }
});
test("fix W1: the fallback gets only what is left of the one 30 s deadline", async () => {
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  try {
    const lefts: number[] = [];
    const w = await worker(
      (u) => {
        if (u === BEST) {
          skew += 20_000; // the preferred read took 20 s, then 404
          return new Response("", { status: 404 });
        }
        return Promise.reject(new TypeError("Failed to fetch"));
      },
      { fetchInPage: (a) => (lefts.push((a as number[])[2]!), { error: "Failed to fetch" }) },
      { granted: true },
    );
    await w.hover({ url: SHOWN, best: BEST });
    assert.equal(lefts.length, 2, `${lefts}`);
    assert.ok(lefts[1]! <= 10_000, `the fallback had ${lefts[1]} ms`);
  } finally {
    Date.now = realNow;
  }
});

// Fix batch W6: Scan more has a 60 s wall limit and a 5 s limit per step, checks Stop after each step, and says the page
// is back only when the real scroll position matches within 2 px.
const steps = (over: object = {}) => ({
  begin: async () => 100,
  step: async () => true,
  wait: async () => undefined,
  collect: async () => 1,
  restore: async () => 100,
  stopped: () => false,
  ...over,
});
test("fix W6: the 60 s wall limit and the 5 s step limit", async () => {
  const sm: any = await import("../src/scan-more.ts");
  assert.equal(sm.SCAN_MORE_WALL_MS, 60_000);
  assert.equal(sm.SCAN_MORE_STEP_MS, 5_000);
  let t = 0;
  const wall = await sm.scanMore(steps({ collect: async () => ((t += 25_000), 1) }), { now: () => t });
  assert.equal(wall.reason, "time");
  assert.equal(wall.screens, 3, "stopped once 60 s had passed");
  // A step that never answers: its own 5 s limit ends the run (the timer fires at once here); restore still runs.
  let restored = 0;
  const hung = await sm.scanMore(steps({ step: () => new Promise(() => undefined), restore: async () => ((restored++), 100) }), { timer: async () => undefined });
  assert.equal(hung.reason, "failed");
  assert.match(hung.error, /5 s/);
  assert.equal(restored, 1);
});
test("fix W6: Stop is checked after each step; a late collect result is not used", async () => {
  const sm: any = await import("../src/scan-more.ts");
  let stop = false;
  let collected = 0;
  const r = await sm.scanMore(steps({ wait: async () => void (stop = true), collect: async () => ((collected++), 1), stopped: () => stop }));
  assert.equal(r.reason, "stopped");
  assert.equal(collected, 0, "Stop during the wait: no collect");
  let live: (() => boolean) | null = null;
  const late = await sm.scanMore(steps({ collect: (isLive: () => boolean) => ((live = isLive), new Promise(() => undefined)) }), { timer: async () => undefined });
  assert.equal(late.reason, "failed");
  assert.equal(live!(), false, "the collect that timed out is told it is no longer live");
});
test("fix W6: the three end messages", async () => {
  const sm: any = await import("../src/scan-more.ts");
  const back = await sm.scanMore(steps({ collect: async () => 0, restore: async () => 102 }));
  assert.equal(back.back, true, "within 2 px");
  assert.match(sm.scanMoreNote(back, 10, 300), /The page is back where it was\.$/);
  const off = await sm.scanMore(steps({ collect: async () => 0, restore: async () => 103 }));
  assert.equal(off.back, false);
  assert.match(sm.scanMoreNote(off, 10, 300), /Could not return the page to where it was\.$/);
  assert.doesNotMatch(sm.scanMoreNote(off, 10, 300), /back where it was/);
  let n = 0;
  const changed = await sm.scanMore(steps({
    collect: async () => {
      if (++n === 3) throw new Error("The page changed or closed");
      return 2;
    },
    restore: async () => { throw new Error("No tab with id: 7"); },
  }));
  assert.equal(changed.reason, "failed");
  assert.equal(changed.added, 4, "what was collected is kept");
  const note = sm.scanMoreNote(changed, 14, 300);
  assert.match(note, /^Scan more stopped: The page changed or closed\. Kept 4 \(14 in all\)\./);
  assert.match(note, /Could not return the page to where it was\.$/);
  assert.match(src("src/panel/panel.ts"), /scanMoreNote\(/);
  assert.doesNotMatch(src("src/panel/panel.ts"), /The page is back where it was/);
});

// Fix batch W5 (part): one thumbnail queue per panel, at most 3 at a time, each key fetched once, reset with the scan;
// the scan stops reading images once its cap is reached.
test("fix W5: the thumbnail queue runs at most 3, never fetches one key twice, and a reset drops the old scan's work", async () => {
  const cache: any = await import("../src/panel/cache.ts");
  assert.equal(typeof cache.ThumbQueue, "function");
  const got = new Map<string, number>();
  let running = 0;
  let peak = 0;
  const gates: (() => void)[] = [];
  const shown: string[] = [];
  const store = new Map<string, string>();
  const q = new cache.ThumbQueue({
    key: (k: string) => k,
    cache: store,
    get: (k: string) => {
      got.set(k, (got.get(k) ?? 0) + 1);
      peak = Math.max(peak, ++running);
      return new Promise<string>((r) => gates.push(() => ((running--), r(`data:${k}`))));
    },
    show: (k: string) => void shown.push(k),
  });
  q.add(["a", "b", "c", "d", "e", "a"]);
  q.add(["a", "b", "f"]); // Scan more adds an overlapping list while a, b and c are in flight
  assert.equal(running, 3);
  while (gates.length) {
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(peak, 3);
  assert.deepEqual([...got.values()].every((n) => n === 1), true, JSON.stringify([...got]));
  assert.deepEqual([...got.keys()].sort(), ["a", "b", "c", "d", "e", "f"]);
  // A new scan: what waits is dropped and a late answer of the old scan is not cached.
  q.add(["x", "y", "z", "w"]);
  q.reset();
  while (gates.length) {
    gates.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(got.has("w"), false, "the queued item of the old scan never started");
  assert.equal(store.has("x"), false, "a late answer of the old scan is not cached");
  const panel = src("src/panel/panel.ts");
  assert.match(panel, /new ThumbQueue/);
  assert.doesNotMatch(panel, /fillCache\(\{\s*items: rows/);
});
test("fix W5: the scan stops reading images once the cap is reached", () => {
  const imgs = Array.from({ length: 70 }, (_, i) => img(`https://cdn.example.com/${i}.png`, 100, 100));
  let late = 0;
  for (const i of imgs.slice(60)) Object.defineProperty(i, "naturalWidth", { get: () => ((late++), 200) });
  const r = inPage(scan.scanPage, new El("body", {}, imgs), [null, 60]);
  assert.equal(r.items.length, 60);
  assert.equal(late, 0, "images after the cap are not read");
});

// Last batch B1: no temporary grants. A per-site grant is a standing grant the person gives in Chrome's prompt; the
// Saver never records or removes it. Chrome is the only source of truth.
const SITE = "https://cdn.other.example/*";
const OTHER = { url: "https://cdn.other.example/logos/a.png", kind: "image", w: 0, h: 0, alt: "" };
const noHover = () => ({ serverUrl: SERVER, token: "tok", defaultBoardId: "b1", hover: false });
// Saver remote pair: the worker's server access (server-access.ts releaseServer) also gives back the host of an https
// server it no longer uses, on unpair or a new pairing; that is its only other remove (test/remote-pair.test.ts).
test("last B1: only the hover toggle (the broad hover patterns) and the server-access release remove a permission; the grant bookkeeping is gone", () => {
  assert.equal(existsSync(join(here, "../src/grants.ts")), false, "src/grants.ts is deleted");
  const hits: string[] = [];
  for (const f of readdirSync(join(here, "../src"), { recursive: true }) as string[]) {
    if (!/\.ts$/.test(f)) continue;
    for (const line of src(`src/${f}`).split("\n")) if (/permissions\.remove/.test(line)) hits.push(`${f}: ${line.trim()}`);
  }
  assert.deepEqual(hits, ["sw.ts: remove: (origins) => chrome.permissions.remove({ origins }),", "sw.ts: release: () => chrome.permissions.remove({ origins: HOVER_ORIGINS }),"]);
  const sw = src("src/sw.ts");
  for (const gone of [/grantStart/, /grantDenied/, /stashWithGrant/, /grantErrors/, /\bgrants\./, /from "\.\/grants"/]) assert.doesNotMatch(sw, gone);
  const panel = src("src/panel/panel.ts");
  for (const gone of [/grantStart/, /grantDenied/, /stashWithGrant/, /grantErrors/, /releaseError/]) assert.doesNotMatch(panel, gone);
});
test("last B1: turning hover off removes only the hover pattern; a worker start and a panel connect remove nothing", async () => {
  const HTTP_SITE = "http://cdn.plain.example/*";
  const perms = new Set<string>([SITE, HTTP_SITE, ...hoverLogic.HOVER_ORIGINS]);
  // A record an older build left behind is ignored, not acted on.
  const w = await worker(png, {}, { perms, store: { ...noHover(), hover: true, grants: [{ pattern: SITE, at: 1 }] } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(w.removed, [], "worker start removes nothing");
  assert.equal((await w.panelMsg({ type: "status" })).ok, true);
  assert.deepEqual(w.removed, [], "panel connect removes nothing");
  const r = await w.panelMsg({ type: "setHover", on: false });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(w.removed, ["https://*/*"], "only the hover pattern (live fix 1: https only)");
  assert.equal(perms.has(HTTP_SITE), true, "an http per-site grant stays");
  // Chrome's remove also takes every held host the pattern covers (live fix 1), so an https per-site grant goes with it;
  // the blocked row asks for it again. Known limit, recorded in the report.
  assert.equal(perms.has(SITE), false, "an https per-site grant is covered by https://*/* and Chrome removes it too");
  // Hover off, a record an older build left: the next worker start and panel connect still remove nothing.
  const perms2 = new Set<string>([SITE]);
  const w2 = await worker(png, {}, { perms: perms2, store: { ...noHover(), grants: [{ pattern: SITE, at: 1 }] } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await w2.panelMsg({ type: "status" })).ok, true);
  assert.deepEqual(w2.removed, [], "nothing removed with hover off");
  assert.equal(perms2.has(SITE), true);
});
test("last B1: after the grant the blocked row retries as a normal save; nothing is recorded or removed", async () => {
  const perms = new Set<string>();
  const w = await worker(() => (perms.has(SITE) ? png() : Promise.reject(new TypeError("Failed to fetch"))), {}, { perms, store: noHover() });
  const first = await w.panel([OTHER]);
  assert.equal(first.data[0].needsAccess, SITE);
  perms.add(SITE); // the person allowed it in Chrome's prompt
  const again = await w.panel([OTHER]);
  assert.equal(again.ok, true, again.error);
  assert.equal(again.data[0].error, undefined);
  assert.equal(w.posts.length, 1);
  assert.deepEqual(w.removed, []);
  assert.equal(perms.has(SITE), true);
  assert.equal(w.store.grants, undefined, "no grant record is written");
});
test("last B1: the panel asks in the click, says the grant is standing, retries with a normal save, and a denial leaves the rows", () => {
  const panel = src("src/panel/panel.ts");
  const at = panel.indexOf("function accessRow");
  const row = panel.slice(at, panel.indexOf("\n}\n", at));
  assert.match(row, /onclick: \(\) => \{\s*const asked = chrome\.permissions\.request\(\{ origins: \[b\.origin\] \}\);\s*void run\(/, "requested first, before any await or message");
  assert.match(row, /`Always allow Saver to read \$\{name\}`/);
  // Live-fix review P1: hover off takes covered https site grants with it, so the note promises no more than that.
  assert.match(row, /"Allowed until you turn hover off or remove it in Chrome settings\."/);
  assert.doesNotMatch(row, /stays allowed/);
  assert.match(row, /if \(!\(await asked\)\) throw new Error\(`Chrome did not allow reading \$\{name\}\. Nothing was stashed from it\.`\)/);
  assert.match(row, /await stashItems\(b\.items, b\.origin\);/);
  assert.match(panel, /async function stashItems\(items: Candidate\[\], retried\?: string\)/);
});

// ---------------------------------------------------------------------------------------------------------------------
// Fix batch B1 + B2: every SVG goes through one strict rebuild (svg-rebuild.ts) with budgets, and one bounded render.
// The real rebuild runs here on the test DOM (El: namespace, localName, attributes, computed style). The test DOM
// cannot parse text: for an SVG file the DOMParser is a stand-in that returns a prepared tree or a parse error.
const SVG_NS = "http://www.w3.org/2000/svg";
const sv = (tag: string, attrs: Record<string, string> = {}, kids: El[] = []) => {
  const e = new El(tag, attrs, kids);
  e.namespaceURI = SVG_NS;
  return e;
};
const rebuildFn = async () => (await import("../src/svg-rebuild.ts").catch(() => null as any))?.rebuildSvg;
/** Rebuild `svg` (drawn at w × h) as the page would, with `others` elsewhere in the document. */
async function rebuilt(svg: El, others: El[] = [], w = 120, h = 40): Promise<any> {
  const fn = await rebuildFn();
  assert.equal(typeof fn, "function", "svg-rebuild.ts exports rebuildSvg");
  sized(svg, w, h);
  let hash = 5381;
  const text = (() => {
    try {
      return svg.outerHTML;
    } catch {
      return ""; // a test that forbids serialising: the budget must refuse before the hash is read
    }
  })();
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return inPage(fn, new El("body", {}, [svg, ...others]), [0, hash, null]);
}
/** Rebuild an SVG file's text; `parse` stands in for DOMParser (an El tree, or "error" for a parse error). */
async function rebuiltFile(text: string, parse: El | "error"): Promise<{ got: any; parsed: number }> {
  const fn = await rebuildFn();
  assert.equal(typeof fn, "function", "svg-rebuild.ts exports rebuildSvg");
  let parsed = 0;
  class FakeParser {
    parseFromString() {
      parsed++;
      const root = parse === "error" ? sv("svg") : parse;
      return {
        documentElement: root,
        getElementsByTagNameNS: (_ns: string, n: string) => (parse === "error" && n === "parsererror" ? [new El("parsererror")] : []),
        getElementById: (id: string) => [root, ...root.querySelectorAll("*")].find((e) => e.attrs.id === id) ?? null,
      };
    }
  }
  const got = inPage(fn, new El("body"), [-1, 0, text], { DOMParser: FakeParser });
  return { got, parsed };
}
const REFUSED = "This SVG cannot be stashed";
const refused = (got: any, why?: RegExp) => {
  assert.equal(got?.refused, REFUSED, `refused, got ${JSON.stringify(got).slice(0, 300)}`);
  if (why) assert.match(got.why, why);
};

test("fix B1: a plain logo is rebuilt from the allow-list: computed colours as attributes, unknown attributes dropped, sprite definitions copied", async () => {
  const path = sv("path", { d: "M0 0h10", class: "a", "data-x": "1", style: "stop-color: red; background: url(https://evil.example/x)" });
  path.style.fill = "rgb(255, 0, 0)";
  const logo = sv("svg", { viewBox: "0 0 30 10", class: "logo", "aria-hidden": "true", width: "30", "xmlns:xlink": "http://www.w3.org/1999/xlink" }, [path, sv("use", { "xlink:href": "#icon" }), sv("title", {})]);
  const sprite = sv("svg", {}, [sv("symbol", { id: "icon", viewBox: "0 0 1 1" }, [sv("rect", { width: "1", height: "1", fill: 'url("#g")' })]), sv("linearGradient", { id: "g" }, [sv("stop", { offset: "0", style: "stop-color:#fff" })])]);
  const got = await rebuilt(logo, [sprite]);
  assert.equal(got.refused, undefined, got.why);
  assert.equal(got.w, 120);
  assert.equal(got.h, 40);
  assert.ok(got.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 10" width="120" height="40">'), got.svg);
  assert.match(got.svg, /<path d="M0 0h10" stop-color="red" fill="rgb\(255, 0, 0\)"><\/path>/, "computed fill written as an attribute; the style attribute is not copied");
  assert.doesNotMatch(got.svg, /class=|data-x|aria-|style=|xmlns:xlink|evil/, "unlisted attributes dropped");
  assert.match(got.svg, /<use href="#icon"><\/use>/);
  assert.match(got.svg, /<defs><symbol id="icon" viewBox="0 0 1 1"><rect width="1" height="1" fill="url\(#g\)"><\/rect><\/symbol><linearGradient id="g"><stop offset="0" stop-color="#fff"><\/stop><\/linearGradient><\/defs>/, "two levels of sprite definitions copied");
});

test("fix B1: refused, not stripped: a namespaced script, an HTML element, filter, pattern, style, foreignObject, animate, a link", async () => {
  refused(await rebuilt(sv("svg", {}, [sv("script")])), /script/);
  const svgScript = sv("svg", {}, [sv("g", {}, [sv("script", { "xlink:href": "#x" })])]);
  refused(await rebuilt(svgScript), /script/);
  refused(await rebuilt(sv("svg", {}, [new El("div")])), /div/);
  for (const t of ["style", "foreignObject", "image", "a", "animate", "animateTransform", "set", "filter", "pattern", "feImage", "iframe"]) refused(await rebuilt(sv("svg", {}, [sv(t)])), new RegExp(t));
});

test("fix B1: a referenced id that is not an SVG element refuses the SVG", async () => {
  refused(await rebuilt(sv("svg", {}, [sv("use", { href: "#x" })]), [new El("div", { id: "x" })]), /not SVG/);
  refused(await rebuilt(sv("svg", {}, [sv("rect", { fill: "url(#y)" })]), [sv("svg", {}, [sv("image", { id: "y" })])]), /not SVG/);
});

test("fix B1: xml:base, event attributes, outside links and noncanonical url( spellings refuse the SVG", async () => {
  refused(await rebuilt(sv("svg", { "xml:base": "https://evil.example/" }, [sv("rect")])), /xml:base/);
  refused(await rebuilt(sv("svg", { onload: "alert(1)" })), /event/);
  refused(await rebuilt(sv("svg", {}, [sv("rect", { onclick: "x()" })])), /event/);
  refused(await rebuilt(sv("svg", {}, [sv("use", { href: "https://evil.example/s.svg#a" })])), /link/);
  refused(await rebuilt(sv("svg", {}, [sv("use", { "xlink:href": "sprite.svg#a" })])), /link/);
  refused(await rebuilt(sv("svg", {}, [sv("rect", { fill: "URL( 'https://evil.example/p' )" })])), /url/);
  refused(await rebuilt(sv("svg", {}, [sv("rect", { fill: "url (https://evil.example/p)" })])), /url/);
  refused(await rebuilt(sv("svg", {}, [sv("rect", { fill: "\\75 rl(https://evil.example/p)" })])), /backslash/);
  refused(await rebuilt(sv("svg", {}, [sv("rect", { style: "fill: url(https://evil.example/p)" })])), /url/);
  const computed = sv("rect");
  computed.style.fill = 'url("https://evil.example/x#g")';
  refused(await rebuilt(sv("svg", {}, [computed])), /url/);
  const ok = sv("rect");
  ok.style.fill = 'url("#g")';
  const fine = await rebuilt(sv("svg", {}, [ok, sv("linearGradient", { id: "g" })]));
  assert.match(fine.svg, /fill="url\(#g\)"/, "a computed url(\"#id\") is written as url(#id)");
});

test("fix B1: an <image> with a data URL refuses the SVG", async () => {
  refused(await rebuilt(sv("svg", {}, [sv("image", { href: "data:image/png;base64,iVBORw0KGgo=" })])), /image/);
});

test("fix B1: budgets are counted before any serialisation: 2,001 elements, 33 levels, 200,000 characters", async () => {
  const big = sv("svg", {}, Array.from({ length: 2000 }, () => sv("rect")));
  Object.defineProperty(big, "outerHTML", { get: () => assert.fail("serialised before the budget") });
  refused(await rebuilt(big), /2,000 elements/);
  const fits = await rebuilt(sv("svg", {}, Array.from({ length: 1999 }, () => sv("rect"))));
  assert.equal(fits.refused, undefined, "2,000 elements pass");
  const nest = (n: number): El => (n === 0 ? sv("rect") : sv("g", {}, [nest(n - 1)]));
  refused(await rebuilt(sv("svg", {}, [nest(31)])), /32 levels/);
  assert.equal((await rebuilt(sv("svg", {}, [nest(30)]))).refused, undefined, "32 levels pass");
  refused(await rebuilt(sv("svg", {}, [sv("path", { d: "M".repeat(200_001) })])), /200,000/);
  // A referenced definition counts in the same budget.
  const sheet = sv("svg", {}, [sv("symbol", { id: "s" }, Array.from({ length: 1990 }, () => sv("rect")))]);
  refused(await rebuilt(sv("svg", {}, [...Array.from({ length: 20 }, () => sv("rect")), sv("use", { href: "#s" })]), [sheet]), /2,000 elements/);
  const H2 = hoverLogic as any;
  assert.equal(typeof H2.svgOverBudget, "function", "hover-logic exports svgOverBudget");
  assert.equal(H2.svgOverBudget(big), true);
  assert.equal(H2.svgOverBudget(sv("svg", {}, [nest(31)])), true);
  assert.equal(H2.svgOverBudget(sv("svg", {}, [nest(30)])), false);
});

test("fix B1: references are followed at most 3 levels", async () => {
  const chain = sv("svg", {}, [sv("linearGradient", { id: "a", href: "#b" }), sv("linearGradient", { id: "b", href: "#c" }), sv("linearGradient", { id: "c", href: "#d" }), sv("linearGradient", { id: "d" })]);
  const got = await rebuilt(sv("svg", {}, [sv("rect", { fill: "url(#a)" })]), [chain]);
  assert.equal(got.refused, undefined, got.why);
  assert.match(got.svg, /id="a"/);
  assert.match(got.svg, /id="c"/);
  assert.doesNotMatch(got.svg, /id="d"/, "the fourth level is not copied");
});

test("fix B2: a 5,000 px drawn or intrinsic size is refused before decode", async () => {
  refused(await rebuilt(sv("svg", {}, [sv("rect")]), [], 5000, 40), /4,096/);
  const { got } = await rebuiltFile("<svg/>", sv("svg", { width: "5000", height: "10" }));
  refused(got, /4,096/);
  const vb = await rebuiltFile("<svg/>", sv("svg", { viewBox: "0 0 10 5000" }));
  refused(vb.got, /4,096/);
});

test("fix B2: an SVG file is parsed and rebuilt the same way; a parse error or a file over 1 MB is refused", async () => {
  const { got, parsed } = await rebuiltFile('<svg viewBox="0 0 24 12"/>', sv("svg", { viewBox: "0 0 24 12" }, [sv("path", { d: "M0 0", style: "fill:#123456" })]));
  assert.equal(parsed, 1);
  assert.equal(got.refused, undefined, got.why);
  assert.equal(got.w, 24);
  assert.equal(got.h, 12);
  assert.match(got.svg, /<path d="M0 0" fill="#123456"><\/path>/);
  refused((await rebuiltFile("<svg", "error")).got, /parse/);
  refused((await rebuiltFile("<svg/>", sv("svg", {}, [sv("script")]))).got, /script/);
  const huge = await rebuiltFile("x".repeat(1_000_001), sv("svg"));
  refused(huge.got, /1 MB/);
  assert.equal(huge.parsed, 0, "not parsed");
});

test("fix B1: the scan lists an SVG over the budget as refused, without serialising it", () => {
  const big = sized(new El("svg", {}, Array.from({ length: 2000 }, () => new El("rect"))), 100, 100);
  Object.defineProperty(big, "outerHTML", { get: () => assert.fail("serialised before the budget") });
  const ok = sized(new El("svg", {}, [new El("path")]), 100, 100);
  const r = inPage(scan.scanPage, new El("body", {}, [big, ok]));
  const rows = r.items.filter((c: any) => /^inline-svg:/.test(c.url));
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.blocked, REFUSED);
  assert.equal(rows[0]!.svg, undefined, "a refused SVG carries no key to stash");
  assert.equal(rows[1]!.blocked, undefined);
});

test("fix B2: the worker refuses before drawing: a refused rebuild, a size over 4,096, a file over 1 MB", async () => {
  const w = await worker(png, { rebuildSvg: () => ({ refused: REFUSED, why: "a <script> element" }), svgToPng: () => ({ b64: b64(pngOf(4, 4)), w: 4, h: 4 }) });
  const r = await w.content({ type: "hover-save-svg", index: 0, hash: 1, w: 100, h: 40 });
  assert.equal(r.error, REFUSED);
  assert.equal(w.injected.includes("svgToPng"), false);
  const w2 = await worker(png, { rebuildSvg: () => ({ svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', w: 5000, h: 10 }), svgToPng: () => ({ b64: b64(pngOf(4, 4)), w: 4, h: 4 }) });
  assert.equal((await w2.content({ type: "hover-save-svg", index: 0, hash: 1, w: 100, h: 40 })).error, REFUSED);
  assert.equal(w2.injected.includes("svgToPng"), false);
  const w3 = await worker(() => new Response("<svg>" + " ".repeat(1_000_001) + "</svg>", { headers: { "content-type": "image/svg+xml" } }), { svgToPng: () => ({ b64: b64(pngOf(4, 4)), w: 4, h: 4 }) });
  assert.equal((await w3.hover({ url: "https://cdn.example.com/big.svg", w: 100, h: 100 })).error, REFUSED);
  assert.equal(w3.injected.includes("rebuildSvg"), false);
  assert.equal(w3.posts.length, 0);
});

// Last batch B2: the page's rendering survives the rebuild. Computed display, visibility, the typed stroke and fill
// properties and the CSS transform are written as checked attributes (values as Chrome 1255 reports them).
const cs = <T extends El>(e: T, s: Record<string, string>) => (Object.assign(e.style, s), e);
test("last B2: a display:none element is dropped with its subtree, except inside defs, clipPath, mask, symbol and gradients", async () => {
  const hidden = cs(sv("g", { id: "layer" }, [sv("path", { d: "M1 1h9" })]), { display: "none" });
  const shown = cs(sv("path", { d: "M0 0h10", display: "none" }), { display: "inline" });
  const grad = cs(sv("linearGradient", { id: "lg" }, [cs(sv("stop", { offset: "0" }), { display: "none" })]), { display: "none" });
  const clip = sv("clipPath", { id: "cp" }, [cs(sv("rect", { width: "5", height: "5" }), { display: "none" })]);
  const mask = sv("mask", { id: "mk" }, [cs(sv("rect", { width: "6", height: "6" }), { display: "none" })]);
  const sym = cs(sv("symbol", { id: "sy" }, [cs(sv("rect", { width: "7", height: "7" }), { display: "none" })]), { display: "none" });
  const got = await rebuilt(cs(sv("svg", { viewBox: "0 0 30 10" }, [sv("defs", {}, [grad, sym]), clip, mask, hidden, shown]), { display: "inline" }));
  assert.equal(got.refused, undefined, got.why);
  assert.doesNotMatch(got.svg, /layer|M1 1h9/, "the hidden layer and its subtree are gone");
  assert.match(got.svg, /<path d="M0 0h10"[^>]*>/, "a shown element stays");
  assert.doesNotMatch(got.svg, /<path d="M0 0h10"[^>]*display="none"/, "a source display=none that CSS overrides is not copied");
  for (const kept of [/<linearGradient id="lg"[^>]*><stop offset="0"/, /<clipPath id="cp"><rect width="5"/, /<mask id="mk"><rect width="6"/, /<symbol id="sy"[^>]*><rect width="7"/]) assert.match(got.svg, kept);
  // Kept, but still not drawn where Chrome did not draw it: a hidden clip, mask or symbol child says display="none"
  // (pixel case clippath-hidden-child); the definitions themselves and gradient stops carry no display.
  for (const hiddenKid of [/<rect width="5" height="5" display="none">/, /<rect width="6" height="6" display="none">/, /<rect width="7" height="7" display="none">/]) assert.match(got.svg, hiddenKid);
  assert.doesNotMatch(got.svg, /<(linearGradient|symbol|stop)[^>]*display=/);
});
test("last B2: computed visibility is written; a visible child of a hidden group says so", async () => {
  const child = cs(sv("rect", { width: "4", height: "4" }), { visibility: "visible" });
  const other = cs(sv("rect", { width: "3", height: "3" }), { visibility: "collapse" });
  const group = cs(sv("g", { visibility: "visible" }, [child, other]), { visibility: "hidden" });
  const got = await rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [group]));
  assert.equal(got.refused, undefined, got.why);
  assert.match(got.svg, /<g visibility="hidden"><rect width="4" height="4" visibility="visible"><\/rect><rect width="3" height="3" visibility="hidden"><\/rect><\/g>/);
});
test("last B2: fill-rule, clip-rule, caps, joins, miter limit, dash array and offset are written from the computed style and checked", async () => {
  const typed = { "fill-rule": "evenodd", "clip-rule": "evenodd", "stroke-linecap": "round", "stroke-linejoin": "round", "stroke-miterlimit": "4", "stroke-dasharray": "4px, 2.5px", "stroke-dashoffset": "1px" };
  const got = await rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [cs(sv("path", { d: "M0 0h10", "stroke-linecap": "square" }), typed)]));
  assert.equal(got.refused, undefined, got.why);
  assert.match(got.svg, /<path d="M0 0h10" stroke-linecap="round" fill-rule="evenodd" clip-rule="evenodd" stroke-linejoin="round" stroke-miterlimit="4" stroke-dasharray="4, 2.5" stroke-dashoffset="1"><\/path>/);
  const none = await rebuilt(sv("svg", {}, [cs(sv("path", { d: "M0 0" }), { "stroke-dasharray": "none", "stroke-dashoffset": "0px" })]));
  assert.match(none.svg, /stroke-dasharray="none" stroke-dashoffset="0"/);
  for (const [k, v] of [["fill-rule", "url(x)"], ["stroke-linecap", "inherit"], ["stroke-linejoin", "round;x"], ["stroke-miterlimit", "4px"], ["stroke-dasharray", "calc(1px)"], ["stroke-dasharray", "4px, x"], ["stroke-dashoffset", "1em"]]) {
    refused(await rebuilt(sv("svg", {}, [cs(sv("path", { d: "M0 0" }), { [k]: v })])), new RegExp(k));
  }
});
test("last B2: a CSS transform is written as one matrix with its origin folded in; never also the source transform", async () => {
  const g = cs(sv("g", { transform: "translate(99 99)" }, [sv("rect", { width: "2", height: "2" })]), { transform: "matrix(0.866025, 0.5, -0.5, 0.866025, 10, 5)", "transform-origin": "20px 10px", "transform-box": "view-box", rotate: "none", translate: "none", scale: "none" });
  const got = await rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [g]));
  assert.equal(got.refused, undefined, got.why);
  assert.match(got.svg, /<g transform="matrix\(0\.866025 0\.5 -0\.5 0\.866025 17\.6795 -3\.66025\)"><rect/);
  assert.doesNotMatch(got.svg, /translate\(99/);
  // fill-box: the origin is relative to the element's box (getBBox), as Chrome reports it.
  const r = cs(sv("rect", { x: "40", y: "10", width: "20", height: "10" }), { transform: "matrix(0, 1, -1, 0, 0, 0)", "transform-origin": "10px 5px", "transform-box": "fill-box" });
  (r as any).getBBox = () => ({ x: 40, y: 10, width: 20, height: 10 });
  assert.match((await rebuilt(sv("svg", {}, [r]))).svg, /<rect x="40" y="10" width="20" height="10" transform="matrix\(0 1 -1 0 65 -35\)">/);
  // transform none: a source transform attribute that CSS overrode is not copied.
  const off = cs(sv("rect", { transform: "scale(3)", width: "1", height: "1" }), { transform: "none", "transform-origin": "0px 0px" });
  assert.doesNotMatch((await rebuilt(sv("svg", {}, [off]))).svg, /transform=/);
  // A gradient keeps its own gradientTransform (Chrome reports it as the computed transform).
  const lg = cs(sv("linearGradient", { id: "q", gradientTransform: "rotate(45)" }), { transform: "matrix(0.707107, 0.707107, -0.707107, 0.707107, 0, 0)" });
  const gotLg = await rebuilt(sv("svg", {}, [sv("defs", {}, [lg])]));
  assert.match(gotLg.svg, /<linearGradient id="q" gradientTransform="rotate\(45\)">/);
  assert.doesNotMatch(gotLg.svg, /<linearGradient[^>]* transform=/);
});
test("last B2: a 3D transform, an unfoldable origin or box, and the separate rotate/translate/scale refuse the SVG", async () => {
  const one = (s: Record<string, string>) => rebuilt(sv("svg", {}, [cs(sv("rect", { width: "1", height: "1" }), { "transform-origin": "0px 0px", "transform-box": "view-box", ...s })]));
  refused(await one({ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" }), /3D/);
  refused(await one({ transform: "matrix(1, 0, 0, 1, 0, 0)", "transform-origin": "1px 2px 3px" }), /origin/);
  refused(await one({ transform: "matrix(1, 0, 0, 1, 0, 0)", "transform-box": "stroke-box" }), /transform-box/);
  refused(await one({ transform: "matrix(1, 0, 0, 1, 0, 0)", "transform-box": "fill-box" }), /transform-box/, ); // no getBBox to fold with
  refused(await one({ transform: "none", rotate: "20deg" }), /rotate/);
  refused(await one({ transform: "rotate(20deg)" }), /transform/);
  // No style attribute, ever.
  const ok = await one({ transform: "matrix(1, 0, 0, 1, 2, 3)" });
  assert.doesNotMatch(ok.svg, /style=/);
  assert.match(ok.svg, /transform="matrix\(1 0 0 1 2 3\)"/);
});

test("fix B2: the returned PNG is checked: signature, the asked size, at most 25 MB", async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"></svg>';
  for (const bad of [{ b64: b64(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 144, 0, 0, 0, 160])), w: 400, h: 160 }, { b64: b64(pngOf(401, 160)), w: 400, h: 160 }, { b64: "A".repeat(35_000_004), w: 400, h: 160 }]) {
    const w = await worker(png, { rebuildSvg: () => ({ svg, w: 100, h: 40 }), svgToPng: () => bad });
    const r = await w.content({ type: "hover-save-svg", index: 0, hash: 1, w: 100, h: 40 });
    assert.equal(r.error, REFUSED);
    assert.equal(w.posts.length, 0);
  }
});

test("fix B2: one render at a time; past 5 s the result is dropped, the SVG refused and the next render starts", async (t) => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"></svg>';
  let calls = 0;
  let late: ((v: unknown) => void) | undefined;
  const w = await worker(png, {
    rebuildSvg: () => ({ svg, w: 100, h: 40 }),
    svgToPng: () => (++calls === 1 ? new Promise((r) => (late = r)) : { b64: b64(pngOf(400, 160)), w: 400, h: 160 }),
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = w.content({ type: "hover-save-svg", index: 0, hash: 1, w: 100, h: 40 });
  const second = w.content({ type: "hover-save-svg", index: 1, hash: 2, w: 100, h: 40 });
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, "the second render waits for the first");
  t.mock.timers.tick(5001);
  assert.equal((await first).error, REFUSED);
  for (let i = 0; i < 50 && calls < 2; i++) await new Promise((r) => setImmediate(r));
  t.mock.timers.reset();
  const r2 = await second;
  assert.equal(r2.ok, true, r2.error);
  late?.({ b64: b64(pngOf(400, 160)), w: 400, h: 160 });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(w.posts.length, 1, "the late result of the first render is dropped");
});

test("fix B2: a panel preview of an inline SVG obeys the scan's abort signal, and a refused preview marks the row", async () => {
  let hold: ((v: unknown) => void) | undefined;
  const w = await worker(png, { rebuildSvg: () => ({ svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', w: 100, h: 40 }), svgToPng: () => new Promise((r) => (hold = r)) });
  const thumb = w.panelMsg({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:0:1", svg: { index: 0, hash: 1 }, panel: "4f6c2b1e-8d3a-4b5c-9e7f-1a2b3c4d5e6f", scanId: 1 });
  for (let i = 0; i < 50 && !hold; i++) await new Promise((r) => setImmediate(r));
  assert.ok(hold, "the preview is drawing");
  const t0 = Date.now();
  await w.panelMsg({ type: "cancelThumbs", panel: "4f6c2b1e-8d3a-4b5c-9e7f-1a2b3c4d5e6f", scanId: 2 });
  const r = await thumb;
  assert.equal(r.ok, false);
  assert.match(r.error!, /Cancelled/);
  assert.ok(Date.now() - t0 < 1000, "stopped at once, not at the deadline");
  const panel = src("src/panel/panel.ts");
  assert.match(panel, /e\.message === SVG_REFUSED\) refuseSvg\(c\)/, "a refused preview (not a failed one) marks the row");
  assert.match(panel, /function refuseSvg[\s\S]*?refusedSvg\.add\(key\)[\s\S]*?picked\.delete\(key\)/, "the row cannot be picked");
  assert.match(panel, /const why = c\.blocked \?\? \(refusedSvg\.has\(rowKey\(c\)\) \? SVG_REFUSED : undefined\)/, "a re-render keeps it disabled");
});

// ---------------------------------------------------------------------------------------------------------------------
// Last batch (.tmp/verify-saver-capture-2.md, the lead's rulings).
test("last NIT1: no comment still describes the removed right-click 'Stash to Stash House' entry", () => {
  assert.doesNotMatch(src("src/sw.ts"), /shows on a page or link only while the hover script reported/);
  assert.doesNotMatch(src("src/hover.ts"), /A right-click reports what media is under the pointer/);
});
test("last W5: a missing or non-finite scroll result is a failure, never 0; the note does not claim the page is back", async () => {
  // Through the worker: the page gave no number.
  for (const bad of [undefined, null, Number.NaN, Infinity, "0"]) {
    const w = await worker(async () => png(), { scrollStep: () => bad });
    const r = await w.panelMsg({ type: "scrollStep", tabId: 7, documentId: "doc-1", step: "restore", y: 0 });
    assert.equal(r.ok, false, `scroll result ${String(bad)} is not a position`);
    assert.match(r.error ?? "", /scroll position/i);
  }
  const ok = await worker(async () => png(), { scrollStep: () => 0 });
  assert.deepEqual(await ok.panelMsg({ type: "scrollStep", tabId: 7, documentId: "doc-1", step: "begin", y: 0 }), { ok: true, data: 0 });
  // The runner: a start position that is not a finite number fails the run and nothing is restored to it.
  const sm: any = await import("../src/scan-more.ts");
  let restored = 0;
  const r = await sm.scanMore(steps({ begin: async () => undefined, restore: async () => ((restored++), 0) }));
  assert.equal(r.reason, "failed");
  assert.equal(r.back, false);
  assert.equal(restored, 0);
  const nan = await sm.scanMore(steps({ begin: async () => 0, collect: async () => 0, restore: async () => Number.NaN }));
  assert.equal(nan.back, false);
  assert.doesNotMatch(sm.scanMoreNote(nan, 3, 300), /back where it was/);
});

// The real hover script, bundled, run in a vm context with a small fake DOM (no jsdom here): enough of the DOM for
// pointerover/pointermove/scroll/click and the button state. The viewport size can change between steps.
async function hoverPage() {
  const vm = await import("node:vm");
  const code = (await build({ entryPoints: [join(here, "../src/hover.ts")], bundle: true, format: "iife", write: false, target: "chrome121", logLevel: "silent" })).outputFiles[0]!.text;
  const sent: any[] = [];
  const frames: (() => void)[] = [];
  const winListeners: Record<string, ((e: any) => void)[]> = {};
  const docListeners: Record<string, ((e: any) => void)[]> = {};
  const all: any[] = [];
  class Element {
    tagName: string;
    parentElement: any = null;
    children: any[] = [];
    attrs: Record<string, string> = {};
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    offsetWidth = 90;
    cs: Record<string, string> = {};
    rect = { left: 0, top: 0, width: 0, height: 0 };
    isConnected = true;
    listeners: Record<string, ((e: any) => void)[]> = {};
    title = "";
    shadow: any = null;
    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }
    getAttribute(n: string) { return this.attrs[n] ?? null; }
    setAttribute(n: string, v: string) { this.attrs[n] = String(v); }
    removeAttribute(n: string) { delete this.attrs[n]; }
    hasAttribute(n: string) { return n in this.attrs; }
    toggleAttribute(n: string, on: boolean) { if (on) this.attrs[n] = ""; else delete this.attrs[n]; }
    getBoundingClientRect() { const r = this.rect; return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height }; }
    querySelectorAll(sel: string) {
      const t = sel.split(",").map((s) => s.trim().toUpperCase());
      const out: any[] = [];
      const walk = (n: any) => n.children.forEach((c: any) => (t.includes(c.tagName) && out.push(c), walk(c)));
      walk(this);
      return out;
    }
    querySelector(sel: string) { return this.shadow?.parts?.[sel] ?? this.querySelectorAll(sel)[0] ?? null; }
    closest() { return null; }
    append(c: any) { c.parentElement = this; this.children.push(c); }
    remove() { this.isConnected = false; }
    addEventListener(n: string, f: (e: any) => void) { (this.listeners[n] ??= []).push(f); }
    animate() { const a: any = { playState: "finished", cancel() {}, finish() {} }; Object.defineProperty(a, "onfinish", { set: (f: () => void) => f() }); return a; }
    attachShadow() {
      const btn = new HTMLElement("button");
      const word = new SVGSVGElement("svg");
      const path = new Element("path");
      word.shadow = { parts: { path } };
      this.shadow = { parts: { button: btn, ".caret": new HTMLElement("button"), "svg.word": word, ".destination": new HTMLElement("span") } };
      return { set innerHTML(_: string) {}, querySelector: (s: string) => this.shadow.parts[s] ?? null };
    }
  }
  class HTMLElement extends Element {}
  class SVGSVGElement extends Element {}
  class HTMLImageElement extends HTMLElement {
    currentSrc = "";
    alt = "";
    naturalWidth = 800;
    naturalHeight = 600;
  }
  class HTMLVideoElement extends HTMLElement {
    currentSrc = "";
    src = "";
    mediaKeys = null;
    srcObject = null;
    videoWidth = 640;
    videoHeight = 360;
  }
  const html = new HTMLElement("html");
  const body = new HTMLElement("body");
  html.append(body);
  const ctx: any = {
    innerWidth: 1280,
    innerHeight: 800,
    Element, HTMLElement, SVGSVGElement, HTMLImageElement, HTMLVideoElement,
    setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
    clearTimeout: (h: any) => clearTimeout(h),
    requestAnimationFrame: (f: () => void) => (frames.push(f), frames.length),
    cancelAnimationFrame: () => undefined,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false }),
    getComputedStyle: (e: any) => ({ display: "block", visibility: "visible", opacity: "1", backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none", ...e.cs }),
    addEventListener: (n: string, f: (e: any) => void) => void (winListeners[n] ??= []).push(f),
    removeEventListener: () => undefined,
    document: {
      baseURI: PAGE,
      documentElement: html,
      body,
      createElement: (t: string) => new HTMLElement(t),
      addEventListener: (n: string, f: (e: any) => void) => void (docListeners[n] ??= []).push(f),
      removeEventListener: () => undefined,
      querySelectorAll: (s: string) => html.querySelectorAll(s),
      // Topmost first: the later-added element is on top.
      elementsFromPoint: (x: number, y: number) => [...all].reverse().filter((e) => { const r = e.rect; return x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height; }).concat([body, html]),
    },
    chrome: { runtime: { sendMessage: async (m: any) => (sent.push(m), { ok: true, data: null }), onMessage: { addListener() {}, removeListener() {} } } },
  };
  ctx.window = ctx;
  ctx.top = ctx;
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  await new Promise<void>((resolve) => setImmediate(resolve)); // initial destination read
  const host = html.children.find((c: any) => c.tagName === "STASH-HOUSE-HOVER");
  const btn = host.shadow.parts.button;
  const ev = (target: any, x: number, y: number) => ({ isTrusted: true, target, clientX: x, clientY: y, relatedTarget: body, composedPath: () => [target] });
  const flush = () => { while (frames.length) frames.shift()!(); };
  return {
    ctx,
    btn,
    sent,
    add(e: any, rect: { left: number; top: number; width: number; height: number }) {
      e.rect = rect;
      body.append(e);
      all.push(e);
      return e;
    },
    img(src: string) { const i = new HTMLImageElement("img"); i.currentSrc = src; return i; },
    video(src: string) { const v = new HTMLVideoElement("video"); v.currentSrc = src; v.src = src; return v; },
    over(target: any, x: number, y: number) { docListeners.pointerover!.forEach((f) => f(ev(target, x, y))); },
    move(target: any, x: number, y: number) { docListeners.pointermove!.forEach((f) => f(ev(target, x, y))); flush(); },
    scroll() { winListeners.scroll!.forEach((f) => f({})); },
    click() { btn.listeners.click!.forEach((f: any) => f({ isTrusted: true, preventDefault() {}, stopPropagation() {} })); },
    visible: () => btn.style.display === "flex",
  };
}
test("last W6: placeCompact returns null when the widest button cannot fit the viewport; every placement it returns is fully on screen", () => {
  assert.equal(H.placeCompact({ left: 0, top: 0, width: 159, height: 100 }, 60, 100, 84), null, "an 84 px button in a 60 px viewport");
  for (const vw of [60, 92, 100, 300, 1280]) {
    for (const vh of [30, 100, 800]) {
      for (const left of [-40, 0, 20, vw - 60]) {
        for (const top of [-20, 0, 30, vh - 50]) {
          const p = H.placeCompact({ left, top, width: 60, height: 55 }, vw, vh, 84);
          if (p) assert.ok(p.x >= 4 && p.y >= 4 && p.x + 84 <= vw - 4 && p.y + 24 <= vh - 4, `on screen at ${vw}×${vh}: ${JSON.stringify(p)}`);
        }
      }
    }
  }
});
test("last W6: a tile with no placement hides the button shown for the previous tile; a click then stashes nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = await hoverPage();
  p.ctx.innerWidth = 100;
  p.ctx.innerHeight = 100;
  const a = p.add(p.img("https://cdn.example/a.jpg"), { left: 0, top: 0, width: 200, height: 200 });
  const b = p.add(p.img("https://cdn.example/b.jpg"), { left: 20, top: 20, width: 60, height: 60 });
  assert.equal(H.placeCompact(b.getBoundingClientRect(), 100, 100, 84), null, "the fixture: B has no placement");
  p.over(a, 90, 90);
  t.mock.timers.tick(200);
  assert.equal(p.visible(), true, "shown for A");
  p.over(b, 40, 40);
  t.mock.timers.tick(200);
  assert.equal(p.visible(), false, "the button for A is gone once the pointer is on B");
  p.click();
  await Promise.resolve();
  assert.deepEqual(p.sent.filter((m) => m.type === "hover-save"), [], "a click does not stash A");
});
test("last W4: after a hide (scroll), moving on the same media shows the button again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = await hoverPage();
  const a = p.add(p.img("https://cdn.example/a.jpg"), { left: 100, top: 100, width: 400, height: 300 });
  p.over(a, 200, 200);
  t.mock.timers.tick(200);
  assert.equal(p.visible(), true);
  p.scroll();
  assert.equal(p.visible(), false, "hidden by the scroll");
  p.move(a, 210, 210);
  t.mock.timers.tick(200);
  assert.equal(p.visible(), true, "the same media resolves again after the hide");
});
test("last W4: a video the page does not paint (opacity 0) gets no button; a painted one beside it does", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = await hoverPage();
  const hidden = p.add(p.video("https://cdn.example/h.mp4"), { left: 0, top: 0, width: 400, height: 300 });
  hidden.cs = { opacity: "0" };
  const seen = p.add(p.video("https://cdn.example/v.mp4"), { left: 500, top: 0, width: 400, height: 300 });
  p.over(hidden, 100, 100);
  t.mock.timers.tick(200);
  assert.equal(p.visible(), false, "opacity 0: no button");
  p.over(seen, 600, 100);
  t.mock.timers.tick(200);
  assert.equal(p.visible(), true, "the painted video beside it");
  p.click();
  await Promise.resolve();
  assert.equal(p.sent.find((m) => m.type === "hover-save")?.url, "https://cdn.example/v.mp4");
});

test("last B3: an unchanged document across a worker restart keeps the post link; a changed document does not", async () => {
  const session: Record<string, unknown> = {};
  const item = (n: number) => ({ url: `https://cdn.example.com/${n}.png`, kind: "image", w: 0, h: 0, alt: "", link: `https://page.example/post/${n}` });
  // The scan, then the worker stops (~30 s idle in MV3); a fresh worker reads the scan record back from session storage.
  const w1 = await worker(png, {}, { session, docs: { "doc-1": PAGE } });
  await w1.panelMsg({ type: "scan", tabId: 7, cap: 60 });
  const w2 = await worker(png, { docAddress: () => { throw new Error("the record is enough"); } }, { session, docs: { "doc-1": PAGE } });
  await w2.panel([item(1)]);
  assert.equal(w2.posts[0]!.meta.pageUrl, "https://page.example/post/1", "the same document after a restart keeps the link");
  // The tab navigated (a new document): the record is cleared and the old document is gone, so the page address is used.
  const w3 = await worker(png, {}, { session, docs: { "doc-2": PAGE } });
  await w3.tabUpdated(7, { status: "loading", url: PAGE });
  assert.equal(JSON.stringify(session).includes("doc-1"), false, "navigation clears the tab's record");
  // Live fix 2: a stash from the old document is refused whole (it used to post with the page address and no link).
  assert.equal((await w3.panel([item(2)])).error, STALE_LINE, "a changed document: nothing is stashed");
  assert.equal(w3.posts.length, 0);
  // No record (cleared by an in-page URL change) but the scanned document is still there: its own address is asked.
  const w4 = await worker(png, {}, { session: {}, docs: { "doc-1": PAGE } });
  await w4.panel([item(3)]);
  assert.equal(w4.posts[0]!.meta.pageUrl, "https://page.example/post/3", "re-derived from the same document");
  // A closed tab's record goes.
  const w5 = await worker(png, {}, { session, docs: { "doc-1": PAGE } });
  await w5.panelMsg({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(JSON.stringify(session).includes("doc-1"), true);
  await w5.tabRemoved(7);
  assert.equal(JSON.stringify(session).includes("doc-1"), false);
});
test("last B3: the scan records are bounded: one per tab, the oldest dropped past 64 tabs, long addresses not kept", async () => {
  const session: Record<string, unknown> = {};
  const w = await worker(png, { scanPage: () => ({ pageUrl: PAGE, pageTitle: "", items: [] }) }, { session });
  for (let tab = 1; tab <= 70; tab++) await w.panelMsg({ type: "scan", tabId: tab, cap: 60 });
  await w.panelMsg({ type: "scan", tabId: 70, cap: 60 });
  const recs = Object.values(session).find((v) => v && typeof v === "object") as Record<string, unknown>;
  assert.ok(recs, "kept in chrome.storage.session");
  assert.equal(Object.keys(recs).length, 64);
  assert.equal("1" in recs, false, "the oldest tab dropped");
  assert.equal("70" in recs, true);
  const long = await worker(png, { scanPage: () => ({ pageUrl: `${PAGE}?${"q".repeat(3000)}`, pageTitle: "", items: [] }) }, { session: {} });
  await long.panelMsg({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(JSON.stringify(long.session).includes("qqqq"), false, "an address over 2,048 characters is not kept");
  assert.doesNotMatch(src("src/sw.ts"), /new Map<string, string>\(\);\s*const SCANNED_DOCS_MAX/, "no worker-memory-only record");
});

// ---------------------------------------------------------------------------------------------------------------------
// Live-test fix 1: turning hover OFF cut the Saver off from its app. Chrome's permissions.remove of http://*/* also
// takes the manifest's required http://127.0.0.1/* and http://localhost/*; the app sends no CORS header, so every call
// failed. Hover now asks for and gives back only https://*/*, which covers no loopback (paired) origin.
const LOOPBACK = ["http://127.0.0.1/*", "http://localhost/*"];
test("live fix 1: hover on then off keeps the app's loopback access and a status call still answers; the hover page access is gone", async () => {
  const perms = new Set<string>(LOOPBACK);
  const w = await worker(png, {}, { perms, cors: true, store: noHover() });
  assert.equal((await w.panelMsg({ type: "status" })).data.offline, undefined, "paired and answering before");
  for (const o of hoverLogic.HOVER_ORIGINS) perms.add(o); // the panel's click: Chrome granted what hover asks for
  const on = await w.panelMsg({ type: "setHover", on: true });
  assert.equal(on.ok, true, on.error);
  const off = await w.panelMsg({ type: "setHover", on: false });
  assert.equal(off.ok, true, off.error);
  for (const o of LOOPBACK) assert.equal(perms.has(o), true, `${o} is still held`);
  const calls = w.app.length;
  const st = await w.panelMsg({ type: "status" });
  assert.equal(st.ok, true, st.error);
  assert.equal(st.data.paired, true);
  assert.equal(st.data.offline, undefined, "the app still answers after hover off");
  assert.ok(w.app.length > calls && w.app.at(-1)!.endsWith("/api/ext/me"), "a new status call reached the app");
  for (const o of hoverLogic.HOVER_ORIGINS) assert.equal(perms.has(o), false, `${o} (hover's page access) is gone`);
  assert.equal([...perms].some((p) => covers(p, "https://news.example/*") || covers(p, "http://news.example/*")), false, "no page access is left");
});
test("live fix 1: no pattern hover asks for or removes covers a manifest host permission (the paired app's origins)", () => {
  const manifest = JSON.parse(src("manifest.json"));
  for (const o of hoverLogic.HOVER_ORIGINS) for (const h of manifest.host_permissions as string[]) assert.equal(covers(o, h), false, `${o} covers ${h}`);
  assert.deepEqual(manifest.host_permissions, LOOPBACK);
  // A loopback paired server is covered by these. An https one (Saver remote pair) holds its own host permission, and
  // hover off taking it is named by status and asked again from the panel (test/remote-pair.test.ts).
  // The only http servers accepted are the loopback hosts these patterns cover.
  for (const s of ["http://127.0.0.1:5340", "http://localhost:5341"]) assert.ok((manifest.host_permissions as string[]).some((h) => covers(h, `http://${new URL(api.normalServerUrl(s)!).hostname}/*`)), s);
  for (const s of ["http://stash.example.test", "http://192.0.2.1:5340"]) assert.equal(api.normalServerUrl(s), null, s);
});

// ---------------------------------------------------------------------------------------------------------------------
// Live-test fix 2: a stash from an old scan after a reload failed ("Stashed 0 … No document with id …"), and the panel
// showed one page's scan while the tab was on another site. The panel now drops a stale scan and shows one line; the
// worker refuses a stash whose scanned document is gone, before it reads or sends anything.
const STALE_LINE = "This page changed since the scan. Scan again to stash from it.";
function tabEvents() {
  const ls = { activated: new Set<(i: { tabId: number; windowId: number }) => void>(), updated: new Set<(id: number, c: object) => void>(), removed: new Set<(id: number) => void>(), replaced: new Set<(a: number, r: number) => void>() };
  const ev = <T,>(s: Set<T>) => ({ addListener: (f: T) => void s.add(f), removeListener: (f: T) => void s.delete(f) });
  return {
    events: { onActivated: ev(ls.activated), onUpdated: ev(ls.updated), onRemoved: ev(ls.removed), onReplaced: ev(ls.replaced) },
    activate: (tabId: number, windowId = 1) => ls.activated.forEach((f) => f({ tabId, windowId })),
    update: (tabId: number, change: object) => ls.updated.forEach((f) => f(tabId, change)),
    count: () => ls.activated.size + ls.updated.size + ls.removed.size + ls.replaced.size,
  };
}
/** A scan of tab 7 in window 1, watched; `doc.verdict` is the worker's answer about its document. */
async function scanLife(doc: { verdict: unknown } = { verdict: "ok" }) {
  const mod = await import("../src/scan-life.ts").catch(() => null as any);
  assert.ok(mod?.ScanLife, "src/scan-life.ts has ScanLife");
  assert.equal(mod.SCAN_STALE, STALE_LINE);
  const t = tabEvents();
  const drops: string[] = [];
  let probes = 0;
  const life = new mod.ScanLife(t.events, (_gen: number, why: string) => void drops.push(why));
  const gen = life.begin(7, 1);
  life.ready(gen, async () => (probes++, doc.verdict));
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return { life, gen, t, stale: () => drops.length, drops, probes: () => probes, settle };
}
test("live fix 2 (reload): a reload of the scanned tab makes the scan stale, the send check says no, and the worker refuses the dead document", async () => {
  const doc = { verdict: "ok" as unknown };
  const { life, gen, t, stale, probes, settle } = await scanLife(doc);
  t.update(9, { status: "loading" });
  await settle();
  assert.equal(probes(), 0, "another tab's reload is not this scan's");
  assert.equal(stale(), 0);
  assert.equal(await life.verify(gen), "ok");
  // Real Chrome (probe-events.mjs): a reload sends status loading, then complete; the scanned document is gone.
  doc.verdict = "stale";
  t.update(7, { status: "loading" });
  t.update(7, { status: "complete" });
  await settle();
  assert.equal(stale(), 1, "dropped once");
  assert.equal(life.live(gen), false);
  assert.equal(await life.verify(gen), "stale", "no stash is sent from it");
  assert.equal(t.count(), 0, "the watch is released");
  // The worker: the scan's document (doc-1) is gone after the reload; the tab's main frame now holds another.
  const w = await worker(png, {}, { docs: { "doc-2": PAGE } });
  const r = await w.panel([{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }]);
  assert.equal(r.ok, false);
  assert.equal(r.error, STALE_LINE);
  assert.equal(w.posts.length, 0, "nothing sent to the app");
  assert.deepEqual(w.fetched, [], "nothing read");
  // A live document still stashes.
  const ok = await (await worker(png, {}, { docs: { "doc-1": PAGE } })).panel([{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }]);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.data[0].error, undefined);
});
test("live fix 2 (navigation): the scanned tab going to another address makes the scan stale; the worker refuses the old document", async () => {
  const doc = { verdict: "ok" as unknown };
  const { life, gen, t, stale, probes, settle } = await scanLife(doc);
  t.update(7, { title: "x" });
  await settle();
  assert.equal(probes(), 0, "a title change is not a navigation");
  // An address change inside the same document (pushState, a hash; Chrome sends loading then complete): the scanned
  // document is still the main document, so the scan stays.
  t.update(7, { status: "loading" });
  t.update(7, { url: "https://page.example/next", status: "complete" });
  await settle();
  assert.equal(stale(), 0, "same document: the scan stays");
  assert.equal(life.live(gen), true);
  // A navigation to another site: a new document. Without host access Chrome leaves url out.
  doc.verdict = "stale";
  t.update(7, { status: "loading" });
  await settle();
  assert.equal(stale(), 1);
  assert.equal(await life.verify(gen), "stale");
  const w = await worker(png, {}, { docs: { "doc-9": "https://logosystem.co/" }, tabUrl: "https://logosystem.co/" });
  const r = await w.panel([{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }]);
  assert.equal(r.error, STALE_LINE);
  assert.equal(w.posts.length, 0);
});
test("live fix 2 (tab switch): another active tab in the scanned window drops the scan from the event itself", async () => {
  const a = await scanLife();
  a.t.activate(7);
  assert.equal(a.stale(), 0, "the scanned tab itself becoming active again is fine");
  a.t.activate(3, 2);
  assert.equal(a.stale(), 0, "a tab in another window is not this panel's");
  a.t.activate(9);
  assert.equal(a.stale(), 1, "dropped synchronously, no query");
  // Review BLOCK 1: away and straight back, both before anything settles.
  const b = await scanLife();
  b.t.activate(9);
  b.t.activate(7);
  await b.settle();
  assert.equal(b.stale(), 1);
  assert.equal(await b.life.verify(b.gen), "stale");
});
test("review WARN 1 (ScanLife): a late probe of an older watch never drops a newer one", async () => {
  const t = tabEvents();
  const mod = await import("../src/scan-life.ts");
  const drops: number[] = [];
  const life = new mod.ScanLife(t.events, (g: number) => void drops.push(g));
  let release!: (v: unknown) => void;
  const a = life.begin(7, 1);
  life.ready(a, () => new Promise((r) => (release = r)));
  t.update(7, { status: "loading" }); // A's probe goes out and waits
  const b = life.begin(7, 1);
  life.ready(b, async () => "ok");
  release("stale");
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(drops, [], "nothing dropped");
  assert.equal(life.live(b), true);
});
test("review BLOCK 2: the worker checks at acceptance that the scanned tab is still its window's active tab, on the scanned main document", async () => {
  const save = async (tab: Partial<TabState>) => {
    const w = await worker(png, {}, { tab });
    const r = await w.panel([{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }]);
    return { r, w };
  };
  const ok = await save({});
  assert.equal(ok.r.ok, true, ok.r.error);
  assert.equal(ok.w.posts.length, 1);
  assert.ok(ok.w.probes.length > 0 && ok.w.probes.every((p) => p.injectImmediately === true), "the probe does not wait for a slow page to be idle");
  for (const [why, tab] of [
    ["another tab is in front (a switch before the worker took the message)", { active: false }],
    ["the tab moved to another window", { windowId: 2 }],
    ["another document is the main document, though the scanned one still answers by id (review WARN 2)", { mainDoc: "doc-prerendered" }],
    ["the answer came from a subframe", { mainFrame: 3 }],
    ["the main frame did not answer an explicit true (review WARN 3)", { answer: { pageUrl: PAGE } }],
  ] as const) {
    const { r, w } = await save(tab);
    assert.equal(r.error, STALE_LINE, why);
    assert.equal(w.posts.length, 0, `${why}: nothing sent`);
    assert.deepEqual(w.fetched, [], `${why}: nothing read`);
  }
});
test("verify V1: a switch during the acceptance probe is refused; the tab is read again after the probe", async () => {
  let release!: () => void;
  let held = false;
  const w = await worker(png, {}, { probeGate: () => ((held = true), new Promise<void>((r) => (release = r))) });
  const pending = w.panel([{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }]);
  for (let i = 0; i < 50 && !held; i++) await new Promise((r) => setImmediate(r));
  assert.ok(held, "the acceptance probe is held");
  w.tab.active = false; // the person switches tabs; the scanned document still answers the probe
  release();
  const r = await pending;
  assert.equal(r.error, STALE_LINE);
  assert.equal(w.posts.length, 0, "nothing sent");
  assert.deepEqual(w.fetched, [], "nothing read");
});
test("review BLOCK 2 batch policy: a batch the worker accepted runs to the end; a later switch does not stop it (nothing is cancelled)", async () => {
  let w!: Awaited<ReturnType<typeof worker>>;
  w = await worker(async () => {
    w.tab.active = false; // the person switches tabs while the first row downloads
    return png();
  });
  const r = await w.panel([{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }, { url: "https://cdn.example.com/b.png", kind: "image", w: 0, h: 0, alt: "" }]);
  assert.equal(r.ok, true, r.error);
  assert.equal(w.posts.length, 2, "both rows of the accepted batch are stashed");
  assert.match(src("src/sw.ts"), /A batch the worker accepted runs to the end/, "the policy is written down in the code");
});
test("review WARN 3: a live document the Saver can no longer reach is refused with the lost-access line, not 'page changed'", async () => {
  const w = await worker(png, {}, { tab: { noAccess: true } });
  const r = await w.panel([{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }]);
  assert.equal(r.error, "Saver lost access to this page. Click the Saver icon and scan again.");
  assert.equal(w.posts.length, 0);
  // The panel's own check asks the same verdict.
  assert.equal((await w.panelMsg({ type: "alive", tabId: 7, windowId: 1, documentId: "doc-1" })).data, "noAccess");
  const live = await worker(png);
  assert.equal((await live.panelMsg({ type: "alive", tabId: 7, windowId: 1, documentId: "doc-1" })).data, "ok");
});
test("review NIT 1: a panel save without a document id or a window is refused, nothing read or sent", async () => {
  for (const msg of [{ documentId: undefined }, { documentId: "" }, { windowId: undefined }]) {
    const w = await worker(png);
    const r = await w.panelMsg({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items: [{ url: "https://cdn.example.com/a.png", kind: "image", w: 0, h: 0, alt: "" }], pageUrl: PAGE, pageTitle: "Gallery", boardId: "b1", ...msg });
    assert.equal(r.error, STALE_LINE, JSON.stringify(msg));
    assert.equal(w.posts.length, 0);
    assert.deepEqual(w.fetched, []);
  }
});
test("review WARN 6: hover is https only, and the comments no longer say http and https", () => {
  assert.doesNotMatch(src("src/hover-logic.ts"), /every http and\s*\*?\s*https page/);
  assert.match(src("src/panel/panel.ts"), /"Show Stash on images and videos on https pages"/);
});

// ---------------------------------------------------------------------------------------------------------------------
// Wave 3 audit fixes (2026-12-15): low and plausible findings, one test per finding id.
test("neon-extension-r1-6 (scan): a <picture> <source> of a type the server cannot take (JXL, HEIC) is skipped", () => {
  const pic = new El("picture", {}, [
    new El("source", { type: "image/jxl", srcset: "/a.jxl 2x" }),
    new El("source", { type: "image/heic", srcset: "/a.heic 2x" }),
    new El("source", { type: "IMAGE/WEBP; codecs=x", srcset: "/a.webp 2x" }),
    img("/a.jpg", 300, 200),
  ]);
  const r = inPage(scan.scanPage, new El("body", {}, [pic]));
  assert.equal(r.items[0]!.best, "https://page.example/a.webp", "the first source Chrome shows and the server accepts");
  const untyped = new El("picture", {}, [new El("source", { srcset: "/b.avif 2x" }), img("/b.jpg", 300, 200)]);
  assert.equal(inPage(scan.scanPage, new El("body", {}, [untyped])).items[0]!.best, "https://page.example/b.avif", "a source with no type is kept");
  const svgSource = new El("picture", {}, [new El("source", { type: "image/svg+xml", srcset: "/c.svg" }), img("/c.png", 300, 200)]);
  assert.equal(inPage(scan.scanPage, new El("body", {}, [svgSource])).items[0]!.best, "https://page.example/c.svg", "an SVG source is kept (drawn to PNG on save)");
});
test("neon-extension-r1-6 (hover): the hover's best source skips a <source> type the server cannot take", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = await hoverPage();
  p.ctx.URL = URL; // largestSrc resolves addresses with URL, which the page context needs
  const pic = new p.ctx.HTMLElement("picture");
  for (const [type, srcset] of [["image/jxl", "https://cdn.example/a.jxl 2x"], ["image/webp", "https://cdn.example/a.webp 2x"]]) {
    const s = new p.ctx.Element("source");
    s.attrs = { type, srcset };
    pic.append(s);
  }
  const i = p.img("https://cdn.example/a.jpg");
  pic.append(i);
  p.add(pic, { left: 100, top: 100, width: 400, height: 300 });
  i.rect = { left: 100, top: 100, width: 400, height: 300 };
  p.over(i, 200, 200);
  t.mock.timers.tick(200);
  p.click();
  await Promise.resolve();
  assert.equal(p.sent.find((m) => m.type === "hover-save")?.best, "https://cdn.example/a.webp");
});
test("opus-extension-r3-0: a best srcset address over 2,048 characters is not sent (the worker would drop it and refuse a board pick)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const p = await hoverPage();
  p.ctx.URL = URL; // largestSrc resolves addresses with URL, which the page context needs
  const long = `https://cdn.example/signed/a.jpg?sig=${"s".repeat(2100)}`;
  const i = p.add(p.img("https://cdn.example/a.jpg"), { left: 100, top: 100, width: 400, height: 300 });
  i.attrs.srcset = `https://cdn.example/a.jpg 1x, ${long} 2x`;
  p.over(i, 200, 200);
  t.mock.timers.tick(200);
  p.click();
  await Promise.resolve();
  const sent = p.sent.find((m) => m.type === "hover-save");
  assert.ok(sent, "a save was sent");
  assert.equal(sent.best, undefined, "no best over 2,048 characters");
  // The worker's pick check accepts what this content script now sends.
  const msg = { ...sent, pick: { id: "b1", title: "Board" } };
  assert.equal(hoverLogic.validPickMessage(msg, hoverLogic.asHoverSave(msg)), true);
});
test("astra-extension-r1-5: an inline SVG gradient keeps the stop colours page CSS gives it", async () => {
  const stop = cs(sv("stop", { offset: "0", class: "brand" }), { "stop-color": "rgb(255, 0, 128)", "stop-opacity": "0.5" });
  const got = await rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [sv("defs", {}, [sv("linearGradient", { id: "g" }, [stop])]), sv("rect", { width: "30", height: "10", fill: "url(#g)" })]));
  assert.equal(got.refused, undefined, got.why);
  assert.match(got.svg, /<stop offset="0"[^>]* stop-color="rgb\(255, 0, 128\)"/);
  assert.match(got.svg, /<stop offset="0"[^>]* stop-opacity="0.5"/);
  assert.doesNotMatch(got.svg, /<rect[^>]*stop-color/, "only stops get the stop properties");
});
test("neon-extension-r1-2: a blocked plain-http image offers no Allow button (Chrome cannot grant http here); the read error is said", async () => {
  const HTTP_IMG = { url: "http://cdn.plain.example/a.png", kind: "image", w: 0, h: 0, alt: "" };
  const w = await worker(() => Promise.reject(new TypeError("Failed to fetch")), {}, { perms: new Set<string>(), store: noHover() });
  const r = await w.panel([HTTP_IMG]);
  assert.equal(r.data[0].needsAccess, undefined, "no permission row for an origin outside optional_host_permissions");
  assert.match(r.data[0].error, /Could not read/);
  const https = await w.panel([OTHER]);
  assert.equal(https.data[0].needsAccess, SITE, "an https site still gets its Allow row");
});
