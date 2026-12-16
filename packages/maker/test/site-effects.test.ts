import { expect, it } from "vitest";
import { readScrollRuntime } from "../src/site";
import { resolveChromium } from "../src/export";
import { launchSiteBrowser } from "./site-browser";

it.skipIf(!resolveChromium())(
  "samples act effects, dwell, drift, entry and stagger across scroll",
  async () => {
    const browser = await launchSiteBrowser();
    try {
      const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      const files = readScrollRuntime();
      await tab.setContent(`<style>${files.get("scrollcraft.css")}</style>
      <section data-sc-act="pan" data-sc-span="2" data-sc-drift="#000000"><div data-sc-stage class="sc-stage">
      <div data-sc-pan="0.5" style="width:1200px"></div><div data-sc-parallax="2"></div>
      <div data-sc-cue="0.2 0.8 0.5 0.5" data-sc-rise="2"></div>
      ${["lines", "words", "chars"].map((k) => `<div style="width:3ch;font:20px monospace" data-sc-cue="0.2 0.8 0.5 0.5" data-sc-kinetic="${k}">AA BB</div>`).join("")}
      ${["up", "down", "left", "right", "iris"].map((d) => `<div data-sc-reveal="${d}" data-sc-reveal-at="0 1"></div>`).join("")}
      <p data-sc-cue="0" data-sc-reveal="up">Load</p>
      <p data-sc-cue="0.2" data-sc-reveal="up">Hold</p>
      <p data-sc-cue="0.6" data-sc-reveal="up">Late</p>
      <b data-sc-count="0 360" data-sc-count-at="0 1" data-sc-count-linear></b>
      <b data-sc-count="0 360" data-sc-count-at="0 1"></b>
      </div></section>
      <section data-sc-act="pin" data-sc-span="2" data-sc-dwell="1" data-sc-drift="#ffffff"><div data-sc-stage class="sc-stage"></div></section>
      <ul data-sc-in data-sc-stagger="60"><li>A</li><li>B</li><li>C</li></ul>
      <b data-sc-count="0 3,500" data-sc-count-ms="0"></b><div style="height:100vh"></div>`);
      for (const name of ["scrollcraft.js", "boot.js"] as const) await tab.addScriptTag({ content: files.get(name)!.toString() });
      const sample = async (y: number) =>
        (await tab.evaluate(`(async()=>{
      scrollTo({top:${y},behavior:"instant"});
      for(let i=0;i<4;i++)await new Promise(requestAnimationFrame);
      const one=s=>document.querySelector(s), all=s=>[...document.querySelectorAll(s)];
      return {
        rise:one("[data-sc-rise]").style.transform,
        kinetic:all("[data-sc-kinetic]").map(e=>[...e.querySelectorAll(".sc-split__i")].map(u=>Number(u.style.opacity))),
        wipe:all("[data-sc-reveal]").map(e=>e.style.clipPath),
        pan:one("[data-sc-pan]").style.transform,parallax:one("[data-sc-parallax]").style.transform,
        count:all("b").map(e=>e.textContent),
        dwell:Number(one("[data-sc-dwell]").style.getPropertyValue("--sc-p")),
        drift:document.documentElement.style.getPropertyValue("--sc-canvas"),
        entered:one("ul").classList.contains("sc-in"),
        stagger:all("li").filter(e=>e.classList.contains("sc-in")).map(e=>e.style.transitionDelay)
      }
    })()`)) as {
          rise: string;
          kinetic: number[][];
          wipe: string[];
          pan: string;
          parallax: string;
          count: string[];
          dwell: number;
          drift: string;
          entered: boolean;
          stagger: string[];
        };
      const start = await sample(0),
        q = await sample(200),
        ramp = await sample(280),
        mid = await sample(400),
        late = await sample(600),
        end = await sample(800);
      expect([start, ramp, mid, end].map((s) => s.rise)).toEqual(
        ["4.8", "2.4", "0", "4.8"].map((v) => "translate3d(0px, " + v + "vh, 0px)"),
      );
      for (const [i, n] of [2, 2, 4].entries()) {
        expect(start.kinetic[i]).toEqual(Array(n).fill(0));
        expect(ramp.kinetic[i]![0]).toBeGreaterThan(ramp.kinetic[i]![n - 1]!);
        expect(mid.kinetic[i]).toEqual(Array(n).fill(1));
        expect(end.kinetic[i]).toEqual(Array(n).fill(0));
      }
      expect(mid.wipe.slice(0, 5)).toEqual([
        "inset(0px 0px 50%)",
        "inset(50% 0px 0px)",
        "inset(0px 50% 0px 0px)",
        "inset(0px 0px 0px 50%)",
        "circle(39% at 50% 50%)",
      ]);
      expect(start.wipe.slice(0, 4).every((v) => v.includes("100%"))).toBe(true);
      expect(end.wipe.slice(0, 4).every((v) => !v.includes("100%") && !v.includes("50%"))).toBe(true);
      expect([start.wipe[4], end.wipe[4]]).toEqual(["circle(0% at 50% 50%)", "circle(78% at 50% 50%)"]);
      expect(mid.wipe[7]).toContain("100%");
      expect(end.wipe[7]).toBe(end.wipe[0]);
      expect.soft(start.wipe[5]).toBe(end.wipe[0]);
      expect.soft((await sample(320)).wipe[6]).toBe(end.wipe[0]);
      expect([start, mid, end].map((s) => s.pan)).toEqual([0, -150, -300].map((x) => "translate3d(" + x + "px, 0px, 0px)"));
      expect([start, mid, end].map((s) => s.parallax)).toEqual([-100, 0, 100].map((y) => "translate3d(0px, " + y + "px, 0px)"));
      expect.soft([q, mid, late].map((s) => s.count[0])).toEqual(["90", "180", "270"]);
      expect([q, mid, late].map((s) => s.count[1])).toEqual(["56", "180", "304"]);
      const d1 = await sample(1800),
        d2 = await sample(2000),
        d3 = await sample(2200);
      expect([d1.dwell, d2.dwell, d3.dwell]).toEqual([0.4375, 0.5, 0.5625]);
      expect([mid.drift, d1.drift, d2.drift]).toEqual(["rgb(0,0,0)", "rgb(204,204,204)", "rgb(255,255,255)"]);
      expect.soft((await sample(140)).drift).toBe("rgb(4,5,6)");
      expect.soft((await sample(0)).drift).toBe("");
      expect(start.entered).toBe(false);
      expect(start.stagger).toEqual([]);
      const entry = await sample(3200);
      expect(entry.entered).toBe(true);
      expect(entry.stagger).toEqual(["0ms", "60ms", "120ms"]);
      expect.soft(entry.count[2]).toBe("3,500");
      expect((await sample(0)).entered).toBe(true);
    } finally {
      await browser.close();
    }
  },
  15000,
);

it.skipIf(!resolveChromium())("cuts to the first drift for an unparsed canvas and restores it on rewind", async () => {
  const browser = await launchSiteBrowser();
  try {
    const tab = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    const files = readScrollRuntime();
    await tab.setContent(`<style>${files.get("scrollcraft.css")} :root { --sc-canvas: ivory }</style>
      <section data-sc-act="pin" data-sc-span="2" data-sc-drift="#ffffff">Light</section>`);
    for (const name of ["scrollcraft.js", "boot.js"] as const) await tab.addScriptTag({ content: files.get(name)!.toString() });
    const canvas = (y: number) => tab.evaluate(`(async () => {
      scrollTo({top:${y},behavior:"instant"});
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      return getComputedStyle(document.documentElement).getPropertyValue("--sc-canvas").trim();
    })()`);
    expect(await canvas(0)).toBe("ivory");
    expect(await canvas(140)).toBe("rgb(255,255,255)");
    expect(await canvas(0)).toBe("ivory");
  } finally {
    await browser.close();
  }
});
