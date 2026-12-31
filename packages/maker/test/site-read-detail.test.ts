import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SITE_READ_MAX_BYTES, SiteReadThemeSchema, SiteSpecSchema, type SiteSpec } from "@stash/schema";
import { readSiteBase, verifySiteBase, writeSiteChange, type SiteRevPage } from "../src/site";
import { elementRecords } from "../src/site/write";
import { buildRev, tmpDir } from "./site-browser";

const longClasses = Array.from({ length: 80 }, (_, i) => `mt-[${i + 1}px]`);
const manyClasses = Array.from({ length: 110 }, (_, i) => `hover:min-w-[${1000 + i}px]`);
const SPEC: SiteSpec = SiteSpecSchema.parse({
  title: "Detail", palette: ["#1C1410", "#F5EDE3"], fontItemIds: ["font_display", "font_body"],
  header: { html: `<nav class="bg-[#C2562B] text-white flex"><a href="index" class="text-[#F5EDE3] hover:text-white">Home</a><a href="about" class="text-[#f5ede3]">About</a></nav>` },
  footer: { html: `<p class="text-[#F5EDE3]/70 text-sm">Made</p>` },
  pages: [
    { path: "index", title: "Home", sections: [
      { key: "hero", name: "Hero", html: `<section class="bg-[#1C1410] p-8"><h1 class="font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl text-white">Hi &amp; welcome</h1><img src="stash:img_a#assets[0]" class="w-full" alt="A"><img src="stash:img_gone" alt="Gone"><div class="h-4 bg-[radial-gradient(circle,#C2562B55,transparent)]"></div><p class="content-['#123456'] bg-p1 shadow-[0_8px_30px_#8A6A4F]">Tag</p></section>` },
      { key: "grid", name: "Grid", html: `<section class="grid gap-4"><div class="p-2"><p>a</p></div><p class="${longClasses.join(" ")} ${manyClasses.join(" ")}">Long</p></section>` },
      { key: "broken", name: "Broken", html: `<p class="text-[#C2562B]">a<div>b</div></p>` },
      { key: "many", name: "Many", html: Array.from({ length: 300 }, (_, i) => `<p class="text-sm">Paragraph ${i} ${"x".repeat(80)}</p>`).join("") },
      { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p>` },
    ] },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2 class="text-stone-900">Team</h2>` }] },
  ],
});

let root = "", current: SiteRevPage[] = [], base: ReturnType<typeof verifySiteBase> & { css: string | null }, resolverCalls = 0;
const common = () => ({ mediaDir: join(root, "media"), resolveMedia: (ref: { itemId: string }) => { resolverCalls++; return ref.itemId === "img_a" ? { file: join(root, "a.png"), bytes: 5 } : null; }, fonts: [], defaultFont: null });
beforeAll(async () => {
  root = tmpDir("stash-read-detail-");
  writeFileSync(join(root, "a.png"), "aaaaa");
  const b = await buildRev(SPEC, { root, resolveMedia: common().resolveMedia });
  current = b.current; resolverCalls = 0;
  base = { ...verifySiteBase({ spec: SPEC, bindings: b.out.bindings, current }), css: b.css() };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ids = (pi: number, pred: (el: { tagName: string; attrs: { name: string; value: string }[] }) => boolean) => [...elementRecords(current[pi]!.html)].filter(([, r]) => pred(r.el)).map(([id]) => id);
const cls = (el: { attrs: { name: string; value: string }[] }) => el.attrs.find((a) => a.name === "class")?.value ?? "";
const byTag = (tag: string, pi = 0) => ids(pi, (el) => el.tagName === tag);
const byClass = (needle: string, pi = 0) => ids(pi, (el) => cls(el).split(" ").includes(needle));
const cjk = (n: number, from = 0x4e00) => Array.from({ length: n }, (_, i) => String.fromCodePoint(from + (i % 2000))).join("");

async function withBuilt<T>(spec: SiteSpec, fn: (f: Awaited<ReturnType<typeof buildRev>> & { base: ReturnType<typeof verifySiteBase> & { css: string | null }; id: (tag: string) => string }) => Promise<T> | T): Promise<T> {
  const b = await buildRev(spec);
  try {
    const bb = { ...verifySiteBase({ spec, bindings: b.out.bindings, current: b.current }), css: b.css() };
    const id = (tag: string) => [...elementRecords(b.current[0]!.html)].filter(([, r]) => r.el.tagName === tag).at(-1)![0];
    return await fn({ ...b, base: bb, id });
  } finally { rmSync(b.root, { recursive: true, force: true }); }
}

describe("a read or an edit that names a page or section the site does not have", () => {
  const edit = (spec: SiteSpec, b: { bindings: typeof base.bindings; current: SiteRevPage[] }, ops: Parameters<typeof writeSiteChange>[0]["ops"]) => writeSiteChange({ ...common(), spec, bindings: b.bindings, current: b.current, outDir: join(root, "refused"), ops });

  it("lists the ones it has, header and footer included for a read", async () => {
    expect(() => readSiteBase(base, current, { page: "index", section: "team" })).toThrow(expect.objectContaining({ code: "no_section", message: 'no section "team" on page "index": page "index" has "@header", "@footer", "hero", "grid", "broken", "many", "work"' }));
    expect(() => readSiteBase(base, current, { page: "home" })).toThrow(expect.objectContaining({ code: "bad_page", message: 'no page "home" in this site: the site has "index", "about"' }));
    const b = { bindings: base.bindings, current };
    await expect(edit(SPEC, b, [{ op: "remove_section", key: "gird" }])).rejects.toMatchObject({ code: "no_section", message: 'no section "gird" in this site: page "index" has "hero", "grid", "broken", "many", "work"; page "about" has "team"' });
    await expect(edit(SPEC, b, [{ op: "remove_element", page: "home", stashId: byTag("h1")[0]! }])).rejects.toMatchObject({ code: "bad_page", message: 'no page "home": the site has "index", "about"' });
  });

  it("asks for a rebuild only when no section has a key, and cuts a long list short", async () => {
    const page = (sections: SiteSpec["pages"][number]["sections"]) => SiteSpecSchema.parse({ title: "T", palette: ["#111111", "#EEEEEE"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections }] });
    const bare = page([{ name: "One", html: "<p>One</p>" }]);
    await withBuilt(bare, (f) => expect(edit(bare, { bindings: f.base.bindings, current: f.current }, [{ op: "section", key: "one", html: "<p>Two</p>" }])).rejects.toMatchObject({ code: "no_section", message: expect.stringMatching(/have no keys; build the whole site with keys first$/) }));
    // four pages of 12 sections: 30 keys are named in all, and the rest are counted
    const pages = Array.from({ length: 4 }, (_, p) => ({ path: p ? `p${p}` : "index", title: "P", sections: Array.from({ length: 12 }, (_, i) => ({ key: `k${p}-${i}`, name: "S", html: "<p>S</p>" })) }));
    const wide = SiteSpecSchema.parse({ title: "T", palette: ["#111111", "#EEEEEE"], fontItemIds: [], pages });
    await withBuilt(wide, async (f) => {
      const said: string = await edit(wide, { bindings: f.base.bindings, current: f.current }, [{ op: "remove_section", key: "gone" }]).then(() => "", (e: Error) => e.message);
      expect(said.match(/"k\d-\d+"/g)).toHaveLength(30);
      expect(said).toMatch(/page "p2" has "k2-0", .*"k2-5" and 6 more; page "p3" has 12 more/);
    });
  });
});

describe("detail read & theme projection", () => {
  it("refuses invalid filters, wrapper and ambiguous ids", () => {
    const h1 = byTag("h1")[0]!, wrapper = [...base.site.fragments[0]!.values()].find((f) => f.wrapper)!.wrapper!;
    expect(() => readSiteBase(base, current, { stashId: h1 })).toThrow(expect.objectContaining({ code: "bad_page", message: expect.stringMatching(/stashId filter needs its page/) }));
    expect(() => readSiteBase(base, current, { section: "hero" })).toThrow(expect.objectContaining({ code: "bad_page", message: expect.stringMatching(/section filter needs its page/) }));
    expect(() => readSiteBase(base, current, { page: "index", section: "hero", stashId: h1 })).toThrow(expect.objectContaining({ code: "bad_value", message: expect.stringMatching(/section or stashId, not both/) }));
    expect(() => readSiteBase(base, current, { page: "index", stashId: "s9zzz" })).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(() => readSiteBase(base, current, { page: "index", stashId: wrapper })).toThrow(expect.objectContaining({ code: "wrapper" }));
    expect(() => readSiteBase(base, current, { page: "index", stashId: byClass("text-[#C2562B]")[0]! })).toThrow(expect.objectContaining({ code: "ambiguous" }));
  });

  it("reads exact stashId past cap, section roots/classes with boundary clipping, img refs, theme and writer parity", async () => {
    const last = ids(0, (el) => cls(el) === "text-sm" && el.tagName === "p").at(-1)!;
    const sec = readSiteBase(base, current, { page: "index", section: "many" });
    expect([sec.truncated, sec.fragments[0]!.elements.some((e) => e.stashId === last)]).toEqual([true, false]);
    const one = readSiteBase(base, current, { page: "index", stashId: last });
    expect(one.truncated).toBeUndefined();
    expect(one.fragments).toEqual([{ page: "index", part: "section", key: "many", name: "Many", elements: [{ stashId: last, tag: "p", text: `Paragraph 299 ${"x".repeat(80)}`, href: null, alt: null, classes: "text-sm" }] }]);
    const h1 = byTag("h1")[0]!;
    expect(readSiteBase(base, current, { page: "index", stashId: h1 }).fragments[0]!.elements).toEqual([{ stashId: h1, tag: "h1", text: "Hi & welcome", href: null, alt: null, classes: "font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl text-white" }]);
    const aboutLink = ids(1, (el) => el.tagName === "a" && cls(el) === "text-[#F5EDE3] hover:text-white")[0]!;
    expect(readSiteBase(base, current, { page: "about", stashId: aboutLink }).fragments).toEqual([{ page: "about", part: "header", key: null, name: null, elements: [{ stashId: aboutLink, tag: "a", text: "Home", href: "index.html", alt: null, classes: "text-[#F5EDE3] hover:text-white" }] }]);

    const els = readSiteBase(base, current, { page: "index", section: "grid" }).fragments[0]!.elements;
    expect(els.map((e) => e.tag)).toEqual(["section", "div", "p", "p"]);
    expect(els[0]).toEqual({ stashId: byClass("grid")[0], tag: "section", text: null, href: null, alt: null, classes: "grid gap-4", removable: false });
    expect(els[1]).toEqual({ stashId: byClass("p-2")[0], tag: "div", text: null, href: null, alt: null, classes: "p-2" });
    expect(els[2]).toMatchObject({ tag: "p", text: "a", classes: "" });
    const long = els[3]!, all = [...longClasses, ...manyClasses].slice(0, 120).join(" ");
    expect([all.length > 1024, long.classes!.length <= 1024, all.startsWith(long.classes! + " ")]).toEqual([true, true, true]);
    expect(long).toMatchObject({ clipped: true, classesClipped: true, text: "Long" });
    expect(readSiteBase(base, current, { page: "index", stashId: long.stashId }).fragments[0]!.elements[0]).toEqual(long);
    const flat = readSiteBase(base, current, { page: "index" }).fragments.flatMap((f) => f.elements);
    expect([flat.some((e) => "classes" in e || "media" in e || "classesClipped" in e), flat.some((e) => e.stashId === byClass("grid")[0])]).toEqual([false, false]);

    const hero = readSiteBase(base, current, { page: "index", section: "hero" });
    const imgs = hero.fragments[0]!.elements.filter((e) => e.tag === "img");
    expect(imgs.map((e) => e.media)).toEqual(["stash:img_a#assets[0]", ...(imgs.length > 1 ? [null] : [])]);
    expect(imgs[0]!.resolved).toMatchObject({ kind: "image", src: expect.stringMatching(/^media\/m-.*\.png$/) });
    const priv = structuredClone(hero);
    for (const f of priv.fragments) for (const e of f.elements) if (e.resolved) e.resolved.src = "";
    expect([JSON.stringify(priv).includes("media/"), hero.fragments[0]!.elements.filter((e) => e.tag !== "img").some((e) => "media" in e), resolverCalls]).toEqual([false, false, 0]);

    const { theme } = readSiteBase(base, current, { page: "about" });
    expect(theme).toEqual({
      palette: ["#1C1410", "#F5EDE3"],
      fonts: [{ itemId: "font_display", role: "display" }, { itemId: "font_body", role: "body" }],
      colors: [{ rgb: "#C2562B", count: 3, unverified: true }, { rgb: "#F5EDE3", count: 3 }, { rgb: "#1C1410", count: 1 }, { rgb: "#8A6A4F", count: 1, unverified: true }],
      named: [
        { token: "text-white", count: 2, places: [{ page: "index", section: "@header" }, { page: "index", section: "hero" }] },
        { token: "hover:text-white", count: 1, places: [{ page: "index", section: "@header" }] },
        { token: "text-stone-900", count: 1, places: [{ page: "about", section: "team" }] },
      ],
    });
    expect([JSON.stringify(theme).includes("123456"), Buffer.byteLength(JSON.stringify(theme)) <= 2048]).toEqual([false, true]);
    expect(readSiteBase(base, current).theme).toEqual(theme);
    expect(readSiteBase(base, current, { page: "index", stashId: h1 }).theme).toEqual(theme);

    const whole = readSiteBase(base, current);
    expect([whole.truncated, Buffer.byteLength(JSON.stringify(whole)) <= SITE_READ_MAX_BYTES + 1024, Buffer.byteLength(JSON.stringify({ pages: whole.pages, fragments: whole.fragments, theme: whole.theme })) <= SITE_READ_MAX_BYTES]).toEqual([true, true, true]);

    const rec = readSiteBase(base, current, { page: "index", stashId: h1 }).fragments[0]!.elements[0]!;
    const imgEl = imgs.find((e) => e.media)!;
    const input = { ...common(), spec: SPEC, bindings: base.bindings, current, outDir: join(root, "w") };
    await expect(writeSiteChange({ ...input, ops: [{ op: "class", page: "index", stashId: h1, add: [rec.classes!.split(" ")[1]!] }] })).rejects.toMatchObject({ code: "no_effect" });
    await expect(writeSiteChange({ ...input, ops: [{ op: "media", page: "index", stashId: imgEl.stashId, src: imgEl.media! }] })).rejects.toMatchObject({ code: "no_effect" });
    expect((await writeSiteChange({ ...input, outDir: join(root, "w2"), ops: [{ op: "class", page: "index", stashId: h1, remove: ["max-w-3xl"] }] })).unchanged).toBeFalsy();
  });

  it("enforces theme limits, B1 exact multibyte clipping, B2/V3 compiled-only rules, and W1 2KB drop", async () => {
    const hexes = Array.from({ length: 30 }, (_, i) => `#${(0x100000 + i * 0x010101).toString(16).toUpperCase()}`);
    const named = ["white", "black", ...["slate", "gray", "zinc", "neutral", "stone", "red", "orange", "amber", "yellow", "lime", "green"].map((c) => `${c}-500`)];
    await withBuilt(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: Array.from({ length: 8 }, (_, s) => ({ key: `s${s}`, name: `S${s}`, html: `<div class="${hexes.map((h, i) => (i <= s + 22 ? `text-[${h}]` : "")).join(" ")}"><p class="${named.map((n) => `bg-${n}`).join(" ")} ${s === 0 ? "md:hover:focus-visible:group-hover:peer-focus:first:last:odd:bg-white" : ""}">x</p></div>` })) }] }), ({ base: b, current: cur }) => {
      const { theme } = readSiteBase(b, cur);
      expect([theme.truncated, Buffer.byteLength(JSON.stringify(theme)) <= 2048, theme.colors.length <= 24, theme.named.length <= 12, theme.colors[0], theme.palette]).toEqual([true, true, true, true, { rgb: hexes[0]!, count: 8 }, ["#111111"]]);
      for (const n of theme.named) expect([n.places.length <= 6, n.count]).toEqual([true, n.token.startsWith("md:") ? 1 : 8]);
    });

    await withBuilt(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: Array.from({ length: 24 }, (_, i) => ({ key: `s${i}`, name: cjk(80, 0x4e00 + i * 80), html: i === 23 ? `<h1 class="text-5xl">${cjk(5000)}</h1>` : `<p>x</p>` })) }] }), ({ base: b, current: cur, id }) => {
      const h1 = id("h1"), read = readSiteBase(b, cur, { page: "index", stashId: h1 });
      expect([read.truncated, read.fragments.length, read.pages[0]!.sectionsOmitted! > 0, read.pages[0]!.sections.length + read.pages[0]!.sectionsOmitted!]).toEqual([undefined, 1, true, 24]);
      expect(read.fragments[0]!.elements).toEqual([{ stashId: h1, tag: "h1", text: cjk(5000), href: null, alt: null, classes: "text-5xl" }]);
      expect(Buffer.byteLength(JSON.stringify({ pages: read.pages, fragments: read.fragments, theme: read.theme }))).toBeLessThanOrEqual(SITE_READ_MAX_BYTES - 2048);
      const small = readSiteBase(b, cur, { page: "index", stashId: h1 }, 8000), rec = small.fragments[0]!.elements[0]!;
      expect(rec).toMatchObject({ stashId: h1, classes: "text-5xl", clipped: true });
      expect([cjk(5000).startsWith(rec.text!), small.pages[0]!.sections, Buffer.byteLength(JSON.stringify({ pages: small.pages, fragments: small.fragments, theme: small.theme })) <= 8000 - 2048]).toEqual([true, [], true]);
    });

    await withBuilt(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<h1 class="text-[#123456]/bogus bg-[#ABCDEF] text-white/bogus">Hello</h1>` }, { key: "broken", name: "Broken", html: `<p class="text-[#C2562B]">a<div>b</div></p>` }] }] }), async ({ root: r, mediaDir, out, base: b, current: cur }) => {
      const { theme } = readSiteBase(b, cur);
      expect([theme.colors, theme.named]).toEqual([[{ rgb: "#ABCDEF", count: 1 }, { rgb: "#C2562B", count: 1, unverified: true }], []]);
      const recolor = theme.colors.filter((c) => !c.unverified).map((c) => ({ from: c.rgb, to: "#112233" }));
      expect((await writeSiteChange({ mediaDir, resolveMedia: () => null, fonts: [], defaultFont: null, spec: b.spec, bindings: out.bindings, current: cur, outDir: join(r, "r2"), ops: [{ op: "palette", recolor }] })).unchanged).toBeFalsy();
    });

    for (const html of [`<p class="divide-x-white before:content-['.divide-x-white']">Hi</p>`, `<p class="divide-x-white [&_.divide-x-white]:p-4">Hi</p>`]) {
      await withBuilt(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }] }), ({ base: b, current: cur }) => {
        expect(readSiteBase(b, cur).theme.named.map((n) => n.token)).not.toContain("divide-x-white");
      });
    }
    await withBuilt(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<p class="bg-[#abc]/bogus">Hi</p>` }] }] }), ({ base: b, current: cur }) => {
      expect(readSiteBase(b, cur).theme).toMatchObject({ colors: [], named: [] });
    });
    await withBuilt(SiteSpecSchema.parse({ title: "T", palette: ["#111111"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<h1 class="bg-[#ABCDEF] text-white text-white/bogus">Hello</h1>` }] }] }), ({ base: b, current: cur }) => {
      expect(readSiteBase(b, cur).theme.named.map((n) => n.token)).toEqual(["text-white"]);
      for (const css of [null, "/*wrong*/ .bg-\\[\\#ABCDEF\\] {color:#ABCDEF}"]) {
        const { theme } = readSiteBase({ ...b, css }, cur);
        expect([theme.named, theme.colors.length > 0, theme.colors.every((c) => c.unverified)]).toEqual([[], true, true]);
      }
    });

    const fonts = [0x4e00, 0x5000, 0x5200].map((at) => cjk(200, at)), palette = Array.from({ length: 12 }, (_, i) => `#${(0x10101000 + i).toString(16).toUpperCase()}`);
    await withBuilt(SiteSpecSchema.parse({ title: "T", palette, fontItemIds: fonts, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>x</p>" }] }] }), ({ base: b, current: cur }) => {
      const { theme } = readSiteBase(b, cur);
      expect([Buffer.byteLength(JSON.stringify(theme)) <= 2048, theme.truncated, theme.fonts.length < 3, SiteReadThemeSchema.safeParse(theme).success]).toEqual([true, true, true, true]);
      theme.fonts.forEach((x, i) => expect(x.itemId).toBe(fonts[i]));
      expect(SiteReadThemeSchema.safeParse({ ...theme, fonts: fonts.map((itemId, i) => ({ itemId, role: (["display", "body", "extra"] as const)[i]! })), palette }).success).toBe(false);
    });
  });

  it("marks translucent literal colours and translucent palette entries accurately", async () => {
    const themeOf = (html: string, palette = ["#111111"]) => withBuilt(SiteSpecSchema.parse({ title: "T", palette, fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }] }), ({ base: b, current: cur }) => SiteReadThemeSchema.parse(readSiteBase(b, cur).theme));
    const byRgb = (t: Awaited<ReturnType<typeof themeOf>>) => Object.fromEntries(t.colors.map((c) => [c.rgb, c]));
    expect(byRgb(await themeOf(`<section class="bg-[#FF6F5980] text-[#2548] border-[#F2E8CF]/50 outline-[#C6F432]/[0.4]"><h2 class="text-[#ABCDEF]/100 bg-[#123456ff]">Hi</h2></section>`))).toEqual({
      "#FF6F59": { rgb: "#FF6F59", count: 1, translucent: true }, "#225544": { rgb: "#225544", count: 1, translucent: true },
      "#F2E8CF": { rgb: "#F2E8CF", count: 1, translucent: true }, "#C6F432": { rgb: "#C6F432", count: 1, translucent: true },
      "#ABCDEF": { rgb: "#ABCDEF", count: 1 }, "#123456": { rgb: "#123456", count: 1 },
    });
    expect(byRgb(await themeOf(`<section class="bg-[#FF6F59]/[1.0] text-[#254441]/[100.0%] border-[#F2E8CF]/100"><h2 class="bg-[#ABCDEF]/[0.99] text-[#123456]/99 border-[#C6F432]/[99.5%]">Hi</h2></section>`))).toEqual({
      "#FF6F59": { rgb: "#FF6F59", count: 1 }, "#254441": { rgb: "#254441", count: 1 }, "#F2E8CF": { rgb: "#F2E8CF", count: 1 },
      "#ABCDEF": { rgb: "#ABCDEF", count: 1, translucent: true }, "#123456": { rgb: "#123456", count: 1, translucent: true }, "#C6F432": { rgb: "#C6F432", count: 1, translucent: true },
    });
    const tp = await themeOf(`<section class="bg-p1/50 text-p2/[0.4] border-p3/50"><h2 class="border-p3 text-p4/[1.0]">Hi</h2></section>`, ["#FF6F59", "#254441", "#F2E8CF", "#ABCDEF", "#123456"]);
    expect([tp.palette, tp.translucentPalette, tp.colors]).toEqual([["#FF6F59", "#254441", "#F2E8CF", "#ABCDEF", "#123456"], [0, 1], []]);
    expect("translucentPalette" in (await themeOf(`<section class="bg-p1"><h2>Hi</h2></section>`, ["#FF6F59"]))).toBe(false);
    expect(byRgb(await themeOf(`<section class="bg-[#FF6F59]/50"><h2 class="text-[#FF6F59]">Hi</h2></section>`))["#FF6F59"]).toEqual({ rgb: "#FF6F59", count: 2 });
  });
});
