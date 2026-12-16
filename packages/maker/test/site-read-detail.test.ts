/**
 * S3b-3b decision 9 / done check 17, engine side: the detail read (section or exact stashId), its `classes` and `media`
 * fields, and the whole-site `theme` record. Pure: readSiteBase never resolves media or reads files.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SITE_READ_MAX_BYTES, SiteReadThemeSchema, SiteSpecSchema, type SiteSpec } from "@stash/schema";
import { buildSite, readSiteBase, verifySiteBase, writeSiteChange, type SiteRevPage } from "../src/site";
import { elementRecords } from "../src/site/write";

const longClasses = Array.from({ length: 80 }, (_, i) => `mt-[${i + 1}px]`); // 80 tokens, ~800+ chars each side
const manyClasses = Array.from({ length: 110 }, (_, i) => `hover:min-w-[${1000 + i}px]`);
const SPEC: SiteSpec = SiteSpecSchema.parse({
  title: "Detail",
  palette: ["#1C1410", "#F5EDE3"],
  fontItemIds: ["font_display", "font_body"],
  header: { html: `<nav class="bg-[#C2562B] text-white flex"><a href="index" class="text-[#F5EDE3] hover:text-white">Home</a><a href="about" class="text-[#f5ede3]">About</a></nav>` },
  footer: { html: `<p class="text-[#F5EDE3]/70 text-sm">Made</p>` },
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        {
          key: "hero",
          name: "Hero",
          html: `<section class="bg-[#1C1410] p-8"><h1 class="font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl text-white">Hi &amp; welcome</h1><img src="stash:img_a#assets[0]" class="w-full" alt="A"><img src="stash:img_gone" alt="Gone"><div class="h-4 bg-[radial-gradient(circle,#C2562B55,transparent)]"></div><p class="content-['#123456'] bg-p1 shadow-[0_8px_30px_#8A6A4F]">Tag</p></section>`,
        },
        { key: "grid", name: "Grid", html: `<section class="grid gap-4"><div class="p-2"><p>a</p></div><p class="${longClasses.join(" ")} ${manyClasses.join(" ")}">Long</p></section>` },
        { key: "broken", name: "Broken", html: `<p class="text-[#C2562B]">a<div>b</div></p>` },
        { key: "many", name: "Many", html: Array.from({ length: 300 }, (_, i) => `<p class="text-sm">Paragraph ${i} ${"x".repeat(80)}</p>`).join("") },
        { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2 class="text-stone-900">Team</h2>` }] },
  ],
});

let root = "";
let current: SiteRevPage[] = [];
let base: ReturnType<typeof verifySiteBase> & { css: string | null };
let resolverCalls = 0;
const common = () => ({
  mediaDir: join(root, "media"),
  resolveMedia: (ref: { itemId: string }) => {
    resolverCalls++;
    return ref.itemId === "img_a" ? { file: join(root, "a.png"), bytes: 5 } : null;
  },
  fonts: [],
  defaultFont: null,
});
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "stash-read-detail-"));
  writeFileSync(join(root, "a.png"), "aaaaa");
  const built = await buildSite({ ...common(), spec: SPEC, outDir: join(root, "r1") });
  current = built.pages.map((p) => ({ ...p, html: readFileSync(join(root, "r1", p.file), "utf8") }));
  resolverCalls = 0;
  base = { ...verifySiteBase({ spec: SPEC, bindings: built.bindings, current }), css: readFileSync(join(root, "r1", "styles.css"), "utf8") };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ids = (pi: number, pred: (el: { tagName: string; attrs: { name: string; value: string }[] }) => boolean) =>
  [...elementRecords(current[pi]!.html)].filter(([, r]) => pred(r.el)).map(([id]) => id);
const cls = (el: { attrs: { name: string; value: string }[] }) => el.attrs.find((a) => a.name === "class")?.value ?? "";
const byTag = (tag: string, pi = 0) => ids(pi, (el) => el.tagName === tag);
const byClass = (needle: string, pi = 0) => ids(pi, (el) => cls(el).split(" ").includes(needle));

describe("S3b-3b detail read (engine)", () => {
  it("stashId needs page, refuses a section filter beside it, and unknown, wrapper or ambiguous ids get the writer's refusal", () => {
    const h1 = byTag("h1")[0]!;
    expect(() => readSiteBase(base, current, { stashId: h1 })).toThrow(expect.objectContaining({ code: "bad_page", message: expect.stringMatching(/stashId filter needs its page: pass page as well/) }));
    expect(() => readSiteBase(base, current, { section: "hero" })).toThrow(expect.objectContaining({ code: "bad_page", message: expect.stringMatching(/section filter needs its page: pass page as well/) }));
    expect(() => readSiteBase(base, current, { page: "index", section: "hero", stashId: h1 })).toThrow(expect.objectContaining({ code: "bad_value", message: expect.stringMatching(/section or stashId, not both/) }));
    expect(() => readSiteBase(base, current, { page: "index", stashId: "s9zzz" })).toThrow(expect.objectContaining({ code: "not_found" }));
    const wrapper = [...base.site.fragments[0]!.values()].find((f) => f.wrapper)!.wrapper!;
    expect(() => readSiteBase(base, current, { page: "index", stashId: wrapper })).toThrow(expect.objectContaining({ code: "wrapper" }));
    const broken = byClass("text-[#C2562B]")[0]!;
    expect(() => readSiteBase(base, current, { page: "index", stashId: broken })).toThrow(expect.objectContaining({ code: "ambiguous" }));
  });

  it("a page + stashId read returns that fragment with only the exact record and its classes, even past the section cap", () => {
    const paras = ids(0, (el) => cls(el) === "text-sm" && el.tagName === "p");
    const last = paras.at(-1)!;
    // The section read of "many" is cut before its last paragraph.
    const section = readSiteBase(base, current, { page: "index", section: "many" });
    expect(section.truncated).toBe(true);
    expect(section.fragments[0]!.elements.some((e) => e.stashId === last)).toBe(false);
    const one = readSiteBase(base, current, { page: "index", stashId: last });
    expect(one.truncated).toBeUndefined();
    expect(one.fragments).toEqual([{ page: "index", part: "section", key: "many", name: "Many", elements: [{ stashId: last, tag: "p", text: `Paragraph 299 ${"x".repeat(80)}`, href: null, alt: null, classes: "text-sm" }] }]);
    // The h1 of f6's shape: decoded text and the complete kept class list, in order.
    const h1 = byTag("h1")[0]!;
    expect(readSiteBase(base, current, { page: "index", stashId: h1 }).fragments[0]!.elements).toEqual([
      { stashId: h1, tag: "h1", text: "Hi & welcome", href: null, alt: null, classes: "font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl text-white" },
    ]);
    // A shared header element read on the about page: the about copy's own id, the header fragment.
    const aboutLink = ids(1, (el) => el.tagName === "a" && cls(el) === "text-[#F5EDE3] hover:text-white")[0]!;
    expect(readSiteBase(base, current, { page: "about", stashId: aboutLink }).fragments).toEqual([
      { page: "about", part: "header", key: null, name: null, elements: [{ stashId: aboutLink, tag: "a", text: "Home", href: "index.html", alt: null, classes: "text-[#F5EDE3] hover:text-white" }] },
    ]);
  });

  it("a section read lists every mapped element, textless roots too, with classes; a clipped class list is marked at a token boundary", () => {
    const grid = readSiteBase(base, current, { page: "index", section: "grid" });
    const els = grid.fragments[0]!.elements;
    expect(els.map((e) => e.tag)).toEqual(["section", "div", "p", "p"]);
    expect(els[0]).toEqual({ stashId: byClass("grid")[0], tag: "section", text: null, href: null, alt: null, classes: "grid gap-4", removable: false });
    expect(els[1]).toEqual({ stashId: byClass("p-2")[0], tag: "div", text: null, href: null, alt: null, classes: "p-2" });
    expect(els[2]).toMatchObject({ tag: "p", text: "a", classes: "" });
    const long = els[3]!;
    const all = [...longClasses, ...manyClasses].slice(0, 120).join(" ");
    expect(all.length).toBeGreaterThan(1024);
    expect(long.classes!.length).toBeLessThanOrEqual(1024);
    expect(all.startsWith(long.classes! + " ")).toBe(true); // whole tokens only
    expect(long).toMatchObject({ clipped: true, classesClipped: true, text: "Long" });
    // The same 1,024-character cut in an exact read: re-reading by stashId shows no more (review N1).
    expect(readSiteBase(base, current, { page: "index", stashId: long.stashId }).fragments[0]!.elements[0]).toEqual(long);
    // Page and whole-site reads omit classes and img stash refs. Plain textless roots are skipped.
    const page = readSiteBase(base, current, { page: "index" });
    const flat = page.fragments.flatMap((f) => f.elements);
    expect(flat.some((e) => "classes" in e || "media" in e || "classesClipped" in e)).toBe(false);
    expect(flat.some((e) => e.stashId === byClass("grid")[0])).toBe(false);
  });

  it("an img shows its canonical stash ref (with part) confirmed by the binding, with its public address; an unbound one shows null", () => {
    const hero = readSiteBase(base, current, { page: "index", section: "hero" });
    const imgs = hero.fragments[0]!.elements.filter((e) => e.tag === "img");
    expect(imgs.map((e) => e.media)).toEqual(["stash:img_a#assets[0]", ...(imgs.length > 1 ? [null] : [])]);
    expect(imgs[0]!.resolved).toMatchObject({kind:"image", src:expect.stringMatching(/^media\/m-.*\.png$/)});
    const privateFields = structuredClone(hero);
    for (const frag of privateFields.fragments) for (const el of frag.elements) {
      if (el.resolved) el.resolved.src = "";
    }
    expect(JSON.stringify(privateFields)).not.toContain("media/");
    // Non-images carry no media field.
    expect(hero.fragments[0]!.elements.filter((e) => e.tag !== "img").some((e) => "media" in e)).toBe(false);
    expect(resolverCalls).toBe(0);
  });

  it("theme: palette, fonts by role, emitted hex colours (shared once, ambiguous counted, non-colour hashes excluded) and named tokens with places", () => {
    const { theme } = readSiteBase(base, current, { page: "about" });
    expect(theme.palette).toEqual(["#1C1410", "#F5EDE3"]);
    expect(theme.fonts).toEqual([{ itemId: "font_display", role: "display" }, { itemId: "font_body", role: "body" }]);
    // #C2562B: nav bg, gradient stop, the repaired (ambiguous) paragraph. #F5EDE3: two header links + footer, once each.
    expect(theme.colors).toEqual([
      { rgb: "#C2562B", count: 3, unverified: true }, // one use is the ambiguous paragraph: a recolor refuses it
      { rgb: "#F5EDE3", count: 3 },
      { rgb: "#1C1410", count: 1 },
      { rgb: "#8A6A4F", count: 1, unverified: true }, // a shadow fallback: a recolor refuses it (review B3)
    ]);
    expect(JSON.stringify(theme)).not.toContain("123456");
    expect(theme.named).toEqual([
      { token: "text-white", count: 2, places: [{ page: "index", section: "@header" }, { page: "index", section: "hero" }] },
      { token: "hover:text-white", count: 1, places: [{ page: "index", section: "@header" }] },
      { token: "text-stone-900", count: 1, places: [{ page: "about", section: "team" }] },
    ]);
    expect(theme.truncated).toBeUndefined();
    // Same record on every read, filtered or not.
    expect(readSiteBase(base, current).theme).toEqual(theme);
    expect(readSiteBase(base, current, { page: "index", stashId: byTag("h1")[0]! }).theme).toEqual(theme);
    expect(Buffer.byteLength(JSON.stringify(theme))).toBeLessThanOrEqual(2048);
  });

  it("the server read bound counts the theme record", () => {
    const whole = readSiteBase(base, current);
    expect(whole.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(whole))).toBeLessThanOrEqual(SITE_READ_MAX_BYTES + 1024);
    const records = JSON.stringify({ pages: whole.pages, fragments: whole.fragments, theme: whole.theme });
    expect(Buffer.byteLength(records)).toBeLessThanOrEqual(SITE_READ_MAX_BYTES);
  });

  it("read classes agree with the writer: removing a read token is accepted, adding it again is no_effect, the read media ref is no_effect", async () => {
    const h1 = byTag("h1")[0]!;
    const rec = readSiteBase(base, current, { page: "index", stashId: h1 }).fragments[0]!.elements[0]!;
    const img = readSiteBase(base, current, { page: "index", section: "hero" }).fragments[0]!.elements.find((e) => e.tag === "img" && e.media)!;
    const input = { ...common(), spec: SPEC, bindings: base.bindings, current, outDir: join(root, "w") };
    await expect(writeSiteChange({ ...input, ops: [{ op: "class", page: "index", stashId: h1, add: [rec.classes!.split(" ")[1]!] }] })).rejects.toMatchObject({ code: "no_effect" });
    await expect(writeSiteChange({ ...input, ops: [{ op: "media", page: "index", stashId: img.stashId, src: img.media! }] })).rejects.toMatchObject({ code: "no_effect" });
    const ok = await writeSiteChange({ ...input, outDir: join(root, "w2"), ops: [{ op: "class", page: "index", stashId: h1, remove: ["max-w-3xl"] }] });
    expect(ok.unchanged).toBeFalsy();
  });
});

describe("S3b-3b theme record limits (engine)", () => {
  it("over-cap: >24 colours, >12 named, >6 places and the 2 KB bound are all marked truncated; counts are never changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-read-theme-"));
    try {
      const hexes = Array.from({ length: 30 }, (_, i) => `#${(0x100000 + i * 0x010101).toString(16).toUpperCase()}`);
      const named = ["white", "black", ...["slate", "gray", "zinc", "neutral", "stone", "red", "orange", "amber", "yellow", "lime", "green"].map((c) => `${c}-500`)];
      const sections = Array.from({ length: 8 }, (_, s) => ({
        key: `s${s}`,
        name: `S${s}`,
        html: `<div class="${hexes.map((h, i) => (i <= s + 22 ? `text-[${h}]` : "")).join(" ")}"><p class="${named.map((n) => `bg-${n}`).join(" ")} ${s === 0 ? "md:hover:focus-visible:group-hover:peer-focus:first:last:odd:bg-white" : ""}">x</p></div>`,
      }));
      const spec = SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections }] });
      const built = await buildSite({ mediaDir: join(dir, "media"), resolveMedia: () => null, fonts: [], defaultFont: null, spec, outDir: join(dir, "r1") });
      const cur = built.pages.map((p) => ({ ...p, html: readFileSync(join(dir, "r1", p.file), "utf8") }));
      const { theme } = readSiteBase({ ...verifySiteBase({ spec, bindings: built.bindings, current: cur }), css: readFileSync(join(dir, "r1", "styles.css"), "utf8") }, cur);
      expect(theme.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(theme))).toBeLessThanOrEqual(2048);
      expect(theme.colors.length).toBeLessThanOrEqual(24);
      expect(theme.named.length).toBeLessThanOrEqual(12);
      for (const n of theme.named) {
        expect(n.places.length).toBeLessThanOrEqual(6);
        expect(n.count).toBe(n.token.startsWith("md:") ? 1 : 8); // true use counts, even when places were cut
      }
      // The most used colours come first and keep their true counts.
      expect(theme.colors[0]).toEqual({ rgb: hexes[0]!, count: 8 });
      expect(theme.palette).toEqual(["#111111"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Build one spec in a temp dir and return a read base with its compiled CSS. */
async function built(spec: SiteSpec) {
  const dir = mkdtempSync(join(tmpdir(), "stash-read-review-"));
  const common = { mediaDir: join(dir, "media"), resolveMedia: () => null, fonts: [], defaultFont: null };
  const b = await buildSite({ ...common, spec, outDir: join(dir, "r1") });
  const cur = b.pages.map((p) => ({ ...p, html: readFileSync(join(dir, "r1", p.file), "utf8") }));
  const base = { ...verifySiteBase({ spec, bindings: b.bindings, current: cur }), css: readFileSync(join(dir, "r1", "styles.css"), "utf8") };
  const id = (tag: string) => [...elementRecords(cur[0]!.html)].filter(([, r]) => r.el.tagName === tag).at(-1)![0];
  return { dir, cur, base, id, common, bindings: b.bindings, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const cjk = (n: number, from = 0x4e00) => Array.from({ length: n }, (_, i) => String.fromCodePoint(from + (i % 2000))).join("");

describe("review fix batch (engine)", () => {
  it("B1: an exact read of the last of 24 multibyte sections keeps its element: summaries go first, then text by bytes", async () => {
    const sections = Array.from({ length: 24 }, (_, i) => ({ key: `s${i}`, name: cjk(80, 0x4e00 + i * 80), html: i === 23 ? `<h1 class="text-5xl">${cjk(5000)}</h1>` : `<p>x</p>` }));
    const f = await built(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections }] }));
    try {
      const h1 = f.id("h1");
      const read = readSiteBase(f.base, f.cur, { page: "index", stashId: h1 });
      expect(read.truncated).toBeUndefined();
      expect(read.fragments).toHaveLength(1);
      expect(read.fragments[0]!.elements).toEqual([{ stashId: h1, tag: "h1", text: cjk(5000), href: null, alt: null, classes: "text-5xl" }]);
      expect(read.pages[0]!.sectionsOmitted).toBeGreaterThan(0);
      expect(read.pages[0]!.sections.length + read.pages[0]!.sectionsOmitted!).toBe(24);
      expect(Buffer.byteLength(JSON.stringify({ pages: read.pages, fragments: read.fragments, theme: read.theme }))).toBeLessThanOrEqual(SITE_READ_MAX_BYTES - 2048);
      // A record too large alone: its text is cut by UTF-8 bytes and marked; the id and classes stay whole.
      const small = readSiteBase(f.base, f.cur, { page: "index", stashId: h1 }, 8000);
      const rec = small.fragments[0]!.elements[0]!;
      expect(rec).toMatchObject({ stashId: h1, classes: "text-5xl", clipped: true });
      expect(cjk(5000).startsWith(rec.text!)).toBe(true);
      expect(small.pages[0]!.sections).toEqual([]);
      expect(Buffer.byteLength(JSON.stringify({ pages: small.pages, fragments: small.fragments, theme: small.theme }))).toBeLessThanOrEqual(8000 - 2048);
    } finally {
      f.cleanup();
    }
  });

  it("B2: the theme counts only classes the compiled CSS defines, so mapping every reported colour succeeds in one call", async () => {
    const f = await built(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<h1 class="text-[#123456]/bogus bg-[#ABCDEF] text-white/bogus">Hello</h1>` }, { key: "broken", name: "Broken", html: `<p class="text-[#C2562B]">a<div>b</div></p>` }] }] }));
    try {
      const { theme } = readSiteBase(f.base, f.cur);
      // A colour on an element with an ambiguous source cannot be recolored either: it is marked, not mapped.
      expect(theme.colors).toEqual([{ rgb: "#ABCDEF", count: 1 }, { rgb: "#C2562B", count: 1, unverified: true }]);
      expect(theme.named).toEqual([]);
      const recolor = theme.colors.filter((c) => !c.unverified).map((c) => ({ from: c.rgb, to: "#112233" }));
      const r = await writeSiteChange({ ...f.common, spec: f.base.spec, bindings: f.bindings, current: f.cur, outDir: join(f.dir, "r2"), ops: [{ op: "palette", recolor }] });
      expect(r.unchanged).toBeFalsy();
    } finally {
      f.cleanup();
    }
  });

  it("V3: a class counts as compiled only when it heads a generated utility rule, not when its name is quoted or nested", async () => {
    for (const html of [`<p class="divide-x-white before:content-['.divide-x-white']">Hi</p>`, `<p class="divide-x-white [&_.divide-x-white]:p-4">Hi</p>`]) {
      const f = await built(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }] }));
      try {
        expect(readSiteBase(f.base, f.cur).theme.named.map((n) => n.token)).not.toContain("divide-x-white");
      } finally {
        f.cleanup();
      }
    }
  });

  it("V3: a stylesheet with no utility rule is still compiler output: an uncompiled colour is not listed", async () => {
    const f = await built(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<p class="bg-[#abc]/bogus">Hi</p>` }] }] }));
    try {
      expect(readSiteBase(f.base, f.cur).theme).toMatchObject({ colors: [], named: [] });
    } finally {
      f.cleanup();
    }
  });

  it("V3: missing CSS or CSS that is not compiler output lists no named token and no colour as verified", async () => {
    const f = await built(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<h1 class="bg-[#ABCDEF] text-white text-white/bogus">Hello</h1>` }] }] }));
    try {
      expect(readSiteBase(f.base, f.cur).theme.named.map((n) => n.token)).toEqual(["text-white"]);
      for (const css of [null, "/*wrong*/ .bg-\\[\\#ABCDEF\\] {color:#ABCDEF}"]) {
        const { theme } = readSiteBase({ ...f.base, css }, f.cur);
        expect(theme.named).toEqual([]);
        expect(theme.colors.length).toBeGreaterThan(0);
        expect(theme.colors.every((c) => c.unverified)).toBe(true);
      }
    } finally {
      f.cleanup();
    }
  });

  it("W1: mandatory fields over 2 KB drop whole records from the end and mark truncated; ids are never shortened", async () => {
    const fonts = [0x4e00, 0x5000, 0x5200].map((at) => cjk(200, at));
    const palette = Array.from({ length: 12 }, (_, i) => `#${(0x10101000 + i).toString(16).toUpperCase()}`);
    const f = await built(SiteSpecSchema.parse({ title: "T", palette, fontItemIds: fonts, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>x</p>" }] }] }));
    try {
      const { theme } = readSiteBase(f.base, f.cur);
      expect(Buffer.byteLength(JSON.stringify(theme))).toBeLessThanOrEqual(2048);
      expect(theme.truncated).toBe(true);
      expect(theme.fonts.length).toBeLessThan(3);
      theme.fonts.forEach((x, i) => expect(x.itemId).toBe(fonts[i]));
      expect(SiteReadThemeSchema.safeParse(theme).success).toBe(true);
      // The schema (and so the tool) checks the limit on its own.
      const whole = { ...theme, fonts: fonts.map((itemId, i) => ({ itemId, role: (["display", "body", "extra"] as const)[i]! })), palette };
      expect(SiteReadThemeSchema.safeParse(whole).success).toBe(false);
    } finally {
      f.cleanup();
    }
  });
});
