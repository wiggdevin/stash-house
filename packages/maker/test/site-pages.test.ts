import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "parse5";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema, type SiteSpec } from "@stash/schema";
import { testChromium } from "./render-tools";
import { buildSite, canonicalSiteSpec, rebuildSiteSection, sanitizeFragment, sectionRange, SiteBuildError, specMediaRefs, writeSiteChange } from "../src/site";
import { elementRecords } from "../src/site/write";
import { buildRev, launchSiteBrowser, tmpDir } from "./site-browser";

const HEADER = `<header class="flex gap-4"><a href="index" class="font-bold">Logo</a><nav><a href="index">Home</a><a href="programs">Programs</a><a href="contact">Contact</a></nav></header>`;
const FOOTER = `<footer class="py-8"><p>Made here</p><a href="contact#anchor-form">Write to us</a></footer>`;
const threePages = (over: Partial<SiteSpec> = {}): SiteSpec => SiteSpecSchema.parse({
  title: "Trainer", palette: ["#111111", "#fafafa"], fontItemIds: [], header: { html: HEADER }, footer: { html: FOOTER },
  pages: [
    { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-top" class="p-8"><h1>Train</h1><a href="#anchor-why">Why</a></section>` }, { key: "why", name: "Why", html: `<section id="anchor-why"><h2>Why</h2><a href="programs#anchor-plans">Plans</a></section>` }] },
    { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: `<section id="anchor-plans"><h2>Plans</h2></section>` }] },
    { path: "contact", title: "Contact", sections: [{ key: "form", name: "Form", html: `<section id="anchor-form"><h2>Contact</h2></section>` }] },
  ], ...over,
});

function elements(html: string): { tag: string; attrs: Record<string, string>; inside: string[] }[] {
  const out: { tag: string; attrs: Record<string, string>; inside: string[] }[] = [];
  const walk = (n: any, inside: string[]) => {
    if (n.tagName) out.push({ tag: n.tagName, attrs: Object.fromEntries(n.attrs.map((a: any) => [a.name, a.value])), inside });
    for (const c of n.childNodes ?? []) walk(c, n.tagName ? [...inside, n.tagName] : inside);
  };
  walk(parse(html), []);
  return out;
}
const ids = (html: string) => elements(html).flatMap((e) => (e.attrs.id ? [e.attrs.id] : []));
let seq = 0;
const sanOpts = (extra: Record<string, unknown> = {}) => ({ nextId: () => `s0${(seq++).toString(36).padStart(3, "0")}`, pages: new Set(["index", "contact"]), media: () => null, ...extra });

describe("anchor ids, multi-page builds, canonical spec & section rebuilds", () => {
  it("sanitizer validates anchor-* ids, decoded values, drops forged attrs, skips dropped elements and honours taken ids", () => {
    expect(ids(sanitizeFragment(`<p id="anchor-ok">a</p><p id="contact">b</p><p id="anchor-">c</p><p id="ANCHOR-x">d</p><p id="anchor-${"a".repeat(33)}">e</p><p id="anchor-x y">f</p>`, sanOpts()).html)).toEqual(["anchor-ok"]);
    expect(sanitizeFragment(`<p class="p-4 bg-[url(x)]">a</p>`, sanOpts()).warnings.join()).toContain("removed unsafe class names, such as bg-[url(x)]");
    // A long class is safe but over the limit: the warning says so, with both numbers, and a repeat is dropped without a word.
    const long = `[transform:translateX(calc(${"var(--sc-p)*1px+".repeat(12)}0px))]`, r = sanitizeFragment(`<p class="p-4 ${long} p-4 bg-[url(x)]">a</p>`, sanOpts());
    expect(r.html).toContain('class="p-4"');
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toContain(`removed a class name of ${long.length} characters, over the limit of 160: [transform:translateX(`);
    expect(r.warnings[1]).toBe("removed unsafe class names, such as bg-[url(x)]");
    expect(sanitizeFragment(`<p class="p-4 p-4">a</p>`, sanOpts()).warnings).toEqual([]);
    expect(sanitizeFragment(`<p class="${Array.from({ length: 122 }, (_, i) => `w-[${i}px]`).join(" ")} w-[121px]">a</p>`, sanOpts()).warnings).toEqual(["removed 2 class names: one element holds at most 120"]);
    // Too long and unsafe is unsafe: shortening it would not save it. An example with nothing to show gives way to one that has.
    expect(sanitizeFragment(`<p class="[content:'${"a".repeat(160)}?']">a</p>`, sanOpts()).warnings).toEqual([`removed unsafe class names, such as [content:${"a".repeat(51)}`]);
    expect(sanitizeFragment(`<p class="; bg-[url(x)]">a</p>`, sanOpts()).warnings).toEqual(["removed unsafe class names, such as bg-[url(x)]"]);
    expect(sanitizeFragment(`<p class=";">a</p>`, sanOpts()).warnings).toEqual(["removed unsafe class names"]);
    const enc = sanitizeFragment(`<p id="&#97;nchor-enc">a</p><p id="anchor-x&quot;onclick=&quot;x">b</p><p id="anchor-x&#10;">c</p><p id="anchor-&lt;b&gt;">d</p>`, sanOpts());
    expect([ids(enc.html), enc.html.includes('id="anchor-enc"'), enc.html.includes("onclick"), enc.html.includes("&#")]).toEqual([["anchor-enc"], true, false, false]);
    const dup = sanitizeFragment(`<p id="Anchor-a">a</p><p id="anchor-B">b</p><p id="anchor-ok" id="anchor-two">c</p><p id="bad" id="anchor-late">d</p>`, sanOpts());
    expect([ids(dup.html), dup.html.includes("anchor-two"), dup.html.includes("anchor-late")]).toEqual([["anchor-ok"], false, false]);
    const forged = sanitizeFragment(`<nav><a href="index" aria-current="page" data-stash-id="s9zzz" data-stash-section="hero">Home</a></nav>`, sanOpts());
    expect([forged.html.includes("aria-current"), forged.html.includes("s9zzz"), forged.html.includes("data-stash-section"), forged.html.match(/data-stash-id=/g)?.length]).toEqual([false, false, false, 2]);
    expect(ids(sanitizeFragment(`<script id="anchor-a"></script><img id="anchor-b" src="https://x/y.png"><p id="anchor-a">kept</p>`, sanOpts()).html)).toEqual(["anchor-a"]);
    const taken = sanitizeFragment(`<p id="anchor-a">x</p><p id="anchor-b">y</p><p id="anchor-b">z</p>`, sanOpts({ ids: { taken: new Set(["anchor-a"]), page: "index" } }));
    expect(ids(taken.html)).toEqual(["anchor-b"]);
    expect(taken.warnings).toEqual(expect.arrayContaining([`page "index": id "anchor-a" is already used on this page; removed the second one`, `page "index": id "anchor-b" is already used on this page; removed the second one`]));
  });

  it("builds shared header/footer, aria-current, stable body stash ids, dedupe order, link warnings, scroll exclusion & media", async () => {
    const b = await buildRev(threePages());
    expect(b.out.warnings.filter((w) => /has no target|removed links/.test(w))).toEqual([]);
    for (const p of ["index", "programs", "contact"]) {
      const html = b.page(p);
      expect(elements(html).filter((e) => e.inside.at(-1) === "body").map((e) => e.tag)).toEqual(["header", "main", "footer"]);
      expect([html.includes("Logo"), html.includes("Made here")]).toEqual([true, true]);
      expect(elements(html).filter((e) => e.attrs["aria-current"]).map((e) => [e.attrs.href, e.attrs["aria-current"], e.inside.includes("nav")])).toEqual([[`${p}.html`, "page", true]]);
    }
    const wrapped = (await buildRev(threePages({ header: { html: `<nav><a href="index">Home</a></nav>` }, footer: { html: `<p>Plain</p>` } }))).page("index");
    expect([elements(wrapped).filter((e) => e.tag === "header").length, elements(wrapped).filter((e) => e.tag === "footer").length]).toEqual([1, 1]);
    expect(elements(wrapped).find((e) => e.tag === "header")!.attrs["data-stash-id"]).toMatch(/^s0/);

    const bodyNav = threePages();
    bodyNav.pages[0]!.sections.push({ name: "Body nav", html: `<nav><a href="index">Home</a></nav>` });
    expect(elements((await buildRev(bodyNav)).page("index")).filter((e) => e.attrs["aria-current"])).toHaveLength(1);
    const mainOf = (h: string) => h.slice(h.indexOf("<main>"), h.indexOf("</main>"));
    expect(mainOf(b.page("index"))).toBe(mainOf((await buildRev(threePages({ header: undefined, footer: undefined }))).page("index")));

    const hDup = await buildRev(threePages({ header: { html: `<header id="anchor-why"><nav><a href="index">Home</a></nav></header>` } }));
    expect([ids(hDup.page("index")).filter((i) => i === "anchor-why").length, elements(hDup.page("index")).find((e) => e.attrs.id === "anchor-why")!.tag]).toEqual([1, "header"]);
    expect(hDup.out.warnings).toContain(`page "index": id "anchor-why" is already used on this page; removed the second one`);

    for (const order of [0, 1]) {
      const a = { name: "A", html: `<p id="anchor-dup">first-a</p>` }, bb = { name: "B", html: `<p id="anchor-dup">first-b</p>` };
      const s = threePages({ header: undefined, footer: undefined });
      s.pages[2]!.sections = order ? [bb, a] : [a, bb];
      const html = (await buildRev(s)).page("contact");
      expect([ids(html).filter((i) => i === "anchor-dup").length, html.indexOf('id="anchor-dup"') < html.indexOf(order ? "first-b" : "first-a"), html.indexOf('id="anchor-dup"') > html.indexOf("<main>")]).toEqual([1, true, true]);
    }
    const fId = await buildRev(threePages({ footer: { html: `<footer id="anchor-end"><p>x</p></footer>` } }));
    for (const p of ["index", "programs", "contact"]) expect(ids(fId.page(p)).filter((i) => i === "anchor-end")).toHaveLength(1);

    const wId = threePages({ header: undefined, footer: undefined });
    wId.pages[1]!.sections = [{ name: "anchor plans", html: `<p>x</p>` }, { name: "B", html: `<p id="anchor-plans">y</p>` }];
    const wHtml = (await buildRev(wId)).page("programs");
    expect([ids(wHtml).filter((i) => i === "anchor-plans").length, elements(wHtml).find((e) => e.attrs.id === "anchor-plans")!.tag]).toEqual([1, "p"]);

    const miss = threePages();
    miss.pages[1]!.sections.push({ name: "Links", html: `<a href="#anchor-none">x</a><a href="contact#anchor-nope">y</a><a href="index#anchor-why">z</a>` });
    const mb = await buildRev(miss);
    expect(mb.out.warnings.filter((w) => w.includes("has no target"))).toEqual([`page "programs": link #anchor-none has no target`, `page "programs": link contact.html#anchor-nope has no target`]);
    expect(mb.page("programs")).toContain('href="#anchor-none"');

    const sc = threePages({ mode: "scroll", header: { html: `<header data-sc-in><nav><a href="index">Home</a></nav></header>` } });
    sc.pages[0]!.sections.push({ name: "Act", html: `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage"><p>x</p></div></section>` });
    const sb = await buildRev(sc), sHtml = sb.page("index");
    expect([sHtml.slice(sHtml.indexOf("<header"), sHtml.indexOf("</header>")).includes("data-sc-"), sHtml.includes('data-sc-act="pin"'), sb.out.warnings.some((w) => w.startsWith("header: removed data-sc-in"))]).toEqual([false, true, true]);

    const sMed = threePages({ header: { html: `<header><img src="stash:logo_1" alt="Logo"><nav><a href="index">Home</a></nav></header>` } });
    expect(specMediaRefs(sMed).map((r) => r.itemId)).toContain("logo_1");
    const root = tmpDir(), img = join(root, "logo.png");
    writeFileSync(img, "png");
    expect((await buildRev(sMed, { root, resolveMedia: (ref) => (ref.itemId === "logo_1" ? { file: img, bytes: 3 } : null) })).page("contact")).toMatch(/<img data-stash-id="s2\w+" src="media\/m-[0-9a-f]+\.png" alt="Logo">/);
  });

  it("canonicalSiteSpec renames first page to index, rewrites local links, and refuses duplicate paths before media", async () => {
    const hc = SiteSpecSchema.parse({
      title: "T", palette: [], fontItemIds: [],
      pages: [
        { path: "home", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-top"><a href="contact">C</a></section>` }] },
        { path: "contact", title: "Contact", sections: [{ key: "form", name: "Form", html: `<p><a href="home">Back</a> <a href="/home.html#anchor-top">Top</a> <a href="./home">Dot</a> <a href="homes">Other</a></p>` }] },
      ],
      header: { html: `<header><nav><a href="home">Home</a><a href="contact">Contact</a></nav></header>` },
      footer: { html: `<footer><a href="home#anchor-top">Top</a></footer>` },
    });
    const c = canonicalSiteSpec(hc);
    expect([c.pages.map((p) => p.path), c.pages[1]!.sections[0]!.html, c.header!.html, c.footer!.html, c.pages[0]!.sections[0]!.html]).toEqual([["index", "contact"], `<p><a href="index">Back</a> <a href="index#anchor-top">Top</a> <a href="index">Dot</a> <a href="homes">Other</a></p>`, `<header><nav><a href="index">Home</a><a href="contact">Contact</a></nav></header>`, `<footer><a href="index#anchor-top">Top</a></footer>`, hc.pages[0]!.sections[0]!.html]);
    const tp = threePages();
    expect(canonicalSiteSpec(tp)).toBe(tp);
    const b = await buildRev(hc);
    expect([b.out.pages.map((p) => p.path), b.page("contact").includes('href="index.html#anchor-top"'), b.out.warnings]).toEqual([["index", "contact"], true, ["Form: removed links that are not pages, anchors, mailto or http(s)"]]);

    const dup = threePages({ mode: "scroll" });
    dup.pages[2]!.path = "programs";
    dup.pages[0]!.sections.push({ name: "V", html: `<section data-sc-act="scrub" data-sc-span="2"><div data-sc-stage class="sc-stage"><video data-sc-scrub src="stash:vid"></video></div></section>` });
    const calls: string[] = [];
    await expect(buildSite({ spec: dup, outDir: join(tmpDir(), "r1"), mediaDir: join(tmpDir(), "media"), resolveMedia: () => (calls.push("media"), null), encodeScrub: async () => (calls.push("encode"), null), fonts: [], defaultFont: null })).rejects.toThrow(SiteBuildError);
    expect(calls).toEqual([]);
  });

  it("section rebuilds on multi-page sites preserve other pages/shared fragments, allocate monotonically, reserve parsed ids and check cross-page links", async () => {
    const replace = (s: SiteSpec, key: string, html: string): SiteSpec => ({ ...s, pages: s.pages.map((p) => ({ ...p, sections: p.sections.map((x) => (x.key === key ? { ...x, html } : x)) })) });
    const rb = (root: string, s: SiteSpec, key: string, current: { path: string; title: string; file: string; html: string }[], dir: string) =>
      rebuildSiteSection({ spec: s, key, current, outDir: join(root, dir), mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
    const shared = (h: string) => [h.slice(h.indexOf("<header"), h.indexOf("</header>")), h.slice(h.indexOf("<footer"), h.indexOf("</footer>"))];

    const v1 = await buildRev(threePages());
    await rb(v1.root, replace(threePages(), "plans", `<section id="anchor-plans" class="py-24"><h2>New plans</h2></section>`), "plans", v1.current, "r2");
    const r2 = (p: string) => readFileSync(join(v1.root, "r2", `${p}.html`), "utf8");
    expect([r2("programs").includes("New plans"), r2("index"), r2("contact"), shared(r2("programs"))]).toEqual([true, v1.current[0]!.html, v1.current[2]!.html, shared(v1.current[1]!.html)]);

    const s2 = replace(threePages(), "hero", `<section id="anchor-top"><h1>Hero two</h1></section>`);
    await rb(v1.root, s2, "hero", v1.current, "ra");
    const raCur = v1.current.map((p) => ({ ...p, html: readFileSync(join(v1.root, "ra", p.file), "utf8") }));
    await rb(v1.root, replace(s2, "why", `<section id="anchor-why"><h2>Why two</h2><p>More</p></section>`), "why", raCur, "rb");
    const rbHtml = readFileSync(join(v1.root, "rb", "index.html"), "utf8");
    const stash = (h: string) => elements(h).flatMap((e) => (e.attrs["data-stash-id"] ? [e.attrs["data-stash-id"]] : []));
    const above = (a: string, b: string) => { const old = new Set(stash(a)), fresh = stash(b).filter((id) => !old.has(id)); expect(fresh.length).toBeGreaterThan(0); expect(Math.min(...fresh.map((i) => parseInt(i.slice(2), 36)))).toBeGreaterThan(Math.max(...[...old].map((i) => parseInt(i.slice(2), 36)))); };
    expect(new Set(stash(rbHtml)).size).toBe(stash(rbHtml).length);
    above(v1.current[0]!.html, raCur[0]!.html);
    above(raCur[0]!.html, rbHtml);
    expect(shared(rbHtml)).toEqual(shared(v1.current[0]!.html));
    const hr1 = sectionRange(raCur[0]!.html, "hero")!, hr2 = sectionRange(rbHtml, "hero")!;
    expect(rbHtml.slice(hr2.start, hr2.end)).toBe(raCur[0]!.html.slice(hr1.start, hr1.end));

    const fake = threePages();
    fake.pages[0]!.sections[0]!.html = `<section id="anchor-top" class="p-8"><h1>Train</h1><p>write id="anchor-fake" in text</p><a href="#anchor-why">Why</a></section>`;
    const fb = await buildRev(fake);
    const fout = await rb(fb.root, replace(fake, "why", `<section id="anchor-top"><p id="anchor-new">x</p><p id="anchor-fake">kept</p></section>`), "why", fb.current, "r2");
    const fHtml = readFileSync(join(fb.root, "r2", "index.html"), "utf8"), fHero = sectionRange(fb.current[0]!.html, "hero")!;
    expect([ids(fHtml).filter((i) => i === "anchor-top").length, fHtml.slice(fHero.start, fHero.end), fout.warnings.some((w) => w.includes("anchor-fake"))]).toEqual([1, fb.current[0]!.html.slice(fHero.start, fHero.end), false]);
    expect(ids(fHtml)).toEqual(expect.arrayContaining(["anchor-new", "anchor-fake"]));
    expect(fout.warnings).toContain(`Why: page "index": id "anchor-top" is already used on this page; removed the second one`);

    const broken = await rb(v1.root, replace(threePages(), "plans", `<section><h2>No anchor now</h2></section>`), "plans", v1.current, "r-broken");
    expect(broken.warnings).toContain(`page "index": link programs.html#anchor-plans has no target`);
  });
});

describe("nav_hidden_phone warning", () => {
  const NAV_WARN = "nav_hidden_phone: the header hides every nav link at phone width; use a wrapping or scrolling link row";
  const WRAPPING = `<header class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3"><a href="index" class="font-bold">Studio</a><nav class="flex flex-wrap gap-x-4 gap-y-1"><a href="index">Home</a><a href="about">About</a><a href="contact">Contact</a><a href="index#anchor-work">Selected work</a></nav><a href="contact" class="rounded-md bg-p1 px-4 py-2 text-p2">Book a call</a></header>`;
  async function navSite(header: string) {
    const spec = SiteSpecSchema.parse({
      title: "Studio", palette: ["#111111", "#fafafa"], fontItemIds: [], header: { html: header },
      pages: [
        { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-work" class="p-8"><h1 class="text-5xl">Studio</h1><p>Intro text</p></section>` }] },
        { path: "about", title: "About", sections: [{ key: "about", name: "About", html: "<section><p>About us</p></section>" }] },
        { path: "contact", title: "Contact", sections: [{ key: "contact", name: "Contact", html: "<section><p>Say hello</p></section>" }] },
      ],
    });
    const b = await buildRev(spec);
    const pId = [...elementRecords(b.current[0]!.html)].find(([, r]) => r.el.tagName === "p")![0];
    const change = () => writeSiteChange({ mediaDir: b.mediaDir, resolveMedia: () => null, fonts: [], defaultFont: null, spec, bindings: b.out.bindings, current: b.current, outDir: join(b.root, "r2"), ops: [{ op: "text", page: "index", stashId: pId, text: "New intro" }] });
    return { ...b, change, cleanup: () => rmSync(b.root, { recursive: true, force: true }) };
  }

  it.each([
    [true, `<header class="flex items-center justify-between"><a href="index" class="font-bold">Studio</a><nav class="hidden md:flex gap-4"><a href="index">Home</a><a href="about">About</a><a href="contact">Contact</a></nav></header>`],
    [true, `<header class="flex items-center justify-between"><a href="index" class="font-bold">Studio</a><nav class="hidden md:flex gap-4"><a href="index">Home</a><a href="about">About</a></nav><a href="contact" class="rounded-md bg-p1 px-4 py-2 text-p2">Book a call</a></header>`],
    [true, `<header><nav class="flex gap-4"><a href="index" class="hidden md:inline">Home</a><span class="sr-only md:not-sr-only"><a href="about">About</a></span></nav></header>`],
    [false, WRAPPING],
    [false, `<header class="flex justify-between"><a href="index" class="hidden md:inline">Home</a><a href="about" class="hidden md:inline">About</a></header>`],
    [false, `<header><nav class="hidden md:flex"><a href="index">Home</a></nav></header>`],
    [false, `<header><nav class="md:hidden flex gap-4"><a href="index">Home</a><a href="about">About</a></nav></header>`],
  ])("warns=%s for header %#", async (warns, header) => {
    const s = await navSite(header);
    try {
      const r = await s.change();
      if (r.unchanged) throw new Error("expected a rev");
      expect(s.out.warnings.filter((w) => w === NAV_WARN)).toHaveLength(warns ? 1 : 0);
      expect(r.warnings.filter((w) => w === NAV_WARN)).toHaveLength(warns ? 1 : 0);
    } finally { s.cleanup(); }
  });

  it.skipIf(!testChromium())("wrapping header keeps every nav link on screen at 390, 820 and 1440", async () => {
    const s = await navSite(WRAPPING), browser = await launchSiteBrowser();
    try {
      const tab = await browser.newPage({ javaScriptEnabled: false });
      for (const width of [390, 820, 1440]) {
        await tab.setViewportSize({ width, height: 800 });
        await tab.goto("file://" + join(s.outDir, "index.html"));
        const m = (await tab.evaluate(`(() => ({ iw: innerWidth, sw: document.documentElement.scrollWidth, links: [...document.querySelectorAll("header nav a")].map((a) => { const r = a.getBoundingClientRect(); return { w: r.width, h: r.height, l: r.left, r: r.right, t: r.top }; }) }))()`)) as { iw: number; sw: number; links: { w: number; h: number; l: number; r: number; t: number }[] };
        expect(m.links).toHaveLength(4);
        for (const l of m.links) { expect(l.w * l.h).toBeGreaterThan(0); expect(l.l).toBeGreaterThanOrEqual(0); expect(l.r).toBeLessThanOrEqual(m.iw); expect(l.t).toBeGreaterThanOrEqual(0); }
        expect(m.sw).toBeLessThanOrEqual(m.iw);
      }
    } finally { await browser.close(); s.cleanup(); }
  }, 30_000);
});
