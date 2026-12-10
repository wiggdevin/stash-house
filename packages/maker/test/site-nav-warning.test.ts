/**
 * S4a-1 decision 5 (done check 10): the shared header warns nav_hidden_phone when every nav link is hidden at base
 * width, on build and on an unrelated change. The wrapping header pattern keeps every nav link on screen at 390, 820
 * and 1440 in Chromium (skipped without Chromium).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema } from "@stash/schema";
import { buildSite, writeSiteChange } from "../src/site";
import { elementRecords } from "../src/site/write";
import { chromiumEnv, resolveChromium } from "../src/export";

const NAV_WARNING = "nav_hidden_phone: the header hides every nav link at phone width; use a wrapping or scrolling link row";

const HIDDEN = `<header class="flex items-center justify-between"><a href="index" class="font-bold">Studio</a><nav class="hidden md:flex gap-4"><a href="index">Home</a><a href="about">About</a><a href="contact">Contact</a></nav></header>`;
const HIDDEN_CTA = `<header class="flex items-center justify-between"><a href="index" class="font-bold">Studio</a><nav class="hidden md:flex gap-4"><a href="index">Home</a><a href="about">About</a></nav><a href="contact" class="rounded-md bg-p1 px-4 py-2 text-p2">Book a call</a></header>`;
const HIDDEN_LINKS = `<header><nav class="flex gap-4"><a href="index" class="hidden md:inline">Home</a><span class="sr-only md:not-sr-only"><a href="about">About</a></span></nav></header>`;
const WRAPPING = `<header class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3"><a href="index" class="font-bold">Studio</a><nav class="flex flex-wrap gap-x-4 gap-y-1"><a href="index">Home</a><a href="about">About</a><a href="contact">Contact</a><a href="index#anchor-work">Selected work</a></nav><a href="contact" class="rounded-md bg-p1 px-4 py-2 text-p2">Book a call</a></header>`;
const NO_NAV = `<header class="flex justify-between"><a href="index" class="hidden md:inline">Home</a><a href="about" class="hidden md:inline">About</a></header>`;
const ONE_LINK = `<header><nav class="hidden md:flex"><a href="index">Home</a></nav></header>`;
const PREFIXED_ONLY = `<header><nav class="md:hidden flex gap-4"><a href="index">Home</a><a href="about">About</a></nav></header>`;

async function site(header: string) {
  const root = mkdtempSync(join(tmpdir(), "stash-nav-"));
  const spec = SiteSpecSchema.parse({
    title: "Studio",
    palette: ["#111111", "#fafafa"],
    fontItemIds: [],
    header: { html: header },
    pages: [
      { path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: `<section id="anchor-work" class="p-8"><h1 class="text-5xl">Studio</h1><p>Intro text</p></section>` }] },
      { path: "about", title: "About", sections: [{ key: "about", name: "About", html: "<section><p>About us</p></section>" }] },
      { path: "contact", title: "Contact", sections: [{ key: "contact", name: "Contact", html: "<section><p>Say hello</p></section>" }] },
    ],
  });
  const common = { mediaDir: join(root, "media"), resolveMedia: () => null, fonts: [], defaultFont: null };
  const built = await buildSite({ ...common, spec, outDir: join(root, "r1") });
  const current = built.pages.map((p) => ({ ...p, html: readFileSync(join(root, "r1", p.file), "utf8") }));
  const pId = [...elementRecords(current[0]!.html)].find(([, r]) => r.el.tagName === "p")![0];
  const change = () => writeSiteChange({ ...common, spec, bindings: built.bindings, current, outDir: join(root, "r2"), ops: [{ op: "text", page: "index", stashId: pId, text: "New intro" }] });
  return { root, built, change, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("S4a-1 check 10: nav_hidden_phone", () => {
  it.each([
    ["every nav link hidden md:flex", HIDDEN],
    ["nav links hidden, CTA visible", HIDDEN_CTA],
    ["each nav link hidden on itself or an ancestor (hidden, sr-only)", HIDDEN_LINKS],
  ])("%s: warns once on build and on an unrelated change", async (_name, header) => {
    const s = await site(header);
    try {
      expect(s.built.warnings.filter((w) => w === NAV_WARNING)).toHaveLength(1);
      const r = await s.change();
      if (r.unchanged) throw new Error("expected a rev");
      expect(r.warnings.filter((w) => w === NAV_WARNING)).toHaveLength(1);
    } finally {
      s.cleanup();
    }
  });

  it.each([
    ["a wrapping header", WRAPPING],
    ["a header without a nav element", NO_NAV],
    ["a nav with one link", ONE_LINK],
    ["a nav hidden only from md up", PREFIXED_ONLY],
  ])("%s does not warn", async (_name, header) => {
    const s = await site(header);
    try {
      expect(s.built.warnings.join("\n")).not.toContain("nav_hidden_phone");
      const r = await s.change();
      if (r.unchanged) throw new Error("expected a rev");
      expect(r.warnings.join("\n")).not.toContain("nav_hidden_phone");
    } finally {
      s.cleanup();
    }
  });

  // CI has no Chromium: skipped there like the other browser tests.
  it.skipIf(!resolveChromium())("the wrapping header keeps every nav link on screen at 390, 820 and 1440", async () => {
    const s = await site(WRAPPING);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ executablePath: resolveChromium()!, headless: true, chromiumSandbox: true, env: chromiumEnv() });
    try {
      const tab = await browser.newPage({ javaScriptEnabled: false });
      for (const width of [390, 820, 1440]) {
        await tab.setViewportSize({ width, height: 800 });
        await tab.goto("file://" + join(s.root, "r1", "index.html"));
        const m = (await tab.evaluate(`(() => ({
          iw: innerWidth,
          sw: document.documentElement.scrollWidth,
          links: [...document.querySelectorAll("header nav a")].map((a) => { const r = a.getBoundingClientRect(); return { w: r.width, h: r.height, l: r.left, r: r.right, t: r.top }; }),
        }))()`)) as { iw: number; sw: number; links: { w: number; h: number; l: number; r: number; t: number }[] };
        console.log(`nav at ${width}`, JSON.stringify(m));
        expect(m.links, `${width}: nav links`).toHaveLength(4);
        for (const l of m.links) {
          expect(l.w * l.h, `${width}: link box`).toBeGreaterThan(0);
          expect(l.l, `${width}: link left`).toBeGreaterThanOrEqual(0);
          expect(l.r, `${width}: link right`).toBeLessThanOrEqual(m.iw);
          expect(l.t, `${width}: link top`).toBeGreaterThanOrEqual(0);
        }
        expect(m.sw, `${width}: no sideways scroll`).toBeLessThanOrEqual(m.iw);
      }
    } finally {
      await browser.close();
      s.cleanup();
    }
  }, 30_000);
});
