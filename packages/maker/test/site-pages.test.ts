/**
 * S3a-1, engine side: one build makes a multi-page site with a shared header and footer, validated page-unique anchor
 * ids, and working page and in-page links (decisions 3, 4, 5, 6).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "parse5";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema, type SiteSpec } from "@stash/schema";
import { buildSite, canonicalSiteSpec, rebuildSiteSection, sanitizeFragment, sectionRange, specMediaRefs, SiteBuildError } from "../src/site";

const tmp = () => mkdtempSync(join(tmpdir(), "stash-site-pages-"));
const HEADER = `<header class="flex gap-4"><a href="index" class="font-bold">Logo</a><nav><a href="index">Home</a><a href="programs">Programs</a><a href="contact">Contact</a></nav></header>`;
const FOOTER = `<footer class="py-8"><p>Made here</p><a href="contact#anchor-form">Write to us</a></footer>`;

const threePages = (over: Partial<SiteSpec> = {}): SiteSpec =>
  SiteSpecSchema.parse({
    title: "Trainer",
    palette: ["#111111", "#fafafa"],
    fontItemIds: [],
    pages: [
      {
        path: "index",
        title: "Home",
        sections: [
          { key: "hero", name: "Hero", html: `<section id="anchor-top" class="p-8"><h1>Train</h1><a href="#anchor-why">Why</a></section>` },
          { key: "why", name: "Why", html: `<section id="anchor-why"><h2>Why</h2><a href="programs#anchor-plans">Plans</a></section>` },
        ],
      },
      { path: "programs", title: "Programs", sections: [{ key: "plans", name: "Plans", html: `<section id="anchor-plans"><h2>Plans</h2></section>` }] },
      { path: "contact", title: "Contact", sections: [{ key: "form", name: "Form", html: `<section id="anchor-form"><h2>Contact</h2></section>` }] },
    ],
    header: { html: HEADER },
    footer: { html: FOOTER },
    ...over,
  });

async function build(s: SiteSpec, root = tmp(), dir = "r1", resolveMedia: Parameters<typeof buildSite>[0]["resolveMedia"] = () => null) {
  const out = await buildSite({ spec: s, outDir: join(root, dir), mediaDir: join(root, "media"), resolveMedia, fonts: [], defaultFont: null });
  const page = (p: string) => readFileSync(join(root, dir, `${p}.html`), "utf8");
  return { out, page, root };
}

/** Elements in document order: tag, attributes. */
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
const opts = (extra: Record<string, unknown> = {}) => {
  let n = 0;
  return { nextId: () => `s0${(n++).toString(36).padStart(3, "0")}`, pages: new Set(["index", "contact"]), media: () => null, ...extra };
};

describe("anchor ids in the sanitizer (decision 5)", () => {
  it("keeps an id only in the anchor- namespace, validated in its own branch", () => {
    const r = sanitizeFragment(
      `<p id="anchor-ok">a</p><p id="contact">b</p><p id="anchor-">c</p><p id="ANCHOR-x">d</p><p id="anchor-${"a".repeat(33)}">e</p><p id="anchor-x y">f</p>`,
      opts(),
    );
    expect(ids(r.html)).toEqual(["anchor-ok"]);
  });

  it("validates the decoded value: an encoded good id is kept as plain text, an encoded bad one is dropped", () => {
    const r = sanitizeFragment(`<p id="&#97;nchor-enc">a</p><p id="anchor-x&quot;onclick=&quot;x">b</p><p id="anchor-x&#10;">c</p><p id="anchor-&lt;b&gt;">d</p>`, opts());
    expect(ids(r.html)).toEqual(["anchor-enc"]);
    expect(r.html).toContain(`id="anchor-enc"`);
    expect(r.html).not.toContain("onclick");
    expect(r.html).not.toContain("&#");
  });

  it("drops mixed-case anchor ids and keeps only the first of duplicate id attributes (fix batch, NIT)", () => {
    const r = sanitizeFragment(`<p id="Anchor-a">a</p><p id="anchor-B">b</p><p id="anchor-ok" id="anchor-two">c</p><p id="bad" id="anchor-late">d</p>`, opts());
    expect(ids(r.html)).toEqual(["anchor-ok"]);
    expect(r.html).not.toContain("anchor-two");
    expect(r.html).not.toContain("anchor-late");
  });

  it("never takes aria-current, data-stash-id or data-stash-section from input", () => {
    const r = sanitizeFragment(`<nav><a href="index" aria-current="page" data-stash-id="s9zzz" data-stash-section="hero">Home</a></nav>`, opts());
    expect(r.html).not.toContain("aria-current");
    expect(r.html).not.toContain("s9zzz");
    expect(r.html).not.toContain("data-stash-section");
    expect(r.html.match(/data-stash-id=/g)).toHaveLength(2);
  });

  it("an element the sanitizer drops claims no id (it is never in the output)", () => {
    const r = sanitizeFragment(`<script id="anchor-a"></script><img id="anchor-b" src="https://x/y.png"><p id="anchor-a">kept</p>`, opts());
    expect(ids(r.html)).toEqual(["anchor-a"]);
  });

  it("with taken ids (a section rebuild), drops a colliding author id and names the id and the page", () => {
    const r = sanitizeFragment(`<p id="anchor-a">x</p><p id="anchor-b">y</p><p id="anchor-b">z</p>`, opts({ ids: { taken: new Set(["anchor-a"]), page: "index" } }));
    expect(ids(r.html)).toEqual(["anchor-b"]);
    expect(r.warnings).toContain(`page "index": id "anchor-a" is already used on this page; removed the second one`);
    expect(r.warnings).toContain(`page "index": id "anchor-b" is already used on this page; removed the second one`);
  });
});

describe("one build, three pages, shared header and footer (decisions 5, 6)", () => {
  it("writes header, main, footer on every page, in that order", async () => {
    const { page } = await build(threePages());
    for (const p of ["index", "programs", "contact"]) {
      const html = page(p);
      const body = elements(html).filter((e) => e.inside.at(-1) === "body").map((e) => e.tag);
      expect(body, p).toEqual(["header", "main", "footer"]);
      expect(html).toContain("Logo");
      expect(html).toContain("Made here");
    }
  });

  it("does not nest a header in a header, and wraps a fragment that has no header root", async () => {
    const { page } = await build(threePages({ header: { html: `<nav><a href="index">Home</a></nav>` }, footer: { html: `<p>Plain</p>` } }));
    const els = elements(page("index"));
    expect(els.filter((e) => e.tag === "header")).toHaveLength(1);
    expect(els.filter((e) => e.tag === "footer")).toHaveLength(1);
    expect(els.find((e) => e.tag === "header")!.attrs["data-stash-id"]).toMatch(/^s0/);
  });

  it("puts aria-current only on the shared nav link to the page being drawn", async () => {
    const { page } = await build(threePages());
    for (const p of ["index", "programs", "contact"]) {
      const current = elements(page(p)).filter((e) => e.attrs["aria-current"]);
      expect(current.map((e) => [e.attrs.href, e.attrs["aria-current"], e.inside.includes("nav")]), p).toEqual([[`${p}.html`, "page", true]]);
    }
  });

  it("never adds aria-current in a body section (legacy bytes stay the same)", async () => {
    const s = threePages();
    s.pages[0]!.sections.push({ name: "Body nav", html: `<nav><a href="index">Home</a></nav>` });
    const { page } = await build(s);
    expect(elements(page("index")).filter((e) => e.attrs["aria-current"])).toHaveLength(1);
  });

  it("gives the body the same stash ids with and without shared fragments", async () => {
    const withShared = (await build(threePages())).page("index");
    const without = (await build(threePages({ header: undefined, footer: undefined }))).page("index");
    const main = (h: string) => h.slice(h.indexOf("<main>"), h.indexOf("</main>"));
    expect(main(withShared)).toBe(main(without));
  });

  it("keeps the first use of an id on a page in document order: header before body", async () => {
    const s = threePages({ header: { html: `<header id="anchor-why"><nav><a href="index">Home</a></nav></header>` } });
    const { page, out } = await build(s);
    const html = page("index");
    expect(ids(html).filter((i) => i === "anchor-why")).toHaveLength(1);
    expect(elements(html).find((e) => e.attrs.id === "anchor-why")!.tag).toBe("header");
    expect(out.warnings).toContain(`page "index": id "anchor-why" is already used on this page; removed the second one`);
  });

  it("keeps the first use of an id in document order: section order decides, either way round", async () => {
    for (const order of [0, 1]) {
      const a = { name: "A", html: `<p id="anchor-dup">first-a</p>` };
      const b = { name: "B", html: `<p id="anchor-dup">first-b</p>` };
      const s = threePages({ header: undefined, footer: undefined });
      s.pages[2]!.sections = order ? [b, a] : [a, b];
      const html = (await build(s)).page("contact");
      expect(ids(html).filter((i) => i === "anchor-dup")).toHaveLength(1);
      expect(elements(html).find((e) => e.attrs.id === "anchor-dup")).toBeTruthy();
      expect(html.indexOf('id="anchor-dup"')).toBeLessThan(html.indexOf(order ? "first-b" : "first-a"));
      expect(html.indexOf('id="anchor-dup"')).toBeGreaterThan(html.indexOf("<main>"));
    }
  });

  it("an id the shared footer uses once per page is unique on each page", async () => {
    const { page } = await build(threePages({ footer: { html: `<footer id="anchor-end"><p>x</p></footer>` } }));
    for (const p of ["index", "programs", "contact"]) expect(ids(page(p)).filter((i) => i === "anchor-end"), p).toHaveLength(1);
  });

  it("builder wrapper ids never enter the anchor- namespace, so they never take an author id", async () => {
    const s = threePages({ header: undefined, footer: undefined });
    s.pages[1]!.sections = [{ name: "anchor plans", html: `<p>x</p>` }, { name: "B", html: `<p id="anchor-plans">y</p>` }];
    const html = (await build(s)).page("programs");
    expect(ids(html)).toContain("anchor-plans");
    expect(ids(html).filter((i) => i === "anchor-plans")).toHaveLength(1);
    expect(elements(html).find((e) => e.attrs.id === "anchor-plans")!.tag).toBe("p");
  });

  it("warns about a link with no target and keeps the link", async () => {
    const s = threePages();
    s.pages[1]!.sections.push({ name: "Links", html: `<a href="#anchor-none">x</a><a href="contact#anchor-nope">y</a><a href="index#anchor-why">z</a>` });
    const { out, page } = await build(s);
    expect(out.warnings).toContain(`page "programs": link #anchor-none has no target`);
    expect(out.warnings).toContain(`page "programs": link contact.html#anchor-nope has no target`);
    expect(out.warnings.filter((w) => w.includes("has no target"))).toHaveLength(2);
    expect(page("programs")).toContain('href="#anchor-none"');
  });

  it("a complete three-page site has no missing-target and no removed-link warning", async () => {
    const { out } = await build(threePages());
    expect(out.warnings.filter((w) => /has no target|removed links/.test(w))).toEqual([]);
  });

  it("shared fragments carry no scroll motion; body scroll sections still work", async () => {
    const s = threePages({ mode: "scroll", header: { html: `<header data-sc-in><nav><a href="index">Home</a></nav></header>` } });
    s.pages[0]!.sections.push({ name: "Act", html: `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage"><p>x</p></div></section>` });
    const { page, out } = await build(s);
    const html = page("index");
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).not.toContain("data-sc-");
    expect(html).toContain('data-sc-act="pin"');
    expect(out.warnings.some((w) => w.startsWith("header: removed data-sc-in"))).toBe(true);
  });

  it("lists media of the shared header and footer for authorization and copies an allowed header image", async () => {
    const s = threePages({ header: { html: `<header><img src="stash:logo_1" alt="Logo"><nav><a href="index">Home</a></nav></header>` } });
    expect(specMediaRefs(s).map((r) => r.itemId)).toContain("logo_1");
    const root = tmp();
    const img = join(root, "logo.png");
    writeFileSync(img, "png");
    const { page } = await build(s, root, "r1", (ref) => (ref.itemId === "logo_1" ? { file: img, bytes: 3 } : null));
    expect(page("contact")).toMatch(/<img data-stash-id="s2\w+" src="media\/m-[0-9a-f]+\.png" alt="Logo">/);
  });
});

describe("one canonical spec (decision 3)", () => {
  const homeContact = () =>
    SiteSpecSchema.parse({
      title: "T",
      palette: [],
      fontItemIds: [],
      pages: [
        { path: "home", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-top"><a href="contact">C</a></section>` }] },
        { path: "contact", title: "Contact", sections: [{ key: "form", name: "Form", html: `<p><a href="home">Back</a> <a href="/home.html#anchor-top">Top</a> <a href="./home">Dot</a> <a href="homes">Other</a></p>` }] },
      ],
      header: { html: `<header><nav><a href="home">Home</a><a href="contact">Contact</a></nav></header>` },
      footer: { html: `<footer><a href="home#anchor-top">Top</a></footer>` },
    });

  it("renames the first page to index and rewrites every local link to it, keeping the order", () => {
    const c = canonicalSiteSpec(homeContact());
    expect(c.pages.map((p) => p.path)).toEqual(["index", "contact"]);
    expect(c.pages[1]!.sections[0]!.html).toBe(`<p><a href="index">Back</a> <a href="index#anchor-top">Top</a> <a href="index">Dot</a> <a href="homes">Other</a></p>`);
    expect(c.header!.html).toBe(`<header><nav><a href="index">Home</a><a href="contact">Contact</a></nav></header>`);
    expect(c.footer!.html).toBe(`<footer><a href="index#anchor-top">Top</a></footer>`);
    expect(c.pages[0]!.sections[0]!.html).toBe(homeContact().pages[0]!.sections[0]!.html);
  });

  it("returns a spec that has an index page unchanged", () => {
    const s = threePages();
    expect(canonicalSiteSpec(s)).toBe(s);
  });

  it("builds the renamed home page with working links from both pages", async () => {
    const { page, out } = await build(homeContact());
    expect(out.pages.map((p) => p.path)).toEqual(["index", "contact"]);
    expect(page("contact")).toContain('href="index.html#anchor-top"');
    // Only the link to "homes" (not a page of this site) is removed; every link to the old home path works.
    expect(out.warnings).toEqual(["Form: removed links that are not pages, anchors, mailto or http(s)"]);
  });
});

describe("build input is checked before any media or file work (decision 4)", () => {
  it("refuses a duplicate path before media resolution or scrub encoding", async () => {
    const s = threePages({ mode: "scroll" });
    s.pages[2]!.path = "programs";
    s.pages[0]!.sections.push({ name: "V", html: `<section data-sc-act="scrub" data-sc-span="2"><div data-sc-stage class="sc-stage"><video data-sc-scrub src="stash:vid"></video></div></section>` });
    const calls: string[] = [];
    await expect(
      buildSite({
        spec: s,
        outDir: join(tmp(), "r1"),
        mediaDir: join(tmp(), "media"),
        resolveMedia: () => (calls.push("media"), null),
        encodeScrub: async () => (calls.push("encode"), null),
        fonts: [],
        defaultFont: null,
      }),
    ).rejects.toThrow(SiteBuildError);
    expect(calls).toEqual([]);
  });
});

describe("section rebuild on a multi-page site (decisions 5, 6, 8)", () => {
  async function v1() {
    const root = tmp();
    const s = threePages();
    const { out, page } = await build(s, root);
    const current = out.pages.map((p) => ({ ...p, html: page(p.path) }));
    return { root, s, current };
  }
  const replace = (s: SiteSpec, key: string, html: string): SiteSpec => ({ ...s, pages: s.pages.map((p) => ({ ...p, sections: p.sections.map((x) => (x.key === key ? { ...x, html } : x)) })) });
  const rebuild = (root: string, s: SiteSpec, key: string, current: { path: string; title: string; file: string; html: string }[], dir: string) =>
    rebuildSiteSection({ spec: s, key, current, outDir: join(root, dir), mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });

  it("rebuilds a section on a page other than home by key; header, footer and other pages keep their bytes", async () => {
    const { root, s, current } = await v1();
    const next = replace(s, "plans", `<section id="anchor-plans" class="py-24"><h2>New plans</h2></section>`);
    await rebuild(root, next, "plans", current, "r2");
    const read = (p: string) => readFileSync(join(root, "r2", `${p}.html`), "utf8");
    expect(read("programs")).toContain("New plans");
    expect(read("index")).toBe(current[0]!.html);
    expect(read("contact")).toBe(current[2]!.html);
    const head = (h: string) => h.slice(h.indexOf("<header"), h.indexOf("</header>"));
    const foot = (h: string) => h.slice(h.indexOf("<footer"), h.indexOf("</footer>"));
    expect(head(read("programs"))).toBe(head(current[1]!.html));
    expect(foot(read("programs"))).toBe(foot(current[1]!.html));
  });

  it("two rebuilds in a row leave the shared fragments and every untouched id as they were, and allocate past the highest id", async () => {
    const { root, s, current } = await v1();
    const s2 = replace(s, "hero", `<section id="anchor-top"><h1>Hero two</h1></section>`);
    await rebuild(root, s2, "hero", current, "r2");
    const r2 = current.map((p) => ({ ...p, html: readFileSync(join(root, "r2", p.file), "utf8") }));
    const s3 = replace(s2, "why", `<section id="anchor-why"><h2>Why two</h2><p>More</p></section>`);
    await rebuild(root, s3, "why", r2, "r3");
    const r3 = readFileSync(join(root, "r3", "index.html"), "utf8");
    const stash = (h: string) => elements(h).flatMap((e) => (e.attrs["data-stash-id"] ? [e.attrs["data-stash-id"]] : []));
    expect(new Set(stash(r3)).size).toBe(stash(r3).length);
    // Fix batch WARN: each rebuild's new ids are above the highest id the page had before it (page 0: "s0" + base 36).
    const num = (id: string) => parseInt(id.slice(2), 36);
    const above = (before: string, after: string) => {
      const old = new Set(stash(before));
      const fresh = stash(after).filter((id) => !old.has(id));
      expect(fresh.length).toBeGreaterThan(0);
      expect(Math.min(...fresh.map(num))).toBeGreaterThan(Math.max(...[...old].map(num)));
    };
    above(current[0]!.html, r2[0]!.html);
    above(r2[0]!.html, r3);
    const shared = (h: string) => [h.slice(h.indexOf("<header"), h.indexOf("</header>")), h.slice(h.indexOf("<footer"), h.indexOf("</footer>"))];
    expect(shared(r3)).toEqual(shared(current[0]!.html));
    const heroRange = sectionRange(r2[0]!.html, "hero")!;
    const r3hero = sectionRange(r3, "hero")!;
    expect(r3.slice(r3hero.start, r3hero.end)).toBe(r2[0]!.html.slice(heroRange.start, heroRange.end));
  });

  it("reserves the real ids outside the section from the parsed page (not text that looks like one) and never changes those elements", async () => {
    const root = tmp();
    // The hero carries the text `id="anchor-fake"` (not an attribute): a regex over the page would count it as taken.
    const s = threePages();
    s.pages[0]!.sections[0]!.html = `<section id="anchor-top" class="p-8"><h1>Train</h1><p>write id="anchor-fake" in text</p><a href="#anchor-why">Why</a></section>`;
    const { out: o1, page } = await build(s, root);
    const current = o1.pages.map((p) => ({ ...p, html: page(p.path) }));
    const next = replace(s, "why", `<section id="anchor-top"><p id="anchor-new">x</p><p id="anchor-fake">kept</p></section>`);
    const out = await rebuild(root, next, "why", current, "r2");
    const html = readFileSync(join(root, "r2", "index.html"), "utf8");
    expect(ids(html).filter((i) => i === "anchor-top")).toHaveLength(1);
    expect(ids(html)).toEqual(expect.arrayContaining(["anchor-new", "anchor-fake"]));
    expect(out.warnings).toContain(`Why: page "index": id "anchor-top" is already used on this page; removed the second one`);
    expect(out.warnings.some((w) => w.includes("anchor-fake"))).toBe(false);
    const hero = sectionRange(current[0]!.html, "hero")!;
    expect(html.slice(hero.start, hero.end)).toBe(current[0]!.html.slice(hero.start, hero.end));
  });

  it("checks link targets across every final page: a link from another page to a removed anchor is reported", async () => {
    const { root, s, current } = await v1();
    const next = replace(s, "plans", `<section><h2>No anchor now</h2></section>`);
    const out = await rebuild(root, next, "plans", current, "r2");
    expect(out.warnings).toContain(`page "index": link programs.html#anchor-plans has no target`);
  });
});
