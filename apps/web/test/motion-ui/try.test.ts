// @vitest-environment node
// Try mode's page in real headless Chromium, in the frame the editor gives it, worked with a real mouse and keyboard.
import { createRequire } from "node:module";
import { chromiumEnv, resolveChromium } from "@stash/maker/export";
import type { MotionStudioSpec } from "@stash/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPreview, SANDBOX } from "@/motion-ui/preview";
import { card } from "../../../../packages/maker/test/fixtures/motion-studio";

// playwright-core is a packages/maker dependency (as in pointing.test.ts); these are the few calls used here.
interface Frame { evaluate<R, A = undefined>(fn: (arg: A) => R, arg?: A): Promise<Awaited<R>> }
interface Page {
  setContent(html: string): Promise<void>; frames(): Frame[]; evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<Awaited<R>>; close(): Promise<void>;
  mouse: { move(x: number, y: number): Promise<void>; down(): Promise<void>; up(): Promise<void> }; keyboard: { press(key: string): Promise<void> };
}
interface Browser { newPage(o: object): Promise<Page>; close(): Promise<void> }
const { chromium } = createRequire(new URL("../../../../packages/maker/package.json", import.meta.url))("playwright-core") as { chromium: { launch(o: object): Promise<Browser> } };
const CHROME = resolveChromium();

/** The list card with a click on its button and a hover on its title. */
function piece(): MotionStudioSpec {
  const spec = card();
  return {
    ...spec, durationMs: 3000,
    tracks: [...spec.tracks, { id: "title-fade", target: { part: "title" }, prop: "opacity", keys: [{ t: 2000, v: 1 }, { t: 2400, v: 0.5, ease: "linear" }], source: { status: "estimated" } }],
    markers: [...spec.markers, { id: "over", t: 2000, label: "Over" }, { id: "dim", t: 2400, label: "Dim" }],
    interactions: [{ id: "enter", trigger: "load", from: "start", to: "ready" }, { id: "add", trigger: "click", part: "add", from: "ready", to: "pressed" }, { id: "title", trigger: "hover", part: "title", from: "over", to: "dim" }],
  };
}

describe.skipIf(!CHROME)("trying the piece", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch({ executablePath: CHROME!, env: chromiumEnv(), chromiumSandbox: true }); }, 60_000);
  afterAll(async () => { await browser?.close(); });

  it("answers a click with the part hit, and runs nothing, while Try is off", async () => {
    const page = await browser.newPage({ viewport: { width: 500, height: 400 } });
    await page.setContent(`<body style="margin:0"></body>`);
    await page.evaluate(async ({ html, sandbox }) => {
      const frame = document.createElement("iframe"), w = window as unknown as { ask: (m: object, type: string) => Promise<unknown> };
      frame.setAttribute("sandbox", sandbox); frame.width = "400"; frame.height = "300"; frame.srcdoc = html; frame.style.border = "0";
      await new Promise((ok) => { frame.onload = ok; document.body.append(frame); });
      w.ask = (m, type) => new Promise((ok) => {
        addEventListener("message", function on(e: MessageEvent) { if (e.data.type === type) { removeEventListener("message", on); ok(e.data); } });
        frame.contentWindow!.postMessage({ ...m, channel: "test" }, "*");
      });
      await w.ask({ type: "init" }, "ready");
      await w.ask({ type: "seek", t: 1000, seq: 1 }, "settled");
    }, { html: buildPreview({ spec: piece(), urls: {} }).html, sandbox: SANDBOX });
    const frame = page.frames()[1]!;
    const count = () => frame.evaluate(() => document.querySelector('[data-part="count"]')!.textContent);
    const at = await frame.evaluate(() => { const r = document.querySelector('[data-part="add"]')!.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    expect(await count()).toBe("0");
    await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.up();
    const answer = await page.evaluate((point) => (window as unknown as { ask: (m: object, type: string) => Promise<{ id: string }> }).ask({ type: "hit", point, ticket: 1 }, "hit"), at);
    expect(answer.id).toBe("add");
    await new Promise((ok) => setTimeout(ok, 600)); // a run would take 150 ms to reach the count
    expect(await count()).toBe("0");
    await page.close();
  }, 60_000);

  it.each([
    { width: 1300, reducedMotion: "no-preference" }, { width: 390, reducedMotion: "no-preference" }, { width: 390, reducedMotion: "reduce" },
  ])("runs its interactions by mouse and keyboard at $width px, motion $reducedMotion", async ({ width, reducedMotion }) => {
    const page = await browser.newPage({ viewport: { width, height: 700 }, reducedMotion });
    const scale = Math.min(1, (width - 32) / 400);
    await page.setContent(`<body style="margin:0"><button id="before">Try it</button><div style="position:relative;width:${400 * scale}px;height:${300 * scale}px"></div><button id="after">Done</button></body>`);
    await page.evaluate(async ({ html, sandbox, scale }) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", sandbox); frame.width = "400"; frame.height = "300"; frame.srcdoc = html;
      frame.style.cssText = `position:absolute;left:0;top:0;border:0;transform-origin:top left;transform:scale(${scale})`;
      await new Promise((ok) => { frame.onload = ok; document.querySelector("div")!.append(frame); });
    }, { html: buildPreview({ spec: piece(), urls: {} }).live(), sandbox: SANDBOX, scale });
    const frame = page.frames()[1]!;
    const style = (part: string, prop: "opacity" | "transform") => frame.evaluate(([part, prop]) => getComputedStyle(document.querySelector(`[data-part="${part}"]`)!)[prop as "opacity"], [part, prop] as const);
    const count = () => frame.evaluate(() => document.querySelector('[data-part="count"]')!.textContent);
    const focused = () => frame.evaluate(() => (document.activeElement as HTMLElement).dataset.part ?? null);
    const top = await page.evaluate(() => document.querySelector("iframe")!.getBoundingClientRect().top, null);
    const over = async (part: string) => {
      const at = await frame.evaluate((part) => { const r = document.querySelector(`[data-part="${part}"]`)!.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, part);
      await page.mouse.move(at.x * scale, top + at.y * scale);
    };
    const click = async (part: string) => { await over(part); await page.mouse.down(); await page.mouse.up(); };

    // The entrance plays by itself; with reduced motion the piece stands where it ends.
    if (reducedMotion === "reduce") expect(await style("row-c", "opacity")).toBe("1");
    else expect(Number(await style("row-c", "opacity"))).toBeLessThan(1);
    await expect.poll(() => style("row-c", "opacity")).toBe("1");
    expect(await count()).toBe("0");

    // The count is checked before anything hovers the title: a piece has one playhead, and the hover states sit after the count changes.
    await click("add");
    await expect.poll(count).toBe("1");
    await click("add");
    await expect.poll(count).toBe("0");

    // Back into the piece from the button after it: the button first, then the title, whose hover the keyboard reaches too.
    await page.evaluate(() => document.getElementById("after")!.focus(), null);
    await page.keyboard.press("Shift+Tab");
    await expect.poll(focused).toBe("add");
    await page.keyboard.press("Enter");
    await expect.poll(count).toBe("1");
    await page.keyboard.press("Space");
    await expect.poll(count).toBe("0");
    await page.keyboard.press("Shift+Tab");
    await expect.poll(focused).toBe("title");
    await expect.poll(() => style("title", "opacity")).toBe("0.5");
    await page.keyboard.press("Shift+Tab");
    await expect.poll(() => style("title", "opacity")).toBe("1");

    await over("title");
    await expect.poll(() => style("title", "opacity")).toBe("0.5");
    await page.mouse.move(width - 1, 699);
    await expect.poll(() => style("title", "opacity")).toBe("1");
    await page.close();
  }, 60_000);
});
