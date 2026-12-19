import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema, type SiteSpec } from "@stash/schema";
import { applySiteEdit, buildSite, maxStashCounter, rebuildSiteSection, sectionRange } from "../src/site";

const tmp = () => mkdtempSync(join(tmpdir(), "stash-site-section-"));

const spec = (heroHtml = `<section class="p-8"><h1 class="text-6xl">Old hero</h1></section>`): SiteSpec =>
  SiteSpecSchema.parse({
    title: "Studio",
    palette: ["#111111", "#f5f5f5"],
    fontItemIds: [],
    pages: [
      {
        path: "index",
        title: "Home",
        sections: [
          { key: "hero", name: "Hero", html: heroHtml },
          { key: "about", name: "About", html: `<h2 class="text-3xl">About</h2><p class="mt-4">We make things.</p>` },
          { name: "Plain", html: `<footer><p>Footer</p></footer>` },
        ],
      },
    ],
  });

async function buildInto(root: string, s: SiteSpec, dir = "r1") {
  const out = await buildSite({ spec: s, outDir: join(root, dir), mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
  return { out, html: readFileSync(join(root, dir, "index.html"), "utf8") };
}

describe("keyed sections", () => {
  it("marks each keyed section root, wrapped or not, and leaves unkeyed ones alone", async () => {
    const { html } = await buildInto(tmp(), spec());
    expect(html).toMatch(/<section data-stash-section="hero" data-stash-id="s0000"/);
    expect(html).toMatch(/<section data-stash-id="s0002" data-stash-section="about" id="about"/);
    expect(html).not.toMatch(/data-stash-section="[^"]*"[^>]*>\s*<p>Footer/);
    expect(sectionRange(html, "hero")).not.toBeNull();
    expect(sectionRange(html, "nope")).toBeNull();
    expect(maxStashCounter(html, 0)).toBeGreaterThan(3);
  });

  it("never takes the section mark from fragment HTML", async () => {
    const s = spec(`<section data-stash-section="about" class="p-8"><h1>Hi</h1></section>`);
    const { html } = await buildInto(tmp(), s);
    expect(html.match(/data-stash-section="about"/g)).toHaveLength(1);
  });

  it("rebuilds one section: text edits elsewhere survive byte for byte, new ids do not collide, CSS has the new classes", async () => {
    const root = tmp();
    const { html: v1 } = await buildInto(root, spec());
    // the user edits the About paragraph (a text edit in another section).
    const para = /<p data-stash-id="(s0[0-9a-z]+)"[^>]*>We make things\.<\/p>/.exec(v1)![1]!;
    const v2 = applySiteEdit(v1, { op: "text", page: "index", stashId: para, text: "We make websites." }, new Set(["index"]));
    const next = spec(`<section class="py-24 bg-p1"><h1 class="text-7xl tracking-tight">New hero</h1><p class="text-xl">Sub</p></section>`);
    const out = await rebuildSiteSection({
      spec: next,
      key: "hero",
      current: [{ path: "index", title: "Home", file: "index.html", html: v2 }],
      outDir: join(root, "r2"),
      mediaDir: join(root, "media"),
      resolveMedia: () => null,
      fonts: [],
      defaultFont: null,
    });
    const v3 = readFileSync(join(root, "r2", "index.html"), "utf8");
    const before = sectionRange(v2, "hero")!;
    const after = sectionRange(v3, "hero")!;
    expect(v3.slice(0, after.start)).toBe(v2.slice(0, before.start));
    expect(v3.slice(after.end)).toBe(v2.slice(before.end));
    expect(v3).toContain("We make websites.");
    expect(v3).toContain("New hero");
    expect(v3).not.toContain("Old hero");
    const ids = [...v3.matchAll(/data-stash-id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    const css = readFileSync(join(root, "r2", "styles.css"), "utf8");
    expect(css).toContain("tracking-tight");
    expect(css).toContain("text-3xl");
    expect(out.pages.map((p) => p.file)).toEqual(["index.html"]);
  });

  it("refuses a key that is not on the current version", async () => {
    const root = tmp();
    const { html } = await buildInto(root, spec());
    const noKey = html.replace(/ data-stash-section="hero"/, "");
    writeFileSync(join(root, "x.html"), noKey);
    await expect(
      rebuildSiteSection({ spec: spec(), key: "hero", current: [{ path: "index", title: "Home", file: "index.html", html: noKey }], outDir: join(root, "r2"), mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null }),
    ).rejects.toThrow(/not on this version/);
  });
});

describe("W5-E5 panels in a section rebuild", () => {
  it("refuses a rebuilt section whose button names a missing panel, and keeps a matched pair", async () => {
    const root = tmp();
    const { html } = await buildInto(root, spec());
    const current = [{ path: "index", title: "Home", file: "index.html", html }];
    const rebuild = (hero: string, dir: string) =>
      rebuildSiteSection({ spec: spec(hero), key: "hero", current, outDir: join(root, dir), mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
    await expect(rebuild(`<button popovertarget="anchor-gone">Open</button>`, "r2")).rejects.toThrow(/anchor-gone.*missing/);
    await rebuild(`<button popovertarget="anchor-p">Open</button><div popover="auto" id="anchor-p"><p>In</p></div>`, "r3");
    expect(readFileSync(join(root, "r3", "index.html"), "utf8")).toMatch(/<button [^>]*popovertarget="anchor-p"/);
    expect(readFileSync(join(root, "r3", "styles.css"), "utf8")).toContain("position-area");
  });
});
