/**
 * Scroll sites link the vendored runtime stylesheet (runtime/scrollcraft.css) before styles.css. That file is unlayered
 * and sets `:where(a) { color: inherit }` and `button, input, select, textarea { font: inherit; color: inherit }`.
 * Unlayered rules beat every rule inside an @layer, so a layered `text-*` utility on a link or a button lost: a button
 * label with `text-[#111111]` on a light `bg-[...]` took the section's light text colour and could not be read.
 * The runtime's engine rules (a `data-sc-in` element hidden before its reveal, a sticky `.sc-stage`) must keep beating
 * utilities. These tests read computed styles in headless Chromium (skipped when no Chromium is installed) and the
 * correction rules in the compiled CSS (always).
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SiteSpecSchema, type SiteSpec } from "@stash/schema";
import { chromiumEnv, resolveChromium } from "../src/export";
import { buildSite, rebuildSiteSection, SCROLL_BODY_TAGS, SCROLL_FALLBACK_CSS } from "../src/site";
import { cssProblems } from "../src/site/tailwind";

const tmp = () => mkdtempSync(join(tmpdir(), "stash-scroll-cascade-"));
const chromium = resolveChromium();

const hero = (label = "Sure, let's go") =>
  `<section class="bg-[#0E0B0A] text-[#EEEDE8] p-8"><a href="#cellar" class="block rounded-full bg-[#EEEDE8] text-[#111111] py-4">${label}</a><button class="bg-[#EEEDE8] text-[#111111] font-semibold">Join</button><p><a href="#cellar" class="underline">Plain link</a></p><p data-sc-in class="opacity-100">Arrives later</p></section>`;
const PIN = `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage relative"><h2 class="text-3xl">Pinned</h2></div></section>`;

const spec = (mode: "scroll" | "static", heroHtml = hero()): SiteSpec =>
  SiteSpecSchema.parse({
    title: "Provenance",
    mode,
    palette: ["#0E0B0A", "#EEEDE8"],
    fontItemIds: [],
    pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: heroHtml }, { key: "pin", name: "Pin", html: PIN }] }],
  });

const media = { outDir: "", mediaDir: "", resolveMedia: () => null, fonts: [], defaultFont: null };
async function build(s: SiteSpec, root: string, dir: string) {
  await buildSite({ ...media, spec: s, outDir: join(root, dir), mediaDir: join(root, "media") });
  return readFileSync(join(root, dir, "index.html"), "utf8");
}

interface Seen {
  label: string;
  button: string;
  buttonWeight: string;
  plainLink: string;
  section: string;
  revealOpacity: string;
  stagePosition: string;
}

/**
 * Computed styles of one built rev. The runtime scripts are left out (a copy of the page without them, JavaScript on),
 * so the stylesheets alone decide: `data-sc-in` is in its pre-reveal state and `(scripting: none)` does not match.
 */
async function seen(revDir: string): Promise<Seen> {
  const page = readFileSync(join(revDir, "index.html"), "utf8");
  expect(page).toContain(`<link rel="stylesheet" href="runtime/scrollcraft.css">\n<link rel="stylesheet" href="styles.css">`);
  writeFileSync(join(revDir, "probe.html"), page.replace(SCROLL_BODY_TAGS, ""));
  const { chromium: pw } = await import("playwright-core");
  const browser = await pw.launch({ executablePath: chromium!, headless: true, chromiumSandbox: true, env: chromiumEnv() });
  try {
    const tab = await browser.newPage();
    await tab.goto(`file://${join(revDir, "probe.html")}`);
    // A string expression: this package's tsconfig has no DOM lib.
    return (await tab.evaluate(`(() => {
      const cs = (sel) => getComputedStyle(document.querySelector(sel));
      return {
        label: cs('a[href="#cellar"].rounded-full').color,
        button: cs("button").color,
        buttonWeight: cs("button").fontWeight,
        plainLink: cs("a.underline").color,
        section: cs("section.p-8").color,
        revealOpacity: cs("[data-sc-in]").opacity,
        stagePosition: cs(".sc-stage").position,
      };
    })()`)) as Seen;
  } finally {
    await browser.close();
  }
}

const RIGHT: Seen = {
  label: "rgb(17, 17, 17)",
  button: "rgb(17, 17, 17)",
  buttonWeight: "600",
  plainLink: "rgb(238, 237, 232)",
  section: "rgb(238, 237, 232)",
  revealOpacity: "0",
  stagePosition: "sticky",
};

describe.skipIf(!chromium)("scroll site computed styles against the runtime stylesheet (headless Chromium)", () => {
  it("a scroll build: utility colours win on links and buttons, a plain link inherits, reveal stays hidden and the stage stays sticky", async () => {
    const root = tmp();
    await build(spec("scroll"), root, "r1");
    expect(await seen(join(root, "r1"))).toEqual(RIGHT);
  });

  it("a rebuild of a static first build in scroll mode (the plan asks to scroll) shows the same", async () => {
    const root = tmp();
    expect(await build(spec("static"), root, "r1")).not.toContain("runtime/");
    await build(spec("scroll"), root, "r2");
    expect(await seen(join(root, "r2"))).toEqual(RIGHT);
  });

  it("a section rebuild of a scroll site shows the same", async () => {
    const root = tmp();
    const v1 = await build(spec("scroll"), root, "r1");
    await rebuildSiteSection({ ...media, spec: spec("scroll", hero("Let's go")), key: "hero", current: [{ path: "index", title: "Home", file: "index.html", html: v1 }], outDir: join(root, "r2"), mediaDir: join(root, "media") });
    expect(await seen(join(root, "r2"))).toEqual(RIGHT);
  });
});

describe("scroll site CSS (no browser)", () => {
  it("the runtime stylesheet is unlayered and resets a and button colour (why styles.css corrects them)", () => {
    const runtime = readFileSync(join(__dirname, "../src/site/runtime/scrollcraft.css"), "utf8");
    expect(runtime).not.toMatch(/@layer\b/);
    expect(runtime).toMatch(/:where\(a\) \{ color: inherit;/);
    expect(runtime).toMatch(/button, input, select, textarea \{ font: inherit; color: inherit; \}/);
  });

  it("a scroll build's styles.css ends with the unlayered colour correction and passes the CSS checks", async () => {
    const root = tmp();
    await build(spec("scroll"), root, "r1");
    const css = readFileSync(join(root, "r1", "styles.css"), "utf8");
    expect(css.endsWith(SCROLL_FALLBACK_CSS)).toBe(true);
    expect(SCROLL_FALLBACK_CSS).toMatch(/^:where\(a\) \{ color: revert-layer; \}$/m);
    expect(SCROLL_FALLBACK_CSS).toMatch(/^button, input, select, textarea \{ font: revert-layer; color: revert-layer; \}$/m);
    expect(cssProblems(css)).toEqual([]);
  });

  it("a static build has no correction (no runtime stylesheet to correct)", async () => {
    const root = tmp();
    await build(spec("static"), root, "r1");
    expect(readFileSync(join(root, "r1", "styles.css"), "utf8")).not.toContain("revert-layer");
  });
});
