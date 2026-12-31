import { createHash } from "node:crypto";
import { copyFileSync, cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SiteSpecSchema } from "@stash/schema";
import { testChromium } from "./render-tools";
import { readScrollRuntime, readStoredScrollRuntime } from "../src/site";
import { SCROLL_RUNTIME_DIR, SCROLL_RUNTIME_STORED_HASHES } from "../src/site/runtime/hashes";
import { buildRev, launchSiteBrowser, tmpDir } from "./site-browser";

const chromium = testChromium();
const SERVED = join(SCROLL_RUNTIME_DIR, "scrollcraft.js");
const FIRST_SCREEN = pathToFileURL(join(__dirname, "../../../scripts/site-bench/first-screen.mjs")).href;
const SCROLL_THROUGH = pathToFileURL(join(__dirname, "../../../scripts/site-bench/scroll-through.mjs")).href;

const HERO = `<section data-sc-act="pin" data-sc-span="2" class="bg-[#0E0B0A] text-[#EEEDE8]"><div data-sc-stage class="sc-stage relative h-screen">
<p data-sc-cue="0 0.2">AI creative studio</p><h1 data-sc-kinetic="words" data-sc-cue="0.05 0.45" class="text-6xl">Ideas, directed by people. Rendered with machines.</h1>
<p data-sc-cue="0.08">Held from load</p><p data-sc-cue="0.45 0.75" data-sc-rise="2">We pair art direction with generative tools.</p>
<p data-sc-cue="0.3">Arrives later and stays</p><div data-sc-cue="0.65 0.9"><a href="#later">See the work</a></div></div></section>`;
const LATER = `<section data-sc-act="pin" data-sc-span="2" class="bg-[#EEEDE8] text-[#0E0B0A]" id="anchor-later"><div data-sc-stage class="sc-stage relative h-screen"><h2 data-sc-kinetic="lines" data-sc-cue="0 0.5">Later act</h2><p data-sc-cue="0.05">Later hold</p><p data-sc-cue="0.4 0.9">Later middle</p></div></section>`;
const FLOW = `<section class="p-16"><h2 data-sc-in>Flow section</h2><p>Plain copy.</p></section>`;
const T = { eyebrow: "AI creative studio", title: "Ideas, directed by people", hold: "Held from load", lead: "We pair art direction", lateHold: "Arrives later and stays", buttons: "See the work" } as const;

async function buildDual(sections: { key: string; html: string }[]) {
  const root = tmpDir("stash-hero-");
  const spec = SiteSpecSchema.parse({ title: "Hero at load", mode: "scroll", palette: ["#0E0B0A", "#EEEDE8"], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: sections.map((s) => ({ ...s, name: s.key })) }] });
  const b = await buildRev(spec, { root, dir: "upstream" });
  expect(createHash("sha256").update(readFileSync(join(b.outDir, "runtime", "scrollcraft.js"))).digest("hex")).toBe(SCROLL_RUNTIME_STORED_HASHES["scrollcraft.js"]);
  const patched = join(root, "patched");
  cpSync(b.outDir, patched, { recursive: true });
  copyFileSync(SERVED, join(patched, "runtime", "scrollcraft.js"));
  return { patched, upstream: b.outDir };
}

type Browser = Awaited<ReturnType<typeof launchSiteBrowser>>;
type Cue = { id: string; opacity: string; transform: string; units: string[] };
let browser: Browser | null = null;
beforeAll(async () => { if (chromium) browser = await launchSiteBrowser(); });
afterAll(async () => { await browser?.close(); });

async function open(dir: string, viewport = { width: 1440, height: 900 }, reducedMotion: "reduce" | "no-preference" = "no-preference") {
  const tab = await browser!.newPage({ viewport, reducedMotion });
  await tab.goto(pathToFileURL(join(dir, "index.html")).href);
  await tab.evaluate("document.fonts.ready");
  const settle = () => tab.evaluate("new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(ok))))");
  await settle();
  const cues = () => tab.evaluate(`[...document.querySelectorAll("[data-sc-cue]")].map((el) => ({ id: el.textContent.trim().slice(0, 24), opacity: el.style.opacity, transform: el.style.transform, units: [...el.querySelectorAll(".sc-split__i")].map((u) => u.style.opacity + " " + u.style.transform) }))`) as Promise<Cue[]>;
  const shown = (id: string) => tab.evaluate(`(() => { const el = [...document.querySelectorAll("[data-sc-cue]")].find((e) => e.textContent.trim().startsWith(${JSON.stringify(id)})); let o = 1; for (let e = el; e; e = e.parentElement) o *= parseFloat(getComputedStyle(e).opacity); let u = 1; for (const x of el.querySelectorAll(".sc-split__i")) u = Math.min(u, parseFloat(getComputedStyle(x).opacity)); return o * u; })()`) as Promise<number>;
  const to = async (y: number) => { await tab.evaluate(`window.scrollTo({ top: ${y}, behavior: "instant" })`); await settle(); expect([y, await tab.evaluate("scrollY")]).toEqual([y, y]); };
  const at = (p: number) => tab.evaluate(`(() => { const a = document.querySelector("[data-sc-act]"); const top = a.getBoundingClientRect().top + scrollY; return Math.round(top + ${p} * (a.offsetHeight - innerHeight)); })()`) as Promise<number>;
  const height = (await tab.evaluate("document.documentElement.scrollHeight - innerHeight")) as number;
  return { tab, cues, shown, to, at, height, settle, close: () => tab.close() };
}

describe.skipIf(!chromium)("scroll runtime patches 1-6 & effects (headless Chromium)", { timeout: 60_000 }, () => {
  let dirs: { patched: string; upstream: string };
  beforeAll(async () => { dirs = await buildDual([{ key: "hero", html: HERO }, { key: "flow", html: FLOW }, { key: "later", html: LATER }, { key: "flow-2", html: FLOW.replace("Flow section", "Second flow") }]); });

  it("served runtime differs from stored upstream 0.3.1 only by Stash patches 1-6", () => {
    const served = readScrollRuntime().get("scrollcraft.js")!.toString("utf8");
    const upstream = readStoredScrollRuntime().get("scrollcraft.js")!.toString("utf8");
    expect(served).not.toBe(upstream);
    for (const marker of ["LOAD_CUE_MAX", "Stash patch 2", "Stash patch 3", "Stash patch 4", "Stash patch 5", "Stash patch 6"]) {
      expect([served.includes(marker), upstream.includes(marker)]).toEqual([true, false]);
    }
  });

  it.each([{ width: 1440, height: 900 }, { width: 390, height: 844 }])("patch 1 at $width: near-start hero cues full at load, late hidden, bench firstScreen passes patched & fails upstream", async (viewport) => {
    const { firstScreen } = (await import(FIRST_SCREEN)) as { firstScreen: (p: unknown) => Promise<{ pass: boolean; reason: string | null; heading: { tag: string } | null }> };
    const now = await open(dirs.patched, viewport), old = await open(dirs.upstream, viewport);
    try {
      for (const id of [T.title, T.eyebrow, T.hold]) expect(await now.shown(id)).toBeGreaterThanOrEqual(0.999);
      for (const id of [T.lead, T.lateHold, T.buttons]) expect(await now.shown(id)).toBe(0);
      expect(await old.shown(T.title)).toBeLessThan(0.1);
      expect(await old.shown(T.eyebrow)).toBeLessThan(0.1);
      expect(await firstScreen(now.tab)).toMatchObject({ pass: true, reason: null, heading: { tag: "h1" } });
      expect(await firstScreen(old.tab)).toMatchObject({ pass: false, reason: expect.stringMatching(/^opacity 0\.\d+ below 0\.9$/) });
    } finally { await now.close(); await old.close(); }
  });

  it("patch 1 does not pop through ramp-in, leaves as upstream, matches upstream on every other cue and when first act is below fold", async () => {
    const now = await open(dirs.patched), old = await open(dirs.upstream);
    try {
      const changed = new Set([T.eyebrow, T.title, T.hold].map((t) => t.slice(0, 18)));
      let compared = 0;
      for (let i = 0; i <= 40; i++) {
        const y = Math.round((now.height * i) / 40);
        await now.to(y); await old.to(y);
        const [a, b] = [await now.cues(), await old.cues()];
        expect(a.map((c) => c.id)).toEqual(b.map((c) => c.id));
        for (let k = 0; k < a.length; k++) if (![...changed].some((t) => a[k]!.id.startsWith(t))) { expect([y, a[k]]).toEqual([y, b[k]]); compared++; }
      }
      expect(compared).toBe(41 * 6);
      for (const p of [0, 0.01, 0.03, 0.05, 0.08, 0.11, 0.14, 0.17, 0.25, 0.32]) { await now.to(await now.at(p)); expect([p, await now.shown(T.title)]).toEqual([p, expect.closeTo(1, 2)]); }
      for (const p of [0.36, 0.4, 0.44, 0.5]) { await now.to(await now.at(p)); await old.to(await old.at(p)); expect([p, await now.shown(T.title)]).toEqual([p, expect.closeTo(await old.shown(T.title), 3)]); }
      await now.to(await now.at(0.99)); expect(await now.shown(T.hold)).toBeGreaterThanOrEqual(0.999);
    } finally { await now.close(); await old.close(); }

    const low = await buildDual([{ key: "top", html: `<section class="h-[80vh] p-16"><h1>Static top</h1></section>` }, { key: "later", html: LATER }, { key: "flow", html: FLOW }]);
    const ln = await open(low.patched), lo = await open(low.upstream);
    try {
      for (let i = 0; i <= 20; i++) { const y = Math.round((ln.height * i) / 20); await ln.to(y); await lo.to(y); expect([y, await ln.cues()]).toEqual([y, await lo.cues()]); }
    } finally { await ln.close(); await lo.close(); }
  });

  it("bench firstScreen & scrollThrough check fixtures, clip-path, reveal, h2 fallback and below-fold stagger", async () => {
    const { firstScreen } = (await import(FIRST_SCREEN)) as { firstScreen: (p: unknown) => Promise<Record<string, unknown>> };
    const { scrollThrough } = (await import(SCROLL_THROUGH)) as { scrollThrough: (p: unknown) => Promise<{ waitedMs: number; pending: number; atBottom: boolean }> };
    const fDir = join(__dirname, "fixtures", "first-screen"), tab = await browser!.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await tab.goto(pathToFileURL(join(fDir, "pass.html")).href);
      expect(await firstScreen(tab)).toMatchObject({ pass: true, heading: { tag: "h1", text: "Readable at load" }, reason: null });
      await tab.setViewportSize({ width: 390, height: 844 });
      expect(await firstScreen(tab)).toMatchObject({ pass: true });
      await tab.setViewportSize({ width: 1440, height: 900 });
      await tab.goto(pathToFileURL(join(fDir, "fail.html")).href);
      expect(await firstScreen(tab)).toMatchObject({ pass: false, heading: { tag: "h1" }, reason: "opacity 0.200 below 0.9; box 32,1200 to 1408,1272 is not inside the viewport" });
      await tab.goto(pathToFileURL(join(fDir, "clipped.html")).href);
      expect(await firstScreen(tab)).toMatchObject({ pass: false, opacity: 1, shown: 0, reason: "clip-path leaves 0.000 of the box (below 0.9)" });
      for (const [clip, pass] of [["inset(0 0 60% 0)", false], ["circle(0% at 50% 50%)", false], ["inset(0 0 5% 0)", true], ["inset(0 round 8px)", true]] as const) {
        await tab.setContent(`<!doctype html><body style="margin:0"><h1 style="margin:32px;font-size:48px;clip-path:${clip}">Heading</h1></body>`);
        expect([clip, await firstScreen(tab)]).toEqual([clip, expect.objectContaining({ pass })]);
      }
      const corner = (r: number) => `<!doctype html><body style="margin:0"><div style="position:relative;width:200px;height:200px;clip-path:circle(${r}px at 50% 50%)"><h1 style="position:absolute;left:20px;top:20px;width:20px;height:20px;margin:0;font-size:10px">H</h1></div></body>`;
      await tab.setContent(corner(80)); expect(await firstScreen(tab)).toMatchObject({ pass: false, shown: 0 });
      await tab.setContent(corner(140)); expect(await firstScreen(tab)).toMatchObject({ pass: true, shown: 1 });
      const tmp = tmpDir(); writeFileSync(join(tmp, "h2.html"), "<!doctype html><body><h2>Only an h2</h2></body>"); writeFileSync(join(tmp, "none.html"), "<!doctype html><body><p>No heading</p></body>");
      await tab.goto(pathToFileURL(join(tmp, "h2.html")).href); expect(await firstScreen(tab)).toMatchObject({ pass: true, heading: { tag: "h2" } });
      await tab.goto(pathToFileURL(join(tmp, "none.html")).href); expect(await firstScreen(tab)).toMatchObject({ pass: false, heading: null, reason: "no h1 or h2" });
    } finally { await tab.close(); }

    const rev = await buildDual([{ key: "hero", html: `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen"><h1 data-sc-reveal="up" class="text-6xl">Wiped in on scroll</h1></div></section>` }, { key: "flow", html: FLOW }]);
    const rp = await open(rev.patched);
    try { expect(await firstScreen(rp.tab)).toMatchObject({ pass: false, opacity: 1, shown: 0, reason: expect.stringMatching(/^clip-path leaves 0\.000/) }); } finally { await rp.close(); }

    const st = await buildDual([
      { key: "top", html: `<section class="h-[250vh] p-16"><h1>Top</h1></section>` },
      { key: "steps", html: `<section class="p-16"><h2>Steps</h2><ol data-sc-in data-sc-stagger="80"><li>One</li><li>Two</li></ol></section>` },
      { key: "slow", html: `<section class="p-16"><h2>Slow</h2><ul data-sc-in data-sc-stagger="1500"><li>A</li><li>B</li><li>C</li></ul></section>` },
      { key: "tail", html: `<section class="h-[60vh] p-16"><p>Tail</p></section>` },
    ]);
    const stab = await browser!.newPage({ viewport: { width: 1440, height: 900 } });
    const items = `[...document.querySelectorAll("[data-sc-in] li")].map((e) => { let o = 1; for (let x = e; x; x = x.parentElement) o *= parseFloat(getComputedStyle(x).opacity); return o; })`;
    try {
      await stab.goto(pathToFileURL(join(st.patched, "index.html")).href);
      await stab.waitForTimeout(300);
      expect(await stab.evaluate(items)).toEqual([0, 0, 0, 0, 0]);
      const r = await scrollThrough(stab);
      expect([r.pending, r.atBottom, r.waitedMs < 6000, await stab.evaluate(items), await stab.evaluate("scrollY")]).toEqual([0, true, true, [1, 1, 1, 1, 1], 0]);
    } finally { await stab.close(); }
  });

  it("patch 5: pan rail resize/untouched transform, stacked cue click-through and reduced-motion clicks", async () => {
    const RAIL = `<section data-sc-act="pan" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen overflow-hidden"><div data-sc-pan="0" class="flex w-[1200px] h-full"><p class="w-[400px] shrink-0">One</p><p class="w-[400px] shrink-0">Two</p><p class="w-[400px] shrink-0">Three</p></div></div></section>`;
    const SKEWED = RAIL.replace('data-sc-pan="0" class="flex w-[1200px] h-full"', 'data-sc-pan="0" class="flex w-[600px] h-full skew-x-3"').replaceAll("w-[400px]", "w-[200px]");
    const STACKED = `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen"><div data-sc-cue="0 0.4" class="sc-copy sc-copy--center"><a href="#later" class="inline-block p-8 text-2xl">Start here</a></div><div data-sc-cue="0.6 0.9" class="sc-copy sc-copy--center"><p class="p-16 text-4xl">Later words that cover the link</p></div></div></section>`;
    const CTA = `<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage relative h-screen"><div data-sc-cue="0.6"><a href="#later" class="inline-block p-8 text-2xl">Book a call</a></div></div></section>`;
    const mk = (html: string) => buildDual([{ key: "a", html }, { key: "b", html: FLOW }]);

    const r1 = await open((await mk(RAIL)).patched, { width: 800, height: 600 });
    try {
      await r1.tab.evaluate(`(() => { const a = document.querySelector("[data-sc-act]"); window.scrollTo({ top: a.getBoundingClientRect().top + scrollY + a.offsetHeight - innerHeight, behavior: "instant" }); })()`);
      await r1.settle();
      expect(await r1.tab.evaluate(`document.querySelector("[data-sc-pan]").style.transform`)).toBe("translate3d(-400px, 0px, 0px)");
      await r1.tab.setViewportSize({ width: 1400, height: 600 }); await r1.settle(); await r1.tab.evaluate("window.scrollBy(0, 0)"); await r1.settle();
      expect((await r1.tab.evaluate(`document.querySelector("[data-sc-pan]").getBoundingClientRect().left`)) as number).toBeGreaterThanOrEqual(0);
    } finally { await r1.close(); }

    const r2 = await open((await mk(SKEWED)).patched, { width: 1200, height: 800 });
    try {
      const rail = (await r2.tab.evaluate(`(() => { const r = document.querySelector("[data-sc-pan]"); return { inline: r.style.transform, computed: getComputedStyle(r).transform }; })()`)) as { inline: string; computed: string };
      expect([rail.inline, rail.computed !== "none"]).toEqual(["", true]);
    } finally { await r2.close(); }

    const r3 = await open((await mk(CTA)).patched, { width: 1200, height: 800 }, "reduce");
    try {
      const hit = (await r3.tab.evaluate(`(() => { const a = [...document.querySelectorAll("a")].find((e) => e.textContent.trim() === "Book a call"); const r = a.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); const cue = a.closest("[data-sc-cue]"); return { inLink: a.contains(top), opacity: getComputedStyle(cue).opacity, pointer: getComputedStyle(cue).pointerEvents }; })()`)) as { inLink: boolean; opacity: string; pointer: string };
      expect([hit.opacity, hit.pointer !== "none", hit.inLink]).toEqual(["1", true, true]);
    } finally { await r3.close(); }

    const r4 = await open((await mk(STACKED)).patched, { width: 1200, height: 800 });
    try {
      const hit = (await r4.tab.evaluate(`(() => { const a = [...document.querySelectorAll("a")].find((e) => e.textContent.trim() === "Start here"); const r = a.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { inLink: a.contains(top), hidden: [...document.querySelectorAll("[data-sc-cue]")].map((c) => getComputedStyle(c).opacity + " " + getComputedStyle(c).pointerEvents) }; })()`)) as { inLink: boolean; hidden: string[] };
      expect(hit.hidden[1]).toMatch(/^0 /);
      expect(hit.inLink).toBe(true);
    } finally { await r4.close(); }
  });

  it("samples act effects, dwell, drift, entry, stagger and unparsed canvas rewind", async () => {
    const files = readScrollRuntime(), tab = await browser!.newPage({ viewport: { width: 1000, height: 800 } });
    try {
      await tab.setContent(`<style>${files.get("scrollcraft.css")}</style>
      <section data-sc-act="pan" data-sc-span="2" data-sc-drift="#000000"><div data-sc-stage class="sc-stage">
      <div data-sc-pan="0.5" style="width:1200px"></div><div data-sc-parallax="2"></div><div data-sc-cue="0.2 0.8 0.5 0.5" data-sc-rise="2"></div>
      ${["lines", "words", "chars"].map((k) => `<div style="width:3ch;font:20px monospace" data-sc-cue="0.2 0.8 0.5 0.5" data-sc-kinetic="${k}">AA BB</div>`).join("")}
      ${["up", "down", "left", "right", "iris"].map((d) => `<div data-sc-reveal="${d}" data-sc-reveal-at="0 1"></div>`).join("")}
      <p data-sc-cue="0" data-sc-reveal="up">Load</p><p data-sc-cue="0.2" data-sc-reveal="up">Hold</p><p data-sc-cue="0.6" data-sc-reveal="up">Late</p>
      <b data-sc-count="0 360" data-sc-count-at="0 1" data-sc-count-linear></b><b data-sc-count="0 360" data-sc-count-at="0 1"></b></div></section>
      <section data-sc-act="pin" data-sc-span="2" data-sc-dwell="1" data-sc-drift="#ffffff"><div data-sc-stage class="sc-stage"></div></section>
      <ul data-sc-in data-sc-stagger="60"><li>A</li><li>B</li><li>C</li></ul><b data-sc-count="0 3,500" data-sc-count-ms="0"></b><div style="height:100vh"></div>`);
      for (const name of ["scrollcraft.js", "boot.js"] as const) await tab.addScriptTag({ content: files.get(name)!.toString() });
      const sample = (y: number) => tab.evaluate(`(async()=>{ scrollTo({top:${y},behavior:"instant"}); for(let i=0;i<4;i++)await new Promise(requestAnimationFrame); const one=s=>document.querySelector(s), all=s=>[...document.querySelectorAll(s)]; return { rise:one("[data-sc-rise]").style.transform, kinetic:all("[data-sc-kinetic]").map(e=>[...e.querySelectorAll(".sc-split__i")].map(u=>Number(u.style.opacity))), wipe:all("[data-sc-reveal]").map(e=>e.style.clipPath), pan:one("[data-sc-pan]").style.transform, parallax:one("[data-sc-parallax]").style.transform, count:all("b").map(e=>e.textContent), dwell:Number(one("[data-sc-dwell]").style.getPropertyValue("--sc-p")), drift:document.documentElement.style.getPropertyValue("--sc-canvas"), entered:one("ul").classList.contains("sc-in"), stagger:all("li").filter(e=>e.classList.contains("sc-in")).map(e=>e.style.transitionDelay) }; })()`) as Promise<{ rise: string; kinetic: number[][]; wipe: string[]; pan: string; parallax: string; count: string[]; dwell: number; drift: string; entered: boolean; stagger: string[] }>;
      const [start, q, ramp, mid, late, end] = [await sample(0), await sample(200), await sample(280), await sample(400), await sample(600), await sample(800)];
      expect([start, ramp, mid, end].map((s) => s.rise)).toEqual(["4.8", "2.4", "0", "4.8"].map((v) => `translate3d(0px, ${v}vh, 0px)`));
      for (const [i, n] of [2, 2, 4].entries()) {
        expect([start.kinetic[i], mid.kinetic[i], end.kinetic[i]]).toEqual([Array(n).fill(0), Array(n).fill(1), Array(n).fill(0)]);
        expect(ramp.kinetic[i]![0]).toBeGreaterThan(ramp.kinetic[i]![n - 1]!);
      }
      expect(mid.wipe.slice(0, 5)).toEqual(["inset(0px 0px 50%)", "inset(50% 0px 0px)", "inset(0px 50% 0px 0px)", "inset(0px 0px 0px 50%)", "circle(39% at 50% 50%)"]);
      expect([start.wipe.slice(0, 4).every((v) => v.includes("100%")), end.wipe.slice(0, 4).every((v) => !v.includes("100%") && !v.includes("50%")), start.wipe[4], end.wipe[4], mid.wipe[7]!.includes("100%"), end.wipe[7]]).toEqual([true, true, "circle(0% at 50% 50%)", "circle(78% at 50% 50%)", true, end.wipe[0]]);
      expect.soft(start.wipe[5]).toBe(end.wipe[0]);
      expect.soft((await sample(320)).wipe[6]).toBe(end.wipe[0]);
      expect([start, mid, end].map((s) => s.pan)).toEqual([0, -150, -300].map((x) => `translate3d(${x}px, 0px, 0px)`));
      expect([start, mid, end].map((s) => s.parallax)).toEqual([-100, 0, 100].map((y) => `translate3d(0px, ${y}px, 0px)`));
      expect.soft([q, mid, late].map((s) => s.count[0])).toEqual(["90", "180", "270"]);
      expect([q, mid, late].map((s) => s.count[1])).toEqual(["56", "180", "304"]);
      const [d1, d2, d3] = [await sample(1800), await sample(2000), await sample(2200)];
      expect([[d1.dwell, d2.dwell, d3.dwell], [mid.drift, d1.drift, d2.drift]]).toEqual([[0.4375, 0.5, 0.5625], ["rgb(0,0,0)", "rgb(204,204,204)", "rgb(255,255,255)"]]);
      expect.soft((await sample(140)).drift).toBe("rgb(4,5,6)");
      expect.soft((await sample(0)).drift).toBe("");
      const entry = await sample(3200);
      expect([start.entered, start.stagger, entry.entered, entry.stagger, (await sample(0)).entered]).toEqual([false, [], true, ["0ms", "60ms", "120ms"], true]);
      expect.soft(entry.count[2]).toBe("3,500");

      await tab.setContent(`<style>${files.get("scrollcraft.css")} :root { --sc-canvas: ivory }</style><section data-sc-act="pin" data-sc-span="2" data-sc-drift="#ffffff">Light</section>`);
      for (const name of ["scrollcraft.js", "boot.js"] as const) await tab.addScriptTag({ content: files.get(name)!.toString() });
      const canvas = (y: number) => tab.evaluate(`(async () => { scrollTo({top:${y},behavior:"instant"}); for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame); return getComputedStyle(document.documentElement).getPropertyValue("--sc-canvas").trim(); })()`);
      expect([await canvas(0), await canvas(140), await canvas(0)]).toEqual(["ivory", "rgb(255,255,255)", "ivory"]);
    } finally { await tab.close(); }
  });

  describe("patch 6: tilt and magnet lean with a phone", () => {
    const PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><style>a,i{display:block;height:40px}</style><section data-sc-act="flow" style="height:600px"><div id="t" data-sc-tilt="6" style="height:100px"></div><div id="m" data-sc-magnet="0.05" style="height:200px;width:390px"></div><div id="z" data-sc-tilt="0" style="height:20px"></div><a id="a" href="#x">Buy</a><i id="r" role="link">Go</i><p id="p">Scene</p></section><section id="other" style="height:240px">Still</section>`;
    const open = async (o: { ask?: "granted" | "denied"; reduce?: boolean; mouse?: boolean; body?: string } = {}) => {
      const context = await browser!.newContext({ viewport: { width: 390, height: 844 }, ...(o.mouse ? {} : { hasTouch: true, isMobile: true }), reducedMotion: o.reduce ? "reduce" : "no-preference" });
      const tab = await context.newPage(), files = readScrollRuntime();
      // The browser offers the sensor to secure pages only.
      await tab.route("https://phone.test/", (r) => r.fulfill({ contentType: "text/html", body: o.body ?? PAGE }));
      await tab.goto("https://phone.test/");
      await tab.evaluate(`window.asked = 0; ${o.ask ? `DeviceOrientationEvent.requestPermission = () => { window.asked++; return Promise.resolve("${o.ask}"); };` : "delete DeviceOrientationEvent.requestPermission;"}
        window.send = (b, g) => dispatchEvent(new DeviceOrientationEvent("deviceorientation", { alpha: 0, beta: b, gamma: g }));
        window.sensors = 0; const add = window.addEventListener.bind(window); window.addEventListener = (t, ...r) => { if (t === "deviceorientation") window.sensors++; return add(t, ...r); };
        const raf = window.requestAnimationFrame.bind(window); window.leanFrames = 0;
        window.requestAnimationFrame = (f) => { if (f.name === "step" || f.name === "pointerTick") window.leanFrames++; return raf(f); };`);
      for (const name of ["scrollcraft.js", "boot.js"] as const) await tab.addScriptTag({ content: files.get(name)!.toString() });
      // Hold the phone at one angle, then turn it, and read where each part came to rest: [x, y], or none if it never moved.
      const turn = (from: [number, number], to: [number, number]) => tab.evaluate(`(async () => {
        send(${from}); for (let i = 0; i < 50; i++) { send(${to}); await new Promise(requestAnimationFrame); }
        const n = (id) => { const e = document.getElementById(id); return e ? (e.style.transform.match(/-?[\\d.]+(?=deg|px)/g) || []).map(Number).filter((v) => v !== 1100).slice(0, 2) : []; };
        return { t: n("t"), m: n("m"), z: n("z") }; })()`) as Promise<{ t: number[]; m: number[]; z: number[] }>;
      const asked = async (id: string) => { await tab.locator(`#${id}`).tap(); await tab.waitForTimeout(30); return tab.evaluate("window.asked"); };
      return { tab, turn, asked, frames: () => tab.evaluate("window.leanFrames"), close: () => context.close() };
    };
    const using = async (o: Parameters<typeof open>[0], run: (p: Awaited<ReturnType<typeof open>>) => Promise<void>) => { const p = await open(o); try { await run(p); } finally { await p.close(); } };
    const NONE = { t: [], m: [], z: [] };

    it("follows a turn within its range, each way, and strength 0 stays still", () => using({}, async ({ turn }) => {
      const right = await turn([45, 0], [45, 15]);
      expect(right.t[1]).toBeGreaterThan(1); expect(right.t[1]).toBeLessThanOrEqual(6);
      expect(right.m[0]).toBeGreaterThan(2); expect(right.m[0]).toBeLessThanOrEqual(9.75);
      expect(right.z).toEqual([]);
      await using({}, async (p) => { const left = await p.turn([45, 0], [45, -15]); expect(left.t[1]).toBeLessThan(-1); expect(left.m[0]).toBeLessThan(-2); });
      await using({}, async (p) => { const up = await p.turn([45, 0], [60, 0]); expect(up.t[0]).toBeLessThan(-1); expect(up.m[1]).toBeGreaterThan(1); expect(Math.abs(up.t[1]!)).toBeLessThan(0.1); });
    }));
    it.each([
      ["upright, where gamma flips by 180", [89.99, -90], [89.99, 90]],
      ["on its side, where beta means almost nothing", [0, 89.9], [0.1, 89.9]],
      ["face down, where beta wraps", [179.99, 0], [-179.99, 0]],
    ] as const)("does not swing %s", (_, from, to) => using({}, async ({ turn }) => {
      const r = await turn([...from], [...to]);
      expect([...r.t, ...r.m].filter((v) => Math.abs(v) > 0.1)).toEqual([]);
    }));
    it("keeps a lean when beta wraps", () => using({}, async ({ tab, turn }) => {
      const before = await turn([170, 0], [179.99, 0]);
      expect(Math.abs(before.t[0]!)).toBeGreaterThan(0.5);
      const after = Number(await tab.evaluate(`(async () => { for (let i = 0; i < 25; i++) { send(-179.99, 0); await new Promise(requestAnimationFrame); } return document.getElementById("t").style.transform.match(/rotateX\\((-?[\\d.]+)/)[1]; })()`));
      expect(Math.abs(after - before.t[0]!)).toBeLessThan(0.5);
    }));
    it("draws only while something moves", () => using({}, async ({ tab, turn, frames }) => {
      await tab.waitForTimeout(100);
      expect(await frames(), "no sensor yet").toBe(0);
      await turn([45, 0], [45, 15]);
      expect(await frames()).toBeGreaterThan(5);
      await tab.waitForTimeout(1500);
      const settled = await frames();
      await tab.waitForTimeout(200);
      expect(await frames(), "came to rest").toBe(settled);
    }));
    it("asks an iPhone's owner once, from a real tap on the moving section and never on a control", () => using({ ask: "granted" }, async ({ tab, turn, asked }) => {
      expect(await turn([45, 0], [45, 15])).toEqual(NONE);
      expect([await asked("other"), await asked("r"), await asked("a")]).toEqual([0, 0, 0]);
      expect(tab.url(), "the link still works").toBe("https://phone.test/#x");
      expect([await asked("p"), await asked("p")]).toEqual([1, 1]);
      expect((await turn([45, 0], [45, 15])).t[1]).toBeGreaterThan(1);
    }));
    it("asks for a section that itself moves, and for nothing on a spotlight-only page", async () => {
      await using({ ask: "granted", body: `<!doctype html><section id="s" data-sc-tilt="4" style="height:300px">Scene</section>` }, async ({ asked }) => expect(await asked("s")).toBe(1));
      await using({ ask: "granted", body: `<!doctype html><header id="s" data-stash-section="top" style="height:300px"><p data-sc-tilt="4">Scene</p></header><section id="o" style="height:200px"><p data-sc-tilt="0">Still</p></section>` }, async ({ asked }) => expect([await asked("o"), await asked("s")]).toEqual([0, 1]));
      await using({ ask: "granted", body: `<!doctype html><section><p id="s" data-sc-tilt="4" style="height:200px">Scene</p><section id="o" style="height:240px">Still</section></section>` }, async ({ asked }) => expect([await asked("o"), await asked("s")]).toEqual([0, 1]));
      const spot = `<!doctype html><section id="s" data-sc-spotlight style="height:300px">Scene</section>`;
      await using({ ask: "granted", body: spot }, async ({ asked }) => expect(await asked("s")).toBe(0));
      await using({ body: spot }, async ({ tab }) => expect(await tab.evaluate("window.sensors")).toBe(0));
      await using({}, async ({ tab }) => expect(await tab.evaluate("window.sensors")).toBe(1));
    });
    it("stays still when refused, with reduced motion, or with a mouse and no phone", async () => {
      await using({ ask: "denied" }, async ({ turn, asked, frames }) => { expect(await asked("p")).toBe(1); expect([await turn([45, 0], [45, 15]), await frames()]).toEqual([NONE, 0]); });
      await using({ reduce: true }, async ({ turn, frames }) => expect([await turn([45, 0], [45, 15]), await frames()]).toEqual([NONE, 0]));
      await using({ mouse: true }, async ({ turn }) => { const r = await turn([45, 0], [45, 15]); expect([...r.t, ...r.m].filter((v) => v !== 0)).toEqual([]); });
    });
    it("goes level when reduced motion is turned on later", () => using({}, async ({ tab, turn }) => {
      expect((await turn([45, 0], [45, 15])).t[1]).toBeGreaterThan(1);
      await tab.emulateMedia({ reducedMotion: "reduce" });
      await expect.poll(() => tab.evaluate(`document.getElementById("t").style.transform`), { message: "with no further sensor event" }).toBe("");
      expect(await turn([45, 0], [45, 15])).toEqual(NONE);
    }));
    it("still follows a mouse", () => using({ mouse: true }, async ({ tab }) => {
      await tab.mouse.move(100, 50); await tab.mouse.move(350, 60);
      await expect.poll(async () => Number(((await tab.locator("#t").getAttribute("style")) ?? "").match(/rotateY\((-?[\d.]+)/)?.[1] ?? 0)).toBeGreaterThan(1);
      await tab.locator("#z").hover(); await tab.waitForTimeout(150);
      expect((await tab.locator("#z").getAttribute("style")) ?? "").not.toContain("rotate");
    }));
    it("leaves an element with a magnet of 0 its own transform", () => using({ mouse: true, body: `<!doctype html><section><p id="z" data-sc-magnet="0" style="transform:skewX(3deg)">a</p></section>` }, async ({ tab, frames }) => {
      await tab.mouse.move(50, 20); await tab.waitForTimeout(100);
      expect([await tab.locator("#z").getAttribute("style"), await frames()]).toEqual(["transform:skewX(3deg)", 0]);
    }));
    it.each([[0, [45, 0], [45, 15]], [90, [0, -45], [15, -45]], [180, [-45, 0], [-45, -15]], [270, [0, 45], [-15, 45]]] as const)("leans the same way with the screen turned %i degrees", (angle, from, to) => using({}, async ({ tab, turn }) => {
      await tab.evaluate(`Object.defineProperty(screen.orientation, "angle", { get: () => ${angle} })`);
      const r = await turn([...from], [...to]);
      expect(r.t[1]).toBeGreaterThan(1); expect(r.m[0]).toBeGreaterThan(2);
    }));
    it("leans fully sideways when held upright", () => using({}, async ({ turn }) => {
      // The right edge drops 15 degrees with the glass facing you: gravity stays in the plane of the screen.
      expect((await turn([89.9, 0], [75, 89.9])).t[1]).toBeGreaterThan(3);
    }));
    it("does not draw for sensor noise, and comes back to nothing", () => using({}, async ({ tab, frames }) => {
      await tab.evaluate(`(async () => { for (let i = 0; i < 60; i++) { send(45, i % 2 ? 0.01 : -0.01); await new Promise(requestAnimationFrame); } })()`);
      expect(await frames()).toBe(0);
      const end = await tab.evaluate(`(async () => { const go = async (n, g) => { for (let i = 0; i < n; i++) { send(45, g); await new Promise(requestAnimationFrame); } }; await go(20, 10); await go(150, 0); return new Promise((ok) => { let n = 0; const real = Date.now; Date.now = () => real() + n * 200; const id = setInterval(() => { send(45, 0); if (++n > 250) { clearInterval(id); ok(document.getElementById("t").style.transform); } }, 4); }); })()`);
      expect(end).toBe("");
    }));
    it("puts everything back when the page is taken down", () => using({}, async ({ tab, turn }) => {
      expect((await turn([45, 0], [45, 15])).t[1]).toBeGreaterThan(1);
      await tab.evaluate("[...ScrollCraft.instances].forEach((i) => i.destroy())");
      expect(await turn([45, 0], [45, 15])).toEqual(NONE);
    }));
  });
});
