/**
 * Q1, Stash patch 1 of the scroll runtime: the hero reads at load. In the page's first act (when it starts in the top
 * half of the first screen) a cue that enters at or before 0.1 is at full strength from progress 0 until its own
 * leave. Every other cue keeps the upstream 0.3.1 maths: the same page is driven through the same scroll positions
 * with the served (patched) runtime and with the upstream file (src/site/runtime/scrollcraft-0.3.1.js, also the stored
 * copy every rev keeps), and every other
 * cue's inline styles must be identical. Also the bench's first-screen check (scripts/site-bench/first-screen.mjs) on
 * small fixtures. Headless Chromium; skipped when none is installed.
 */
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SiteSpecSchema } from "@stash/schema";
import { chromiumEnv, resolveChromium } from "../src/export";
import { buildSite } from "../src/site";
import { SCROLL_RUNTIME_DIR, SCROLL_RUNTIME_STORED_HASHES } from "../src/site/runtime/hashes";

const chromium = resolveChromium();
const UPSTREAM = join(SCROLL_RUNTIME_DIR, "scrollcraft-0.3.1.js");
const SERVED = join(SCROLL_RUNTIME_DIR, "scrollcraft.js");
const FIRST_SCREEN = pathToFileURL(join(__dirname, "../../../scripts/site-bench/first-screen.mjs")).href;

/** The stored p3 hero (bench run n11c-2026-12-10) plus one-value cues: early (0.08) and late (0.3). */
const HERO = `<section data-sc-act="pin" data-sc-span="2" class="bg-[#0E0B0A] text-[#EEEDE8]"><div data-sc-stage class="sc-stage relative h-screen">
<p data-sc-cue="0 0.2">AI creative studio</p>
<h1 data-sc-kinetic="words" data-sc-cue="0.05 0.45" class="text-6xl">Ideas, directed by people. Rendered with machines.</h1>
<p data-sc-cue="0.08">Held from load</p>
<p data-sc-cue="0.45 0.75" data-sc-rise="2">We pair art direction with generative tools.</p>
<p data-sc-cue="0.3">Arrives later and stays</p>
<div data-sc-cue="0.65 0.9"><a href="#later">See the work</a></div>
</div></section>`;
/** A later pinned act with the same kinds of near-start cues: unchanged by the patch. */
const LATER = `<section data-sc-act="pin" data-sc-span="2" class="bg-[#EEEDE8] text-[#0E0B0A]" id="anchor-later"><div data-sc-stage class="sc-stage relative h-screen">
<h2 data-sc-kinetic="lines" data-sc-cue="0 0.5">Later act</h2><p data-sc-cue="0.05">Later hold</p><p data-sc-cue="0.4 0.9">Later middle</p>
</div></section>`;
/** Cues by the start of their text (the sanitizer removes ids other than anchor-*). */
const T = {
  eyebrow: "AI creative studio",
  title: "Ideas, directed by people",
  hold: "Held from load",
  lead: "We pair art direction",
  lateHold: "Arrives later and stays",
  buttons: "See the work",
} as const;
const FLOW = `<section class="p-16"><h2 data-sc-in>Flow section</h2><p>Plain copy.</p></section>`;
/** A static first screen (80vh), then a pinned act that starts in the lower half of the first screen. */
const STATIC_TOP = `<section class="h-[80vh] p-16"><h1>Static top</h1></section>`;

const media = { resolveMedia: () => null, fonts: [], defaultFont: null };
async function build(sections: { key: string; html: string }[], root: string): Promise<{ patched: string; upstream: string }> {
  const spec = SiteSpecSchema.parse({
    title: "Hero at load",
    mode: "scroll",
    palette: ["#0E0B0A", "#EEEDE8"],
    fontItemIds: [],
    pages: [{ path: "index", title: "Home", sections: sections.map((s) => ({ ...s, name: s.key })) }],
  });
  // A built rev stores upstream 0.3.1 (the stored pin); preview and export serve the patched file. Opened from disk, a
  // page runs the file beside it, so the patched arm gets the served file.
  const upstream = join(root, "upstream");
  await buildSite({ ...media, spec, outDir: upstream, mediaDir: join(root, "media") });
  expect(createHash("sha256").update(readFileSync(join(upstream, "runtime", "scrollcraft.js"))).digest("hex")).toBe(SCROLL_RUNTIME_STORED_HASHES["scrollcraft.js"]);
  const patched = join(root, "patched");
  cpSync(upstream, patched, { recursive: true });
  copyFileSync(SERVED, join(patched, "runtime", "scrollcraft.js"));
  return { patched, upstream };
}

type Cue = { id: string; opacity: string; transform: string; units: string[] };
type Browser = Awaited<ReturnType<(typeof import("playwright-core"))["chromium"]["launch"]>>;
let browser: Browser | null = null;
beforeAll(async () => {
  if (!chromium) return;
  const { chromium: pw } = await import("playwright-core");
  browser = await pw.launch({ executablePath: chromium, headless: true, chromiumSandbox: true, env: chromiumEnv() });
});
afterAll(async () => {
  await browser?.close();
});

/** Opens a built page and returns a function that scrolls to a fraction of the first act's travel and reads every cue. */
async function open(dir: string, viewport = { width: 1440, height: 900 }) {
  const tab = await browser!.newPage({ viewport });
  await tab.goto(pathToFileURL(join(dir, "index.html")).href);
  await tab.evaluate("document.fonts.ready");
  // Three frames: the runtime reads on scroll and on its own animation frame.
  const settle = () => tab.evaluate("new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(ok))))");
  await settle();
  // A string expression: this package's tsconfig has no DOM lib.
  const cues = async (): Promise<Cue[]> =>
    (await tab.evaluate(`[...document.querySelectorAll("[data-sc-cue]")].map((el) => ({
      id: el.textContent.trim().slice(0, 24), opacity: el.style.opacity, transform: el.style.transform,
      units: [...el.querySelectorAll(".sc-split__i")].map((u) => u.style.opacity + " " + u.style.transform),
    }))`)) as Cue[];
  /** Effective opacity of an element: own and ancestors' computed opacity times its lowest split unit. */
  const shown = async (id: string): Promise<number> =>
    (await tab.evaluate(`(() => {
      const el = [...document.querySelectorAll("[data-sc-cue]")].find((e) => e.textContent.trim().startsWith(${JSON.stringify(id)}));
      let o = 1; for (let e = el; e; e = e.parentElement) o *= parseFloat(getComputedStyle(e).opacity);
      let u = 1; for (const x of el.querySelectorAll(".sc-split__i")) u = Math.min(u, parseFloat(getComputedStyle(x).opacity));
      return o * u;
    })()`)) as number;
  /** Scroll to y px (instant: the page must be there) and let the runtime read. */
  const to = async (y: number) => {
    await tab.evaluate(`window.scrollTo({ top: ${y}, behavior: "instant" })`);
    await settle();
    expect([y, await tab.evaluate("scrollY")]).toEqual([y, y]);
  };
  /** Pixel y of progress p of the first act (pinned: travel = height - viewport). */
  const at = async (p: number) => (await tab.evaluate(`(() => { const a = document.querySelector("[data-sc-act]"); const top = a.getBoundingClientRect().top + scrollY; return Math.round(top + ${p} * (a.offsetHeight - innerHeight)); })()`)) as number;
  const height = (await tab.evaluate("document.documentElement.scrollHeight - innerHeight")) as number;
  return { tab, cues, shown, to, at, height, close: () => tab.close() };
}

describe.skipIf(!chromium)("scroll runtime patch 1: the hero reads at load (headless Chromium)", { timeout: 60_000 }, () => {
  let dirs: { patched: string; upstream: string };
  beforeAll(async () => {
    dirs = await build(
      [
        { key: "hero", html: HERO },
        { key: "flow", html: FLOW },
        { key: "later", html: LATER },
        { key: "flow-2", html: FLOW.replace("Flow section", "Second flow") },
      ],
      mkdtempSync(join(tmpdir(), "stash-hero-at-load-")),
    );
  });

  it("applies only the documented Stash patches to upstream, by unique context", () => {
    const patches = [
    ["     data-sc-pan=\"0.6\"        on a wide rail inside data-sc-act=\"pan\". p drives\n                              horizontal travel. Value = extra travel multiplier.\n     data-sc-parallax=\"-0.2\"  translateY by rate * act-progress * viewport.\n                              Negative = moves up faster than scroll (recedes).\n     data-sc-cue=\"0.1 0.5\"    opacity/rise keyed to p. One value = enter+hold.\n",
     "     data-sc-pan=\"0.6\"        on a wide rail inside data-sc-act=\"pan\". p drives\n                              horizontal travel. Value = extra travel multiplier.\n     data-sc-parallax=\"-0.2\"  translateY by rate * (progress - 0.5) * 100px.\n                              Negative = moves up faster than scroll (recedes).\n     data-sc-cue=\"0.1 0.5\"    opacity/rise keyed to p. One value = enter+hold.\n"],
    ["  var smooth = function (x) { x = clamp01(x); return x * x * (3 - 2 * x); };\n  var lerp = function (a, b, t) { return a + (b - a) * t; };\n\n  // Monotone dwell remap. Settles the camera mid-act (where the copy peaks) and\n",
     "  var smooth = function (x) { x = clamp01(x); return x * x * (3 - 2 * x); };\n  var lerp = function (a, b, t) { return a + (b - a) * t; };\n  // Stash House patch 1 (hero at load): in the first act, when that act starts\n  // in the top half of the first screen, a cue that enters at or before this\n  // progress has no ramp-in. It is at full strength from p = 0 until its own\n  // leave, so the hero reads before any scroll. 0.1 of a span-2 pin is under one\n  // wheel tick at 900 px. Every other cue keeps the upstream maths.\n  var LOAD_CUE_MAX = 0.1;\n\n  // Monotone dwell remap. Settles the camera mid-act (where the copy peaks) and\n"],
    ["    var progressBar = root.querySelector('[data-sc-progress]');\n    var docEl = document.documentElement;\n\n    // One rate for the page, overridable per clip. Read from the mount root, the\n",
     "    var progressBar = root.querySelector('[data-sc-progress]');\n    var docEl = document.documentElement;\n    // Stash patch 3: blend the first drift from the original canvas and restore it on rewind.\n    var originalCanvas = docEl.style.getPropertyValue('--sc-canvas');\n    var baseCanvas = { rgb: parseColor(getComputedStyle(docEl).getPropertyValue('--sc-canvas')) };\n\n    // One rate for the page, overridable per clip. Read from the mount root, the\n"],
    ["      Array.prototype.forEach.call(el.querySelectorAll('[data-sc-reveal]'), function (c) {\n        var nums = (c.getAttribute('data-sc-reveal-at') || '0 0.5').trim().split(/\\s+/).map(parseFloat);\n        act.reveals.push({ el: c, dir: c.getAttribute('data-sc-reveal') || 'up', from: nums[0] || 0, to: nums[1] || 0.5 });\n      });\n\n",
     "      Array.prototype.forEach.call(el.querySelectorAll('[data-sc-reveal]'), function (c) {\n        var nums = (c.getAttribute('data-sc-reveal-at') || '0 0.5').trim().split(/\\s+/).map(parseFloat);\n        // Stash patch 2: a cued wipe follows the same entrance as opacity, including the hero at load.\n        var cue = c.hasAttribute('data-sc-reveal-at') ? null : act.cues.find(function (q) { return q.el === c; });\n        act.reveals.push({ el: c, dir: c.getAttribute('data-sc-reveal') || 'up', from: nums[0], to: nums[1], cue: cue });\n      });\n\n"],
    ["        var num = function (s) { return parseFloat(String(s).replace(/,/g, '')) || 0; };\n        act.counts.push({\n          el: c, a: num(nums[0]), b: num(nums[1]),\n          tpl: nums[1] || '0', from: at[0], to: at[1], last: null\n        });\n",
     "        var num = function (s) { return parseFloat(String(s).replace(/,/g, '')) || 0; };\n        act.counts.push({\n          el: c, a: num(nums[0]), b: num(nums[1]), linear: c.hasAttribute('data-sc-count-linear'),\n          tpl: nums[1] || '0', from: at[0], to: at[1], last: null\n        });\n"],
    ["        var nums = spec(c);\n        var a = num(nums[0]), b = num(nums[1]), tpl = nums[1] || '0';\n        var ms = parseFloat(c.getAttribute('data-sc-count-ms')) || 1400;\n        if (reduce || ms <= 0) { c.textContent = formatNum(b, tpl); return; }\n        var t0 = null, last = null;\n",
     "        var nums = spec(c);\n        var a = num(nums[0]), b = num(nums[1]), tpl = nums[1] || '0';\n        var ms = parseFloat(c.getAttribute('data-sc-count-ms'));\n        if (isNaN(ms)) ms = 1400;\n        if (reduce || ms <= 0) { c.textContent = formatNum(b, tpl); return; }\n        var t0 = null, last = null;\n"],
    ["\n        // cues\n        for (var c = 0; c < a.cues.length; c++) {\n          var q = a.cues[c];\n          var vis;\n          if (q.to === null) {\n            vis = smooth((a.p - q.from) / 0.18);\n          } else {\n",
     "\n        // cues\n        var atLoad = i === 0 && a.top < vh * 0.5;\n        for (var c = 0; c < a.cues.length; c++) {\n          var q = a.cues[c];\n          var vis;\n          if (atLoad && q.from <= LOAD_CUE_MAX) {\n            // Stash patch 1: held from p = 0; the leave is the upstream one.\n            if (q.to === null) vis = 1;\n            else {\n              var lwin = Math.max(q.to - q.from, 0.001);\n              var lout = q.to - lwin * q.rOut;\n              vis = a.p <= lout ? 1 : smooth(1 - (a.p - lout) / Math.max(q.to - lout, 0.001));\n            }\n          } else if (q.to === null) {\n            vis = smooth((a.p - q.from) / 0.18);\n          } else {\n"],
    ["        for (var rv = 0; rv < a.reveals.length; rv++) {\n          var R = a.reveals[rv];\n          var t = smooth((a.p - R.from) / Math.max(R.to - R.from, 0.001));\n          var pct = ((1 - t) * 100).toFixed(2);\n          R.el.style.clipPath =\n",
     "        for (var rv = 0; rv < a.reveals.length; rv++) {\n          var R = a.reveals[rv];\n          var t;\n          if (R.cue) {\n            var start = R.cue.from;\n            var duration = R.cue.to === null ? 0.18 : Math.max(R.cue.to - start, 0.001) * R.cue.rIn;\n            t = atLoad && start <= LOAD_CUE_MAX ? 1 : duration ? smooth((a.p - start) / duration) : Number(a.p >= start);\n          } else {\n            t = smooth((a.p - R.from) / Math.max(R.to - R.from, 0.001));\n          }\n          var pct = ((1 - t) * 100).toFixed(2);\n          R.el.style.clipPath =\n"],
    ["        for (var ct = 0; ct < a.counts.length; ct++) {\n          var K = a.counts[ct];\n          var kt = smooth((a.p - K.from) / Math.max(K.to - K.from, 0.001));\n          var val = lerp(K.a, K.b, kt);\n          var out = formatNum(val, K.tpl);\n",
     "        for (var ct = 0; ct < a.counts.length; ct++) {\n          var K = a.counts[ct];\n          var kt = (K.linear ? clamp01 : smooth)((a.p - K.from) / Math.max(K.to - K.from, 0.001));\n          var val = lerp(K.a, K.b, kt);\n          var out = formatNum(val, K.tpl);\n"],
    ["        if (D.act.raw > 0 && D.act.raw < 1) {\n          driftA = D; driftT = smooth(D.act.raw / 0.35);\n          driftB = drifts[d - 1] || D;\n          break;\n        }\n",
     "        if (D.act.raw > 0 && D.act.raw < 1) {\n          driftA = D; driftT = smooth(D.act.raw / 0.35);\n          driftB = drifts[d - 1] || (baseCanvas.rgb ? baseCanvas : D); // Stash patch 4: never guess the base.\n          break;\n        }\n"],
    ["      if (act.rail) act.railExtra = parseFloat(act.rail.getAttribute('data-sc-pan')) || 0;\n",
     "      if (act.rail) act.railExtra = parseFloat(act.rail.getAttribute('data-sc-pan')) || 0;\n      if (act.rail) act.railTransform = act.rail.style.transform; // Stash patch 5\n"],
    ["          if (over > 0) {\n            var extra = over * (a.railExtra || 0);\n            a.rail.style.transform = 'translate3d(' + (-(over + extra) * a.p).toFixed(2) + 'px,0,0)';\n          }\n        }\n",
     "          if (over > 0) {\n            var extra = over * (a.railExtra || 0);\n            a.rail.style.transform = 'translate3d(' + (-(over + extra) * a.p).toFixed(2) + 'px,0,0)';\n            a.railMoved = true;\n          } else if (a.railMoved) {\n            // Stash patch 5: a resize that removes the overflow drops the travel this runtime wrote, back to the\n            // rail's own inline transform (none: its classes apply again). A rail that never moved is left alone.\n            a.rail.style.transform = a.railTransform;\n            a.railMoved = false;\n          }\n        }\n"],
    ["          var on = vis > 0.5;\n          if (on !== (q.state === 1)) { q.state = on ? 1 : 0; q.el.style.pointerEvents = on ? 'auto' : 'none'; }\n        }\n\n        // parallax",
     "          // Stash patch 5: the first pass (state -1) writes too, so a cue hidden at load takes no clicks. Under reduced\n          // motion the page stylesheet shows every cue, so every cue keeps its clicks.\n          var on = reduce || vis > 0.5;\n          if (on !== (q.state === 1) || q.state === -1) { q.state = on ? 1 : 0; q.el.style.pointerEvents = on ? 'auto' : 'none'; }\n        }\n\n        // parallax"],
    ["      if (driftA) {\n        docEl.style.setProperty('--sc-canvas', mixColor(driftB.rgb, driftA.rgb, driftT));\n      }\n\n",
     "      if (driftA) {\n        docEl.style.setProperty('--sc-canvas', mixColor(driftB.rgb, driftA.rgb, driftT));\n      } else if (drifts.length) {\n        docEl.style.setProperty('--sc-canvas', originalCanvas);\n      }\n\n"],
    ] as const;
    let expected = readFileSync(UPSTREAM, "utf8");
    for (const [original, patched] of patches) {
      expect(expected.split(original)).toHaveLength(2);
      expected = expected.replace(original, () => patched);
    }
    expect(readFileSync(SERVED, "utf8")).toBe(expected);
  });

  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ])
    it(`at ${viewport.width}: near-start cues of the first act are full at load; late ones stay hidden; the upstream file hid the heading`, async () => {
      const now = await open(dirs.patched, viewport);
      const old = await open(dirs.upstream, viewport);
      try {
        expect(await now.shown(T.title)).toBeGreaterThanOrEqual(0.999);
        expect(await now.shown(T.eyebrow)).toBeGreaterThanOrEqual(0.999);
        expect(await now.shown(T.hold)).toBeGreaterThanOrEqual(0.999);
        for (const late of [T.lead, T.lateHold, T.buttons]) expect(await now.shown(late)).toBe(0);
        expect(await old.shown(T.title)).toBeLessThan(0.1);
        expect(await old.shown(T.eyebrow)).toBeLessThan(0.1);
      } finally {
        await now.close();
        await old.close();
      }
    });

  it("does not pop: the heading stays full from progress 0 through its old ramp-in and on to its leave, then leaves as before", async () => {
    const now = await open(dirs.patched);
    const old = await open(dirs.upstream);
    try {
      // Upstream "0.05 0.45": ramp-in ends at 0.05 + 0.4 * 0.3 = 0.17, leave starts at 0.45 - 0.12 = 0.33.
      for (const p of [0, 0.01, 0.03, 0.05, 0.08, 0.11, 0.14, 0.17, 0.25, 0.32]) {
        await now.to(await now.at(p));
        expect([p, await now.shown(T.title)]).toEqual([p, expect.closeTo(1, 2)]);
      }
      // From the leave on, the same as upstream.
      for (const p of [0.36, 0.4, 0.44, 0.5]) {
        await now.to(await now.at(p));
        await old.to(await old.at(p));
        expect([p, await now.shown(T.title)]).toEqual([p, expect.closeTo(await old.shown(T.title), 3)]);
      }
      // A one-value cue that enters at 0.08 holds to the end of the act.
      await now.to(await now.at(0.99));
      expect(await now.shown(T.hold)).toBeGreaterThanOrEqual(0.999);
    } finally {
      await now.close();
      await old.close();
    }
  });

  it("every other cue matches upstream 0.3.1 at every scroll position (later act, late cues)", async () => {
    const now = await open(dirs.patched);
    const old = await open(dirs.upstream);
    try {
      const changed = new Set<string>([T.eyebrow, T.title, T.hold].map((t) => t.slice(0, 24)));
      let compared = 0;
      for (let i = 0; i <= 40; i++) {
        const y = Math.round((now.height * i) / 40);
        await now.to(y);
        await old.to(y);
        const [a, b] = [await now.cues(), await old.cues()];
        expect(a.map((c) => c.id)).toEqual(b.map((c) => c.id));
        for (let k = 0; k < a.length; k++) {
          if ([...changed].some((t) => a[k]!.id.startsWith(t.slice(0, 18)))) continue;
          expect([y, a[k]]).toEqual([y, b[k]]);
          compared++;
        }
      }
      expect(compared).toBe(41 * 6);
    } finally {
      await now.close();
      await old.close();
    }
  });

  it("a page whose first act starts in the lower half of the first screen is unchanged", async () => {
    const d = await build(
      [
        { key: "top", html: STATIC_TOP },
        { key: "later", html: LATER },
        { key: "flow", html: FLOW },
      ],
      mkdtempSync(join(tmpdir(), "stash-hero-at-load-low-")),
    );
    const now = await open(d.patched);
    const old = await open(d.upstream);
    try {
      for (let i = 0; i <= 20; i++) {
        const y = Math.round((now.height * i) / 20);
        await now.to(y);
        await old.to(y);
        expect([y, await now.cues()]).toEqual([y, await old.cues()]);
      }
    } finally {
      await now.close();
      await old.close();
    }
  });

  it("the bench first-screen check: pass with the patched runtime, fail with upstream", async () => {
    const { firstScreen } = (await import(FIRST_SCREEN)) as { firstScreen: (page: unknown) => Promise<{ pass: boolean; reason: string | null; heading: { tag: string } | null }> };
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      const now = await open(dirs.patched, viewport);
      const old = await open(dirs.upstream, viewport);
      try {
        expect(await firstScreen(now.tab)).toMatchObject({ pass: true, reason: null, heading: { tag: "h1" } });
        expect(await firstScreen(old.tab)).toMatchObject({ pass: false, reason: expect.stringMatching(/^opacity 0\.\d+ below 0\.9$/) });
      } finally {
        await now.close();
        await old.close();
      }
    }
  });
});

describe.skipIf(!chromium)("bench first-screen check on stored fixtures (headless Chromium)", { timeout: 60_000 }, () => {
  const dir = join(__dirname, "fixtures", "first-screen");
  const check = async (file: string, viewport = { width: 1440, height: 900 }) => {
    const { firstScreen } = (await import(FIRST_SCREEN)) as { firstScreen: (page: unknown) => Promise<Record<string, unknown>> };
    const tab = await browser!.newPage({ viewport });
    try {
      await tab.goto(pathToFileURL(join(dir, file)).href);
      return await firstScreen(tab);
    } finally {
      await tab.close();
    }
  };

  it("passes a readable heading and fails a faded, a far-down and a missing one", async () => {
    expect(await check("pass.html")).toMatchObject({ pass: true, heading: { tag: "h1", text: "Readable at load" }, reason: null });
    expect(await check("pass.html", { width: 390, height: 844 })).toMatchObject({ pass: true });
    expect(await check("fail.html")).toMatchObject({ pass: false, heading: { tag: "h1" }, reason: "opacity 0.200 below 0.9; box 32,1200 to 1408,1272 is not inside the viewport" });
  });

  it("fails a heading that a clip-path on it or an ancestor hides fully or mostly", async () => {
    expect(await check("clipped.html")).toMatchObject({ pass: false, opacity: 1, shown: 0, reason: "clip-path leaves 0.000 of the box (below 0.9)" });
    const { firstScreen } = (await import(FIRST_SCREEN)) as { firstScreen: (page: unknown) => Promise<Record<string, unknown>> };
    const tab = await browser!.newPage();
    const page = (clip: string) => `<!doctype html><body style="margin:0"><h1 style="margin:32px;font-size:48px;clip-path:${clip}">Heading</h1></body>`;
    try {
      for (const [clip, pass] of [
        ["inset(0 0 60% 0)", false],
        ["circle(0% at 50% 50%)", false],
        ["inset(0 0 5% 0)", true],
        ["inset(0 round 8px)", true],
      ] as const) {
        await tab.setContent(page(clip));
        expect([clip, await firstScreen(tab)]).toEqual([clip, expect.objectContaining({ pass })]);
      }
      // A circle is measured as a circle: a heading inside the circle's bounding square but outside the circle is hidden.
      const corner = (r: number) =>
        `<!doctype html><body style="margin:0"><div style="position:relative;width:200px;height:200px;clip-path:circle(${r}px at 50% 50%)"><h1 style="position:absolute;left:20px;top:20px;width:20px;height:20px;margin:0;font-size:10px">H</h1></div></body>`;
      await tab.setContent(corner(80));
      expect(await firstScreen(tab)).toMatchObject({ pass: false, shown: 0 });
      await tab.setContent(corner(140));
      expect(await firstScreen(tab)).toMatchObject({ pass: true, shown: 1 });
    } finally {
      await tab.close();
    }
  });

  it("fails a runtime reveal heading (data-sc-reveal=\"up\") in the first pinned act at load", async () => {
    const d = await build(
      [{ key: "hero", html: `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen"><h1 data-sc-reveal="up" class="text-6xl">Wiped in on scroll</h1></div></section>` }, { key: "flow", html: FLOW }],
      mkdtempSync(join(tmpdir(), "stash-first-screen-reveal-")),
    );
    const { firstScreen } = (await import(FIRST_SCREEN)) as { firstScreen: (page: unknown) => Promise<Record<string, unknown>> };
    const page = await open(d.patched);
    try {
      expect(await firstScreen(page.tab)).toMatchObject({ pass: false, opacity: 1, shown: 0, reason: expect.stringMatching(/^clip-path leaves 0\.000/) });
    } finally {
      await page.close();
    }
  });

  it("uses the first h2 when there is no h1, and fails a page with neither", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "stash-first-screen-"));
    writeFileSync(join(tmp, "h2.html"), "<!doctype html><body><h2>Only an h2</h2></body>");
    writeFileSync(join(tmp, "none.html"), "<!doctype html><body><p>No heading</p></body>");
    const { firstScreen } = (await import(FIRST_SCREEN)) as { firstScreen: (page: unknown) => Promise<Record<string, unknown>> };
    const tab = await browser!.newPage();
    try {
      await tab.goto(pathToFileURL(join(tmp, "h2.html")).href);
      expect(await firstScreen(tab)).toMatchObject({ pass: true, heading: { tag: "h2" } });
      await tab.goto(pathToFileURL(join(tmp, "none.html")).href);
      expect(await firstScreen(tab)).toMatchObject({ pass: false, heading: null, reason: "no h1 or h2" });
    } finally {
      await tab.close();
    }
  });
});

describe.skipIf(!chromium)("bench full-page capture scrolls through once (headless Chromium)", { timeout: 60_000 }, () => {
  it("shows an entry reveal below the fold that a shot taken at the top leaves blank", async () => {
    const dirs = await build(
      [
        { key: "top", html: `<section class="h-[250vh] p-16"><h1>Top</h1></section>` },
        { key: "steps", html: `<section class="p-16"><h2>Steps</h2><ol data-sc-in data-sc-stagger="80"><li>One</li><li>Two</li></ol></section>` },
        // A long stagger: the last child starts 3 s after the list fires, then fades for 620 ms (a fixed 800 ms wait leaves it blank).
        { key: "slow", html: `<section class="p-16"><h2>Slow</h2><ul data-sc-in data-sc-stagger="1500"><li>A</li><li>B</li><li>C</li></ul></section>` },
        // A tail so the list can pass the runtime's trigger line (12% above the bottom edge).
        { key: "tail", html: `<section class="h-[60vh] p-16"><p>Tail</p></section>` },
      ],
      mkdtempSync(join(tmpdir(), "stash-scroll-through-")),
    );
    const { scrollThrough } = (await import(pathToFileURL(join(__dirname, "../../../scripts/site-bench/scroll-through.mjs")).href)) as {
      scrollThrough: (page: unknown) => Promise<{ waitedMs: number; pending: number; atBottom: boolean }>;
    };
    const tab = await browser!.newPage({ viewport: { width: 1440, height: 900 } });
    const items = `[...document.querySelectorAll("[data-sc-in] li")].map((e) => { let o = 1; for (let x = e; x; x = x.parentElement) o *= parseFloat(getComputedStyle(x).opacity); return o; })`;
    try {
      await tab.goto(pathToFileURL(join(dirs.patched, "index.html")).href);
      await tab.waitForTimeout(300);
      expect(await tab.evaluate(items)).toEqual([0, 0, 0, 0, 0]);
      const r = await scrollThrough(tab);
      expect(r.pending).toBe(0);
      expect(r.atBottom).toBe(true);
      expect(r.waitedMs).toBeLessThan(6000);
      expect(await tab.evaluate(items)).toEqual([1, 1, 1, 1, 1]);
      expect(await tab.evaluate("scrollY")).toBe(0);
    } finally {
      await tab.close();
    }
  });
});
