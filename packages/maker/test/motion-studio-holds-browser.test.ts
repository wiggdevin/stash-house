// What a visitor holds on a piece, in a real browser with its own mouse and keyboard, against the same plain model.
import type { Browser, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MotionStudioSpec } from "@stash/schema";
import { exportMotionHtml, validateMotionSpec, type MotionHandle } from "../src/motion-studio";
import { KINDS, holds, model, seeded, type Kind } from "./fixtures/motion-holds";
import { testChromium } from "./render-tools";
import { launchSiteBrowser } from "./site-browser";

declare const document: any, window: any;
declare const player: MotionHandle;

describe.skipIf(!testChromium())("what is held on a piece in a browser", { timeout: 120_000 }, () => {
  let browser: Browser;
  beforeAll(async () => { browser = await launchSiteBrowser(); }, 60_000);
  afterAll(async () => { await browser?.close(); });
  async function open(spec: MotionStudioSpec): Promise<Page> {
    const r = validateMotionSpec(spec); if (!r.ok) throw new Error(r.errors.map((e) => e.message).join("\n"));
    const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
    await page.setContent(String(exportMotionHtml(r.spec).files[0]!.content)); await page.addStyleTag({ content: "html body{min-height:0;place-content:start;justify-items:start}" }); await page.evaluate(async () => { await player.ready(); player.setSpeed(16); });
    return page;
  }
  const x = (page: Page, part = "knob") => page.evaluate((p) => Number(/\(([-\d.]+)px/.exec(document.querySelector(`[data-part="${p}"]`).style.transform)?.[1] ?? 0), part);
  const comes = async (page: Page, want: number, part?: string) => { await expect.poll(() => x(page, part), { timeout: 4000 }).toBe(want); await page.waitForTimeout(40); expect(await x(page, part)).toBe(want); };

  const SPOT: Record<string, [number, number]> = { out: [360, 200], card: [30, 30], btn: [90, 90], lone: [270, 60] };
  it.each(KINDS)("shows the newest that is held, else rest, whatever a visitor does (%s)", async (kind: Kind) => {
    const setup = holds(kind), page = await open(setup.spec); let still = false;
    // The page says where the focus went and whether it can be seen, which the browser decides.
    await page.evaluate(() => { window.__seen = 0; window.__left = 0; window.addEventListener("blur", () => { window.__left++; }); window.__btn = document.querySelector('[data-part="btn"]'); for (const type of ["pointerup", "pointercancel", "keyup"]) document.addEventListener(type, (e: any) => { if (window.__hush) e.stopPropagation(); }, true); document.addEventListener("focusin", (e: any) => { window.__seen++; window.__shown = e.target.matches(":focus-visible"); }, true); });
    const only = Number(process.env.HOLDS_SEED) || 0;
    for (let n = 0; n < (only ? 1 : 60); n++) {
      const seed = only || KINDS.indexOf(kind) + KINDS.length * (n + 1); if (seed % KINDS.length !== KINDS.indexOf(kind)) break;
      const pick = seeded(seed), one = <T>(list: readonly T[]): T => list[pick(list.length)]!, m = model(setup), keys = new Set<string>(), log: string[] = []; m.loops(kind === "looping" && !still);
      let at = "out", down = false, there = true, seen = await page.evaluate(() => window.__seen), left = await page.evaluate(() => window.__left), focus: string[] = [], jog = 0;
      const chain = (p: string) => (p === "btn" ? (there ? ["btn", "card"] : ["card"]) : p === "out" ? [] : [p]);
      const over = () => { const now = chain(at); m.drop((i, by) => by === "over" && !now.includes(i.part)); for (const p of [...now].reverse()) m.take("hover", [p], "over"); };
      const spot = (): [number, number] => { const [a, b] = SPOT[at]!; return [a + jog, b]; };
      const move = async (to: string) => { at = to; const [a, b] = SPOT[to]!; await page.mouse.move(a + (jog = 1 - jog), b); over(); };
      /** Tells the model what the focus did. */
      const looked = async () => {
        const now = await page.evaluate(() => { const parts: string[] = []; for (let el = document.activeElement; el; el = el.parentElement) if (el.dataset?.part) parts.push(el.dataset.part); return { parts, seen: window.__seen, left: window.__left, shown: window.__shown }; });
        // Tab goes on from the last part to the browser itself, which leaves the window.
        if (now.left !== left) m.drop((_, by) => by !== "over"); left = now.left;
        m.drop((i, by) => /^(focus|key)/.test(by) && !now.parts.includes(i.part)); focus = now.parts;
        if (now.seen !== seen) { if (now.shown) m.take("hover", now.parts, "focus"); else m.drop((i, by) => by === "focus" && now.parts.includes(i.part)); }
        seen = now.seen;
      };
      const swap = async (on: boolean) => {
        if (on === there) return; there = on; if (!on) m.drop((i) => i.part === "btn");
        await page.evaluate((put) => { if (put) document.querySelector('[data-part="card"]').append(window.__btn); else window.__btn.remove(); player.refresh(); }, on); await looked(); await move(at);
      };
      const steps: Record<string, () => Promise<unknown>> = {
        out: () => move("out"), card: () => move("card"), btn: () => move("btn"), lone: () => move("lone"),
        down: async () => { if (down) return; down = true; m.take("press", chain(at), "pointer"); await page.mouse.down(); await looked(); },
        up: async () => { if (!down) return; down = false; m.drop((_, by) => by === "pointer"); await page.mouse.up(); await looked(); },
        right: async () => { if (down) return; await page.mouse.click(...spot(), { button: "right" }); await looked(); }, middle: async () => { if (down) return; await page.mouse.click(...spot(), { button: "middle" }); await looked(); },
        hush: () => page.evaluate(() => { window.__hush = !window.__hush; }),
        tab: async () => { await page.keyboard.press("Tab"); await looked(); },
        focus: async () => { const p = one(["card", "btn", "lone"]); await page.evaluate((q) => document.querySelector(`[data-part="${q}"]`)?.focus(), p); await looked(); },
        blur: async () => { await page.evaluate(() => document.activeElement.blur()); await looked(); },
        key: async () => { const code = one(["Space", "Enter", "NumpadEnter"]); if (!keys.has(code)) m.take("press", focus, code === "Space" ? "key S" : `key ${code}`); keys.add(code); await page.keyboard.down(code); await looked(); },
        lift: async () => { const code = one([...keys]); if (!code) return; keys.delete(code); m.drop((_, by) => by === (code === "Space" ? "key S" : `key ${code}`)); await page.keyboard.up(code); await looked(); },
        leave: async () => { m.drop((_, by) => by !== "over"); await page.evaluate(() => { window.dispatchEvent(new Event("blur")); document.activeElement.blur(); }); await looked(); },
        refresh: () => page.evaluate(() => player.refresh()), away: () => swap(false), back: () => swap(true),
        still: async () => { still = !still; m.loops(kind === "looping" && !still); m.again(); const told = page.evaluate(() => new Promise<void>((done) => window.matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", () => done(), { once: true }))); await page.emulateMedia({ reducedMotion: still ? "reduce" : "no-preference" }); await told; },
        wait: () => page.waitForTimeout(pick(30)),
      };
      const check = async () => {
        for (const clock of kind === "owned" ? ["knob", "mark"] : ["knob"]) {
          const want = m.want(clock), right = async () => (want === null ? (await page.evaluate(() => player.playing())) && (await x(page)) <= 10 : (await x(page, clock)) === want), until = Date.now() + 3000;
          // It may pass through the right place on its way, so it has to be there and stay.
          const stays = async () => { for (let k = 0; k < 2; k++) { if (!(await right())) return false; await page.waitForTimeout(20); } return true; };
          while (!(await stays()) && Date.now() < until) await page.waitForTimeout(10);
          if (!(await right())) throw new Error(`seed ${seed}, ${kind}: ${clock} is at ${await x(page, clock)}, not ${want ?? "in the loop"}, with ${m.says()} held, after ${log.join(" ")}`);
        }
      };
      const run = async (name: string) => { log.push(name); await steps[name]!(); };
      const names = [...Object.keys(steps), "btn", "btn", "down", "down", "up", "key", "lift", "back"];
      for (let k = 4 + pick(8); k > 0; k--) await run(one(names));
      await check();
      await run("up"); await run("out"); while (keys.size) await run("lift"); await run("blur"); await check();
      // Nothing is left over: the next press works, and lets go.
      await run("back"); for (const name of ["btn", "down", "up", "out", "blur"]) await run(name); await check();
    }
    await page.close();
  });

  /** The piece on a page that can scroll, with something to focus inside the part that is pressed on its own. */
  const tall = async (change: (spec: MotionStudioSpec) => void) => { const { spec } = holds("shared"); change(spec); const page = await open(spec); await page.addStyleTag({ content: "html body{min-height:3000px}" }); return page; };

  it("does not scroll the page for Space on something in a part that is pressed, and lets go when that loses the focus", async () => {
    const page = await tall(() => {}); await page.evaluate(() => { const el = document.createElement("span"); el.tabIndex = 0; el.textContent = "x"; document.querySelector('[data-part="lone"]').append(el); el.focus(); });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.keyboard.down("Space"); await comes(page, 110); await page.waitForTimeout(200); expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await page.evaluate(() => document.activeElement.blur()); await comes(page, 90);
    await page.close();
  });

  it("answers Enter once while it is kept down on a button inside a part that is clicked", async () => {
    const page = await tall((s) => { s.interactions = [{ id: "open", trigger: "click", part: "card", from: "m1000", to: "m1200" }]; });
    await page.locator('[data-part="btn"]').focus(); for (let n = 0; n < 4; n++) { await page.keyboard.down("Enter"); await page.waitForTimeout(60); }
    await page.keyboard.up("Enter"); await comes(page, 20); expect(await page.locator('[data-part="card"]').count()).toBe(1);
    await page.keyboard.press("Enter"); await comes(page, 0);
    await page.close();
  });

  it("keeps a press on the playhead of a piece that scrolls when the page is read again", async () => {
    const page = await tall((s) => { s.interactions = [{ id: "roll", trigger: "scroll", from: "m1000", to: "m1100" }, ...s.interactions.filter((i) => i.id === "push")]; });
    await page.mouse.move(90, 90); await page.mouse.down(); await comes(page, 80);
    await page.evaluate(() => player.refresh()); await comes(page, 80);
    await page.mouse.up(); await comes(page, 60);
    await page.close();
  });
});
