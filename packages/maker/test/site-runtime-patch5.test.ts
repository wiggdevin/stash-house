/**
 * Stash patch 5 of the scroll runtime (audit 3, 2026-12-15). A pan rail whose overflow a resize removes goes back to
 * its own transform, and a rail that never overflowed keeps its authored one (astra-pkg-maker-r1-5). A cue that is
 * hidden at load takes no clicks, so a visible cue's link under it stays clickable; under reduced motion every cue is
 * shown, so every cue keeps its clicks (astra-pkg-maker-r1-4). Built pages, served (patched) runtime, headless
 * Chromium; skipped when none is installed.
 */
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SiteSpecSchema } from "@stash/schema";
import { chromiumEnv, resolveChromium } from "../src/export";
import { buildSite } from "../src/site";
import { SCROLL_RUNTIME_DIR } from "../src/site/runtime/hashes";

const chromium = resolveChromium();

const RAIL = `<section data-sc-act="pan" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen overflow-hidden"><div data-sc-pan="0" class="flex w-[1200px] h-full"><p class="w-[400px] shrink-0">One</p><p class="w-[400px] shrink-0">Two</p><p class="w-[400px] shrink-0">Three</p></div></div></section>`;
/** Two cues in the same centred spot: the first (visible at load) holds a link; the later one is still hidden. */
const STACKED = `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen">
<div data-sc-cue="0 0.4" class="sc-copy sc-copy--center"><a href="#later" class="inline-block p-8 text-2xl">Start here</a></div>
<div data-sc-cue="0.6 0.9" class="sc-copy sc-copy--center"><p class="p-16 text-4xl">Later words that cover the link</p></div>
</div></section>`;
/** A rail that fits a wide screen, with an authored transform (Tailwind skew). */
const SKEWED = RAIL.replace('data-sc-pan="0" class="flex w-[1200px] h-full"', 'data-sc-pan="0" class="flex w-[600px] h-full skew-x-3"').replaceAll("w-[400px]", "w-[200px]");
/** A later cue (shown at once under reduced motion) that holds a call to action. */
const LATE_CTA = `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen">
<div data-sc-cue="0.6"><a href="#later" class="inline-block p-8 text-2xl">Book a call</a></div>
</div></section>`;
const FLOW = `<section class="p-16"><h2>After</h2><p>Plain copy.</p></section>`;

async function build(html: string, root: string): Promise<string> {
  const spec = SiteSpecSchema.parse({
    title: "Patch 5",
    mode: "scroll",
    palette: ["#0E0B0A", "#EEEDE8"],
    fontItemIds: [],
    pages: [{ path: "index", title: "Home", sections: [{ key: "a", name: "a", html }, { key: "b", name: "b", html: FLOW }] }],
  });
  await buildSite({ resolveMedia: () => null, fonts: [], defaultFont: null, spec, outDir: root, mediaDir: join(root, "..", "media") });
  // A built rev stores upstream 0.3.1; preview and export serve the patched file.
  copyFileSync(join(SCROLL_RUNTIME_DIR, "scrollcraft.js"), join(root, "runtime", "scrollcraft.js"));
  return root;
}

type Browser = Awaited<ReturnType<(typeof import("playwright-core"))["chromium"]["launch"]>>;
let browser: Browser | null = null;
let railDir = "";
let cueDir = "";
let skewDir = "";
let ctaDir = "";
beforeAll(async () => {
  if (!chromium) return;
  const { chromium: pw } = await import("playwright-core");
  browser = await pw.launch({ executablePath: chromium, headless: true, chromiumSandbox: true, env: chromiumEnv() });
  railDir = await build(RAIL, join(mkdtempSync(join(tmpdir(), "stash-patch5-rail-")), "site"));
  cueDir = await build(STACKED, join(mkdtempSync(join(tmpdir(), "stash-patch5-cue-")), "site"));
  skewDir = await build(SKEWED, join(mkdtempSync(join(tmpdir(), "stash-patch5-skew-")), "site"));
  ctaDir = await build(LATE_CTA, join(mkdtempSync(join(tmpdir(), "stash-patch5-cta-")), "site"));
});
afterAll(async () => {
  await browser?.close();
});

async function open(dir: string, viewport: { width: number; height: number }, reducedMotion: "reduce" | "no-preference" = "no-preference") {
  // The runtime reads prefers-reduced-motion once at load, so the page opens with it already set.
  const tab = await browser!.newPage({ viewport, reducedMotion });
  await tab.goto(pathToFileURL(join(dir, "index.html")).href);
  const settle = () => tab.evaluate("new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(ok))))");
  await settle();
  return { tab, settle };
}

describe.skipIf(!chromium)("scroll runtime patch 5 (headless Chromium)", { timeout: 60_000 }, () => {
  it("a pan rail drops its translate when a resize removes the overflow", async () => {
    const { tab, settle } = await open(railDir, { width: 800, height: 600 });
    try {
      const rail = `document.querySelector("[data-sc-pan]").style.transform`;
      // The end of the pan act's travel: p = 1, the rail is 400 px left.
      await tab.evaluate(`(() => { const a = document.querySelector("[data-sc-act]"); window.scrollTo({ top: a.getBoundingClientRect().top + scrollY + a.offsetHeight - innerHeight, behavior: "instant" }); })()`);
      await settle();
      expect(await tab.evaluate(rail)).toBe("translate3d(-400px, 0px, 0px)");
      await tab.setViewportSize({ width: 1400, height: 600 });
      await settle();
      await tab.evaluate("window.scrollBy(0, 0)");
      await settle();
      const left = (await tab.evaluate(`document.querySelector("[data-sc-pan]").getBoundingClientRect().left`)) as number;
      expect(left).toBeGreaterThanOrEqual(0);
    } finally {
      await tab.close();
    }
  });

  it("a rail that never overflowed keeps its authored transform", async () => {
    const { tab } = await open(skewDir, { width: 1200, height: 800 });
    try {
      const rail = (await tab.evaluate(`(() => { const r = document.querySelector("[data-sc-pan]"); return { inline: r.style.transform, computed: getComputedStyle(r).transform }; })()`)) as { inline: string; computed: string };
      expect(rail.inline).toBe("");
      expect(rail.computed).not.toBe("none");
    } finally {
      await tab.close();
    }
  });

  it("under reduced motion a later cue is shown, and its link takes the click", async () => {
    const { tab } = await open(ctaDir, { width: 1200, height: 800 }, "reduce");
    try {
      const hit = (await tab.evaluate(`(() => {
        const a = [...document.querySelectorAll("a")].find((e) => e.textContent.trim() === "Book a call");
        const r = a.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const cue = a.closest("[data-sc-cue]");
        return { inLink: a.contains(top), opacity: getComputedStyle(cue).opacity, pointer: getComputedStyle(cue).pointerEvents };
      })()`)) as { inLink: boolean; opacity: string; pointer: string };
      expect(hit.opacity).toBe("1");
      expect(hit.pointer).not.toBe("none");
      expect(hit.inLink).toBe(true);
    } finally {
      await tab.close();
    }
  });

  it("at load, the visible cue's link takes the click, not the hidden cue stacked over it", async () => {
    const { tab } = await open(cueDir, { width: 1200, height: 800 });
    try {
      const hit = (await tab.evaluate(`(() => {
        const a = [...document.querySelectorAll("a")].find((e) => e.textContent.trim() === "Start here");
        const r = a.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { inLink: a.contains(top), hidden: [...document.querySelectorAll("[data-sc-cue]")].map((c) => getComputedStyle(c).opacity + " " + getComputedStyle(c).pointerEvents) };
      })()`)) as { inLink: boolean; hidden: string[] };
      expect(hit.hidden[1]).toMatch(/^0 /);
      expect(hit.inLink).toBe(true);
    } finally {
      await tab.close();
    }
  });
});
