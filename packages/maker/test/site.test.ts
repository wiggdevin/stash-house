import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema, STASH_ID_PATTERN, type SiteSpec } from "@stash/schema";
import {
  SELECTION_SCRIPT,
  SELECTION_SCRIPT_HASH,
  SITE_MODULE_BUILT,
  SITE_PREVIEW_CSP,
  SiteExportError,
  applySiteEdit,
  buildSite,
  compileSiteCss,
  exportSite,
  htmlProblems,
  injectPreviewScript,
  safeClassTokens,
  safeHref,
  sanitizeFragment,
  specMediaRefs,
} from "../src/site";
import { createHash } from "node:crypto";

const tmp = () => mkdtempSync(join(tmpdir(), "stash-site-"));
const pages = new Set(["index", "about"]);
let n = 0;
const opts = (media: (r: { itemId: string; part: string | null }) => string | null = () => "media/a.jpg") => ({ nextId: () => `s0${(n++).toString(36).padStart(3, "0")}`, pages, media });

describe("site module", () => {
  it("is built", () => expect(SITE_MODULE_BUILT).toBe(true));
});

describe("sanitizeFragment", () => {
  it("keeps allowed tags and attributes, drops scripts, handlers, styles and frames", () => {
    const r = sanitizeFragment(
      `<div class="p-8 bg-p1" onclick="x()" style="color:red"><script>alert(1)</script><h1 class="text-6xl">Hi &amp; <b>you</b></h1><iframe src="https://x"></iframe><custom-el><p>kept</p></custom-el><svg><circle/></svg></div>`,
      opts(),
    );
    expect(r.html).not.toMatch(/script|onclick|style=|iframe|svg|custom-el/);
    expect(r.html).toContain("<h1");
    expect(r.html).toContain("Hi &amp; <b");
    expect(r.html).toContain("<p data-stash-id=");
    expect([...r.classes]).toEqual(["p-8", "bg-p1", "text-6xl"]);
    expect(r.warnings.join(" ")).toMatch(/removed <script>/);
    for (const m of r.html.matchAll(/data-stash-id="([^"]+)"/g)) expect(STASH_ID_PATTERN.test(m[1]!)).toBe(true);
  });

  it("allows media only as stash: refs resolved to local files, and drops images without one", () => {
    const seen: unknown[] = [];
    const r = sanitizeFragment(
      `<img src="stash:lib_1#assets[2]" alt="Hero"><img src="https://evil.example/a.png"><img src="javascript:alert(1)"><video src="stash:v1" autoplay loop></video>`,
      opts((ref) => (seen.push(ref), `media/${ref.itemId}.jpg`)),
    );
    expect(seen).toEqual([{ itemId: "lib_1", part: "assets[2]" }, { itemId: "v1", part: null }]);
    expect(r.html).toContain('src="media/lib_1.jpg"');
    expect(r.html).not.toMatch(/evil|javascript/);
    expect(r.html.match(/<img/g)).toHaveLength(1);
    expect(r.html).toMatch(/<video[^>]* autoplay loop muted>/);
  });

  it("keeps safe links, rewrites page links, drops javascript: links", () => {
    const r = sanitizeFragment(`<a href="about">A</a><a href="/">H</a><a href="java\tscript:alert(1)">X</a><a href="https://example.com/x">E</a><a href="#top">T</a>`, opts());
    expect(r.html).toContain('href="about.html"');
    expect(r.html).toContain('href="index.html"');
    expect(r.html).toContain('href="https://example.com/x" rel="noopener noreferrer"');
    expect(r.html).toContain('href="#top"');
    expect(r.html).not.toMatch(/script/i);
  });

  it("refuses class names that could load a file", () => {
    expect(safeClassTokens("p-4 bg-[url(https://x/a.png)] bg-[image-set(a)] text-[//x] font-['Inter']").kept).toEqual(["p-4", "font-['Inter']"]);
    expect(safeHref("data:text/html,x", pages)).toBeNull();
    expect(safeHref("about.html#team", pages)).toBe("about.html#team");
    expect(safeHref("missing", pages)).toBeNull();
  });
});

const spec = (over: Partial<SiteSpec> = {}): SiteSpec =>
  SiteSpecSchema.parse({
    title: "North Studio",
    palette: ["#0e0e0e", "#fdfdfd"],
    fontItemIds: [],
    pages: [
      {
        path: "index",
        title: "Home",
        sections: [
          { name: "Hero", html: `<div class="min-h-[60vh] bg-p1 text-p2 p-12"><h1 class="text-6xl font-display">North</h1><img class="w-full" src="stash:img_1" alt="Work"></div>` },
          { name: "Footer", html: `<footer class="p-6"><a href="about">About</a></footer>` },
        ],
      },
      { path: "about", title: "About", sections: [{ name: "About us", html: `<p class="text-lg md:text-2xl">We make things.</p>` }] },
    ],
    ...over,
  });

async function built(s = spec()) {
  const root = tmp();
  const img = join(root, "src.jpg");
  writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const out = await buildSite({
    spec: s,
    outDir: join(root, "r1"),
    mediaDir: join(root, "media"),
    resolveMedia: (ref) => (ref.itemId === "img_1" ? { file: img, bytes: 4 } : null),
    fonts: [],
    defaultFont: null,
  });
  return { root, out };
}

describe("buildSite", () => {
  it("writes one HTML file per page, compiled Tailwind and copied media, with stable ids", async () => {
    const { root, out } = await built();
    expect(out.pages.map((p) => p.file)).toEqual(["index.html", "about.html"]);
    expect(readdirSync(join(root, "r1")).sort()).toEqual(["about.html", "index.html", "styles.css"]);
    const index = readFileSync(join(root, "r1", "index.html"), "utf8");
    expect(index).toContain('<link rel="stylesheet" href="styles.css">');
    expect(index).toMatch(/<section data-stash-id="s0000" id="hero" aria-label="Hero">/);
    expect(index).toMatch(/<footer data-stash-id="s0[0-9a-z]{3}" class="p-6">/); // single-root sections are not wrapped
    expect(index).toMatch(/src="media\/m-[0-9a-f]{16}\.jpg"/);
    expect(index).not.toMatch(/<script|style=/);
    const css = readFileSync(join(root, "r1", "styles.css"), "utf8");
    expect(css).toContain("--color-p1: #0e0e0e");
    expect(css).toMatch(/\.min-h-\\\[60vh\\\]/);
    expect(css).toMatch(/md\\:text-2xl/);
    expect(readdirSync(join(root, "media"))).toHaveLength(1);
    expect(out.sources).toEqual([{ itemId: "img_1", part: null, role: "media" }]);
    const again = await built();
    expect(readFileSync(join(again.root, "r1", "index.html"), "utf8")).toBe(index);
  });

  it("refuses an oversized source before copying it, and names media by its bytes (audit 2026-12-09 #27, #28)", async () => {
    const root = tmp();
    const img = join(root, "src.jpg");
    writeFileSync(img, Buffer.alloc(2000, 7));
    const base = { spec: spec(), mediaDir: join(root, "media"), resolveMedia: (ref: { itemId: string }) => (ref.itemId === "img_1" ? { file: img, bytes: 2000 } : null), fonts: [], defaultFont: null };
    await expect(buildSite({ ...base, outDir: join(root, "big"), maxBytes: 1000 })).rejects.toThrow(/larger than/);
    expect(existsSync(join(root, "media")) ? readdirSync(join(root, "media")) : []).toEqual([]);
    await buildSite({ ...base, outDir: join(root, "r1") });
    const first = readdirSync(join(root, "media"));
    writeFileSync(img, Buffer.alloc(2000, 9)); // same item, same size, other bytes
    await buildSite({ ...base, outDir: join(root, "r2") });
    const second = readdirSync(join(root, "media"));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(2);
    expect(readFileSync(join(root, "r2", "index.html"), "utf8")).toContain(`media/${second.find((f) => !first.includes(f))}`);
  });

  it("asks for an image when a ref sits in <img> or a poster, and refuses an image in <video>", async () => {
    const root = tmp();
    const img = join(root, "src.jpg");
    writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const slots: string[] = [];
    const s = spec({ pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: `<img src="stash:img_1"><video src="stash:img_1" poster="stash:img_1"></video>` }] }] });
    await expect(buildSite({
      spec: s,
      outDir: join(root, "r1"),
      mediaDir: join(root, "media"),
      resolveMedia: (ref, slot) => {
        slots.push(`${ref.itemId}@${slot}`);
        return { file: img, bytes: 4 };
      },
      fonts: [],
      defaultFont: null,
    })).rejects.toThrow(/video source resolved to an image/);
    expect(slots.sort()).toEqual(["img_1@any", "img_1@image"]);
  });

  it("warns about media it cannot use and lists every ref up front", async () => {
    const s = spec({ pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: `<img src="stash:nope#cover"><img src="stash:img_1">` }] }] });
    expect(specMediaRefs(s)).toEqual([{ itemId: "nope", part: "cover" }, { itemId: "img_1", part: null }]);
    const { out } = await built(s);
    expect(out.warnings.join(" ")).toMatch(/media nope#cover is not available/);
  });

  it("makes the first page the home page when none is called index", async () => {
    const s = spec({ pages: [{ path: "work", title: "Work", sections: [{ name: "A", html: "<p>x</p>" }] }] });
    const { out } = await built(s);
    expect(out.pages[0]!.file).toBe("index.html");
  });

  it("refuses CSS that would load something remote", async () => {
    await expect(compileSiteCss(["bg-[url(https://x/a.png)]"], { palette: [], families: [], faces: [], defaultFamily: "Inter Variable" })).rejects.toThrow(/remote/);
  });
});

describe("applySiteEdit", () => {
  const page = `<!doctype html><html><body><main><h1 data-stash-id="s0001" class="x">Old  title</h1><p data-stash-id="s0002">a <b data-stash-id="s0003">b</b></p><a data-stash-id="s0004" href="index.html">Go</a><img data-stash-id="s0005" src="media/a.jpg"><p data-stash-id="s0006"></p></main></body></html>`;
  const edit = (e: Parameters<typeof applySiteEdit>[1]) => applySiteEdit(page, e, pages);

  it("addresses a mixed text run without changing the nested tag", () => {
    expect(edit({ op:"text", run:0, page:"index", stashId:"s0002", text:"c & " })).toBe(page.replace("a <b", "c &amp; <b"));
  });

  it("replaces only the element's text range, escaped", () => {
    const next = edit({ op: "text", page: "index", stashId: "s0001", text: "New <title> & more" });
    expect(next).toBe(page.replace("Old  title", "New &lt;title&gt; &amp; more"));
    expect(edit({ op: "text", page: "index", stashId: "s0006", text: "Filled" })).toBe(page.replace('<p data-stash-id="s0006"></p>', '<p data-stash-id="s0006">Filled</p>'));
  });

  it("refuses text edits on elements with children, unknown ids and images", () => {
    expect(() => edit({ op: "text", page: "index", stashId: "s0002", text: "x" })).toThrow(/nested/);
    expect(() => edit({ op: "text", page: "index", stashId: "s0zzz", text: "x" })).toThrow(/no element/);
    expect(() => edit({ op: "text", page: "index", stashId: "s0005", text: "x" })).toThrow(/no text/);
  });

  it("replaces or inserts one attribute", () => {
    expect(edit({ op: "attr", page: "index", stashId: "s0004", name: "href", value: "about" })).toBe(page.replace('href="index.html"', 'href="about.html"'));
    expect(edit({ op: "attr", page: "index", stashId: "s0005", name: "alt", value: 'A "quoted" alt' })).toBe(page.replace('src="media/a.jpg">', 'src="media/a.jpg" alt="A &quot;quoted&quot; alt">'));
    expect(() => edit({ op: "attr", page: "index", stashId: "s0004", name: "href", value: "javascript:alert(1)" })).toThrow(/links may go/);
    expect(() => edit({ op: "attr", page: "index", stashId: "s0001", name: "alt", value: "x" })).toThrow(/only images/);
    // audit 2026-12-09 #139: external links get rel, an existing rel is replaced, alt refuses control characters.
    const ext = edit({ op: "attr", page: "index", stashId: "s0004", name: "href", value: "https://example.com/" });
    expect(ext).toContain('href="https://example.com/"');
    expect(ext).toContain('rel="noopener noreferrer"');
    const again = applySiteEdit(ext.replace('rel="noopener noreferrer"', 'rel="opener"'), { op: "attr", page: "index", stashId: "s0004", name: "href", value: "https://example.org/" }, pages);
    expect(again.match(/rel="/g)).toHaveLength(1);
    expect(again).toContain('rel="noopener noreferrer"');
    expect(() => edit({ op: "attr", page: "index", stashId: "s0005", name: "alt", value: "a\u0000b" })).toThrow(/control/);
  });
});

describe("preview", () => {
  it("allows exactly the injected script by hash under a strict CSP", () => {
    expect(SELECTION_SCRIPT_HASH).toBe(`sha256-${createHash("sha256").update(SELECTION_SCRIPT).digest("base64")}`);
    // Escape and Cmd/Ctrl+Z pressed inside the preview reach the editor.
    expect(SELECTION_SCRIPT).toContain('type:"stash-site-key",key:"Escape"');
    expect(SELECTION_SCRIPT).toContain('type:"stash-site-key",key:"undo"');
    expect(SELECTION_SCRIPT).toContain('type:"stash-site-key",key:"zoom-exit"');
    expect(SELECTION_SCRIPT).toContain("{passive:false,capture:true}");
    expect(SITE_PREVIEW_CSP).toBe(
      `default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; media-src 'self'; script-src '${SELECTION_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts`,
    );
    const html = injectPreviewScript("<html><body><p>x</p></body></html>");
    expect(html).toBe(`<html><body><p>x</p><script>${SELECTION_SCRIPT}</script></body></html>`);
  });
});

describe("exportSite", () => {
  it("copies pages, CSS and only the used media into a fresh folder", async () => {
    const { root } = await built();
    writeFileSync(join(root, "media", "unused.png"), "x");
    const out = join(root, "export");
    const r = exportSite(join(root, "r1"), join(root, "media"), out);
    expect(r.files.filter((f) => !f.startsWith("media/"))).toEqual(["about.html", "index.html", "styles.css"]);
    expect(r.files.filter((f) => f.startsWith("media/"))).toHaveLength(1);
    expect(existsSync(join(out, "media", "unused.png"))).toBe(false);
  });

  it("treats media/ in page text as text, not as a file to copy", () => {
    const root = tmp();
    mkdirSync(join(root, "media"), { recursive: true });
    writeFileSync(join(root, "media", "m-1.png"), "png");
    writeFileSync(join(root, "index.html"), `<html><body><p>see media/missing.png and media/..</p><img src="media/m-1.png" alt=""></body></html>`);
    writeFileSync(join(root, "styles.css"), "");
    expect(exportSite(root, join(root, "media"), join(root, "out")).files).toEqual(["index.html", "styles.css", "media/m-1.png"]);
  });

  it("refuses symlinked media and keeps the previous export when a media file is missing (audit 2026-12-09)", () => {
    const root = tmp();
    const secret = join(tmp(), "secret.png");
    writeFileSync(secret, "private");
    mkdirSync(join(root, "media"), { recursive: true });
    symlinkSync(secret, join(root, "media", "m-1.png"));
    writeFileSync(join(root, "index.html"), `<html><body><img src="media/m-1.png" alt=""></body></html>`);
    writeFileSync(join(root, "styles.css"), "");
    const out = join(root, "out");
    mkdirSync(out);
    writeFileSync(join(out, "keep.txt"), "old export");
    expect(() => exportSite(root, join(root, "media"), out)).toThrow(/missing/);
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("old export");
  });

  it("refuses remote media, scripts and module imports", () => {
    expect(htmlProblems(`<img src="https://x/a.png"><script type="module">import "x"</script><link rel="stylesheet" href="https://cdn/x.css">`)).toHaveLength(3);
    // audit 2026-12-09 #26: svg <use>/<image>/<feImage> hrefs, a refresh meta, a <base> and form targets are refused too
    for (const bad of [
      `<svg><use href="https://evil.example/x.svg#a"></use></svg>`,
      `<svg><image xlink:href="https://evil.example/x.png"></image></svg>`,
      `<svg><filter><feImage href="https://evil.example/x.png"/></filter></svg>`,
      `<meta http-equiv="refresh" content="0;url=https://evil.example">`,
      `<base href="https://evil.example/">`,
      `<form action="https://evil.example/p"></form>`,
    ]) expect(htmlProblems(bad).length, bad).toBeGreaterThan(0);
    expect(htmlProblems(`<svg><use href="#icon"></use></svg><img src="media/m-ab12.jpg">`)).toEqual([]);
    const root = tmp();
    writeFileSync(join(root, "index.html"), `<html><body><img src="//cdn.example/a.png"></body></html>`);
    writeFileSync(join(root, "styles.css"), "");
    expect(() => exportSite(root, join(root, "media"), join(root, "out"))).toThrow(SiteExportError);
  });
});

describe("rev media references (review 2z W1 verify)", () => {
  it("counts only parsed loading attributes and whole CSS url() values", async () => {
    const { cssMediaNames, pageMediaNames } = await import("../src/site");
    const page = `<img src="media/m-a.png"><video poster="media/m-b.jpg" src="media/m-c.mp4"></video><a href="media/m-d.pdf">d</a>
      <p data-x="media/m-e.png">media/m-f.png src="media/m-g.png"</p><img src="media/m-h.png?x=1"><img alt='src="media/m-i.png"'>`;
    expect([...pageMediaNames(page)].sort()).toEqual(["m-a.png", "m-b.jpg", "m-c.mp4", "m-d.pdf"]);
    const css = `@font-face{src:url(media/f-1.woff2) format("woff2"),url("media/f-2.woff2"),url('media/f-3.woff2')}
      .x{content:"url(media/f-4.woff2"}.y{background:url(media/f-5.woff2x)}`;
    expect([...cssMediaNames(css)].sort()).toEqual(["f-1.woff2", "f-2.woff2", "f-3.woff2", "f-5.woff2x"]);
  });
});
