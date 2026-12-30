import { describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { motionPage, renderMotion, validateMotionSpec } from "../../src/motion-studio";
import { withMotionPage } from "../../src/motion-studio/frames";
import { firstFrameCss } from "../../src/motion-studio/runtime";
import { canRender } from "./fixture";

describe("motion studio clipInset reduced-motion CSS", () => {
  it("emits explicit clip-path:none in reduced-motion CSS when start frame is clipped and still frame is open", () => {
    const raw: MotionStudioSpec = {
      version: 2, width: 200, height: 120, durationMs: 1000, background: "#ffffff",
      html: '<div data-part="wipe"></div>',
      styles: { wipe: { position: "absolute", left: 0, top: 0, width: 100, height: 60, background: "#111111" } },
      fit: {}, offsets: {}, slots: [], markers: [{ id: "s", t: 0, label: "Start" }, { id: "e", t: 1000, label: "End" }],
      interactions: [{ id: "in", trigger: "load", from: "s", to: "e" }],
      stillAt: "e",
      tracks: [{ id: "wipe-in", target: { part: "wipe" }, prop: "clipRight", keys: [{ t: 0, v: 100 }, { t: 1000, v: 0 }], source: { status: "estimated" } }],
      report: { recreated: ["wipe"], reused: [], notRecreated: [], confidence: "high" },
    };
    const checked = validateMotionSpec(raw);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const { doc } = renderMotion(checked.spec, {});
    const css = firstFrameCss(doc, {});
    const [initial, reduced] = css.split("@media (prefers-reduced-motion:reduce)");
    expect(initial).toContain("clip-path:inset(0% 100% 0% 0%)");
    expect(reduced).toContain("clip-path:none");
  });
});

describe.skipIf(!canRender)("motion studio animated clipInset (headless Chromium)", { timeout: 60_000 }, () => {
  it("reports shown:false when 100%-clipped, overrides inline clip consistently on seek, and restores on destroy()", async () => {
    const raw: MotionStudioSpec = {
      version: 2, width: 200, height: 120, durationMs: 1000, background: "#ffffff",
      html: '<div data-part="wipe"></div><div data-part="curtain"></div><button data-part="opener">Open</button><div data-part="panel"><button data-part="inside">Act</button></div>',
      styles: {
        wipe: { position: "absolute", left: 10, top: 10, width: 80, height: 60, background: "#111111" },
        curtain: { position: "absolute", left: 100, top: 10, width: 80, height: 60, background: "#2563eb", clipTop: 50 },
        opener: { position: "absolute", left: 10, top: 80, width: 40, height: 24 },
        panel: { position: "absolute", left: 60, top: 80, width: 80, height: 24, clipTop: 50, clipBottom: 50 },
        inside: { position: "absolute", left: 0, top: 0, width: 80, height: 24 },
      },
      fit: { opener: { mode: "shrink" }, inside: { mode: "shrink" } }, offsets: {}, slots: [],
      markers: [{ id: "a", t: 0, label: "Closed" }, { id: "b", t: 1000, label: "Open" }],
      interactions: [{ id: "toggle", trigger: "click", part: "opener", from: "a", to: "b", owns: ["panel"] }],
      tracks: [
        { id: "wipe-clip", target: { part: "wipe" }, prop: "clipRight", keys: [{ t: 0, v: 0 }, { t: 500, v: 100 }, { t: 1000, v: 0 }], source: { status: "estimated" } },
        { id: "curtain-open", target: { part: "curtain" }, prop: "clipTop", keys: [{ t: 0, v: 50 }, { t: 500, v: 0 }], source: { status: "estimated" } },
        { id: "panel-open", target: { part: "panel" }, prop: "clipTop", keys: [{ t: 0, v: 50 }, { t: 1000, v: 0 }], source: { status: "estimated" } },
        { id: "panel-open-b", target: { part: "panel" }, prop: "clipBottom", keys: [{ t: 0, v: 50 }, { t: 1000, v: 0 }], source: { status: "estimated" } },
      ],
      report: { recreated: ["wipe, curtain, and click-owned panel"], reused: [], notRecreated: [], confidence: "high" },
    };
    const checked = validateMotionSpec(raw);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    const html = motionPage(checked.spec, {});
    await withMotionPage({ html }, { width: 200, height: 120 }, {}, async (m) => {
      await m.seek(0);
      const r0 = await m.rects();
      expect(r0.wipe).toMatchObject({ own: [10, 10, 80, 60], shown: true });
      expect(r0.curtain).toMatchObject({ own: [100, 40, 80, 30], shown: true });
      await m.seek(500);
      const r500 = await m.rects();
      expect(r500.wipe!.shown).toBe(false);
      expect(r500.wipe!.own[2]).toBe(0);
      expect(r500.curtain).toMatchObject({ own: [100, 10, 80, 60], shown: true });
      await m.seek(1000);
      expect((await m.rects()).wipe).toMatchObject({ own: [10, 10, 80, 60], shown: true });
    });

    // Verify seek-history independence with pre-existing inline clip-path !important, click-owned inert, and destroy() restoration.
    const { chromium } = await import("playwright-core");
    const { resolveChromium, chromiumEnv } = await import("../../src/export/chromium");
    const browser = await chromium.launch({ executablePath: resolveChromium()!, headless: true, env: chromiumEnv() });
    try {
      const page = await browser.newPage({ viewport: { width: 200, height: 120 } });
      await page.setContent(html);
      const check = await page.evaluate(async () => {
        const w = window as unknown as { __motion: { seek(t: number, of?: number): Promise<void> } };
        const wipe = document.querySelector<HTMLElement>('[data-part="wipe"]')!;
        await w.__motion.seek(0);
        return { wipeClip: wipe.style.clipPath };
      });
      expect(check).toEqual({ wipeClip: "none" });

      // Direct inline !important seek-history determinism test + interactive click-owned inert + destroy() restoration using the embedded RUNTIME_JS.
      const { RUNTIME_JS } = await import("../../src/motion-studio/runtime.generated");
      const { doc } = renderMotion(checked.spec, {});
      await page.setContent(`<div id="r"><div class="sm-stage"><div data-part="wipe" style="clip-path: inset(12%) !important; position:absolute; left:10px; top:10px; width:80px; height:60px;"></div><button data-part="opener">Open</button><div data-part="panel"><button data-part="inside">Act</button></div></div></div>`);
      const determinism = await page.evaluate(async ({ code, d }) => {
        const mountMotion = (new Function(`${code}; return StashMotion.mountMotion;`))() as (r: HTMLElement, doc: unknown, o?: object) => { seek(ms: number, of?: number): Promise<void>; destroy(): void };
        const root = document.getElementById("r")!, wipe = root.querySelector<HTMLElement>('[data-part="wipe"]')!, panel = root.querySelector<HTMLElement>('[data-part="panel"]')!;
        const h = mountMotion(root, d, { interactive: true, reducedMotion: "ignore" });
        await h.seek(0);
        const direct0 = [wipe.style.getPropertyValue("clip-path"), wipe.style.getPropertyPriority("clip-path")];
        const inertClosed = panel.hasAttribute("inert");
        await h.seek(500);
        const mid = wipe.style.getPropertyValue("clip-path");
        await h.seek(1000, 0);
        const inertOpen = panel.hasAttribute("inert");
        await h.seek(0, 0);
        const back0 = [wipe.style.getPropertyValue("clip-path"), wipe.style.getPropertyPriority("clip-path")];
        const inertClosedAgain = panel.hasAttribute("inert");
        h.destroy();
        const restored = [wipe.style.getPropertyValue("clip-path"), wipe.style.getPropertyPriority("clip-path")];
        const inertAfter = panel.hasAttribute("inert");
        return { direct0, mid, back0, restored, inertClosed, inertOpen, inertClosedAgain, inertAfter };
      }, { code: RUNTIME_JS, d: doc });
      expect(determinism.direct0).toEqual(["none", ""]);
      expect(determinism.back0).toEqual(determinism.direct0);
      expect(determinism.mid).toContain("inset(");
      expect(determinism.restored).toEqual(["inset(12%)", "important"]);
      expect([determinism.inertClosed, determinism.inertOpen, determinism.inertClosedAgain, determinism.inertAfter]).toEqual([true, false, true, false]);
    } finally {
      await browser.close();
    }
  });

  it("transforms CSS inset() clips for mirrored/rotated elements and keeps zero-size wrappers with visible overflow shown", async () => {
    const html = `<style>
      body{margin:0;background:#fff}
      .mirror{position:absolute;left:20px;top:10px;width:80px;height:40px;background:#000;transform:scaleX(-1);clip-path:inset(0% 0% 0% 50%)}
      .rot{position:absolute;left:100px;top:20px;width:60px;height:20px;transform:rotate(90deg);transform-origin:0 0;clip-path:inset(0% 0% 0% 50%)}
      .clip{position:absolute;left:0;top:60px;width:100px;height:40px;clip-path:inset(0% 20% 0% 0%)}
      .zero{position:absolute;left:0;top:0;width:0;height:0}
      .overflow{position:absolute;left:10px;top:5px;width:50px;height:20px;background:#000}
    </style>
    <div class="mirror" data-part="mirror"></div>
    <div class="rot" data-part="rot"></div>
    <div class="clip" data-part="clip"><div class="zero" data-part="zero"><div class="overflow">hi</div></div></div>
    <script>window.__motion={ready:async()=>{},durationMs:100,seek(){},only(){}}</script>`;
    const { readPng } = await import("../../src/motion-studio/frames");
    const { r, png } = await withMotionPage({ html }, { width: 200, height: 120 }, {}, async (m) => ({ r: await m.rects(), png: await m.shot() }));
    const { rgb, width } = readPng(png), darkAt = (x: number, y: number) => rgb[(y * width + x) * 3]! < 64;
    // Mirrored horizontally: local clipLeft 50% removes local left half (0..40), leaving local right half (40..80), which scaleX(-1) maps to viewport LEFT [20..60].
    expect(r.mirror!.own.map(Math.round)).toEqual([20, 10, 40, 40]);
    expect([darkAt(35, 30), darkAt(80, 30)]).toEqual([true, false]);
    expect(r.mirror!.shown).toBe(true);
    // Rotated 90deg clockwise around (100, 20): local (30..60, 0..20) maps to viewport x:[80..100], y:[50..80].
    expect(r.rot!.own.map(Math.round)).toEqual([80, 50, 20, 30]);
    expect(r.rot!.shown).toBe(true);
    // Zero-size wrapper with visible overflowing child inside partially clipped ancestor stays shown: true.
    expect(r.zero!.own[2]).toBe(0);
    expect(r.zero!.content[2]).toBeGreaterThan(0);
    expect(r.zero!.shown).toBe(true);
  });
});
