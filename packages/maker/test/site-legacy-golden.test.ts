/**
 * S3a-1 decision 6: a legacy spec (no shared header or footer, no newly supported attributes) builds byte-identical to
 * the output saved at the branch point (e2da4eb), in static and in scroll mode. `GOLDEN_WRITE=1` rewrites the saved
 * output; only do that at a branch point, never to make this test pass.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema, type SiteSpec } from "@stash/schema";
import { buildSite, rebuildSiteSection } from "../src/site";

const FIXTURES = join(import.meta.dirname, "fixtures", "site-legacy");

const legacy = (mode: "static" | "scroll"): SiteSpec =>
  SiteSpecSchema.parse({
    title: "Legacy Studio",
    mode,
    palette: ["#101010", "#fafafa", "#c84b31"],
    fontItemIds: [],
    pages: [
      {
        path: "index",
        title: "Home",
        sections: [
          { key: "hero", name: "Hero", html: `<section class="p-[4cqw] bg-p1 text-p2"><h1 class="text-6xl">Legacy</h1><img src="stash:img_1" class="w-full"><a href="about">About us</a> <a href="#work">Work</a></section>` },
          { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><ul class="grid grid-cols-2"><li>One</li><li>Two</li></ul><a href="/about#team">Team</a>` },
          ...(mode === "scroll"
            ? [{ name: "Act", html: `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage"><p data-sc-kinetic="lines" data-sc-cue="0.3">Slow words</p></div></section>` }]
            : []),
          { name: "Footer", html: `<footer class="py-8"><p>Made here</p><a href="mailto:hi@example.com">Mail</a></footer>` },
        ],
      },
      {
        path: "about",
        title: "About",
        sections: [
          { key: "team", name: "Team", html: `<p class="max-w-[40ch]">We make things.</p><script>alert(1)</script><a href="index">Home</a>` },
          { name: "Work", html: `<p>Same name as a home section.</p>` },
          { name: "Work", html: `<p id="team-intro" class="mt-4">Same name twice on one page; an id that is dropped.</p><a href="about">This page</a> <a href="./about.html#work">Own anchor</a>` },
        ],
      },
    ],
  });

async function build(mode: "static" | "scroll"): Promise<Record<string, string>> {
  const root = mkdtempSync(join(tmpdir(), "stash-site-legacy-"));
  const img = join(root, "img.jpg");
  writeFileSync(img, "fake-jpeg-bytes");
  await buildSite({
    spec: legacy(mode),
    outDir: join(root, "out"),
    mediaDir: join(root, "media"),
    resolveMedia: (ref) => (ref.itemId === "img_1" ? { file: img, bytes: 15 } : null),
    fonts: [],
    defaultFont: null,
  });
  const files: Record<string, string> = {};
  for (const f of readdirSync(join(root, "out")).sort()) if (f.endsWith(".html") || f === "styles.css") files[f] = readFileSync(join(root, "out", f), "utf8");
  // One keyed section rebuilt over the first build: its output is saved too (rebuild-*.html).
  const base = legacy(mode);
  const next: SiteSpec = { ...base, pages: base.pages.map((p) => ({ ...p, sections: p.sections.map((s) => (s.key === "team" ? { ...s, html: `<section class="py-12"><h2 class="text-4xl">New team</h2><a href="index#work">Work</a></section>` } : s)) })) };
  const current = base.pages.map((p, i) => ({ path: i === 0 ? "index" : p.path, title: p.title, file: `${p.path}.html`, html: files[`${p.path}.html`]! }));
  await rebuildSiteSection({ spec: next, key: "team", current, outDir: join(root, "rebuilt"), mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null });
  for (const f of readdirSync(join(root, "rebuilt")).sort()) if (f.endsWith(".html") || f === "styles.css") files[`rebuild-${f}`] = readFileSync(join(root, "rebuilt", f), "utf8");
  return files;
}

describe("legacy specs build as they did at the branch point (S3a-1 decision 6)", () => {
  for (const mode of ["static", "scroll"] as const) {
    it(`${mode} mode`, async () => {
      const files = await build(mode);
      const dir = join(FIXTURES, mode);
      if (process.env.GOLDEN_WRITE === "1") {
        mkdirSync(dir, { recursive: true });
        for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
      }
      const saved = Object.fromEntries(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
      expect(Object.keys(files).sort()).toEqual(Object.keys(saved));
      for (const f of Object.keys(saved)) expect(files[f], f).toBe(saved[f]);
    });
  }
});
