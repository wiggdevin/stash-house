// @vitest-environment node
// What a person points at in the preview, in real headless Chromium: the page asks through the same messages as the editor.
import { createRequire } from "node:module";
import { chromiumEnv, resolveChromium } from "@stash/maker/export";
import type { MotionStudioSpec } from "@stash/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildPreview } from "@/motion-ui/preview";

// playwright-core is a packages/maker dependency (as in gallery-view.test.ts); these are the few calls used here.
interface Page { setContent(html: string): Promise<void>; evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<Awaited<R>>; close(): Promise<void> }
interface Browser { newPage(o: object): Promise<Page>; close(): Promise<void> }
const { chromium } = createRequire(new URL("../../../../packages/maker/package.json", import.meta.url))("playwright-core") as { chromium: { launch(o: object): Promise<Browser> } };
const CHROME = resolveChromium();
type Message = { type: string; id: string | null; hover: string | null; boxes: { id: string; x: number; y: number; width: number; height: number }[] };

const box = (left: number, top: number, width: number, height: number) => ({ position: "absolute" as const, left, top, width, height });
/** A slanted row of stretched letters, a full-size sheet that fades in over everything, and a window that cuts off its strip. */
const piece = (): MotionStudioSpec => ({
  version: 2, title: "return { mountMotion };", width: 400, height: 300, durationMs: 1000, background: "#ffffff",
  html: '<div data-part="row"><p data-part="a" data-slot="a"></p><p data-part="o" data-slot="o"></p></div>'
    + '<div data-part="window"><div data-part="strip"><p data-part="word" data-slot="word"></p></div></div>'
    + '<div data-part="plate"><p data-part="note" data-slot="note"></p></div><div data-part="group"></div><div data-part="sheet"></div>',
  styles: {
    row: { ...box(20, 20, 300, 100), skewX: -15 }, a: { x: 10, y: 20, width: 120, height: 30, fontSize: 40, fontWeight: 700 }, o: { x: 120, y: 10, width: 60, height: 60, fontSize: 40, fontWeight: 700 },
    window: { ...box(20, 150, 100, 60), overflow: "hidden" }, strip: { ...box(60, 10, 200, 40), background: "#dddddd" }, word: { ...box(100, 0, 100, 40), fontSize: 20 },
    plate: { ...box(200, 150, 180, 60), background: "#112233", pointerEvents: "none" }, note: { ...box(0, 0, 180, 60), fontSize: 16, color: "#ffffff" }, group: box(0, 0, 400, 300), sheet: { ...box(0, 0, 400, 300), background: "#ff0000", opacity: 0 },
  },
  fit: { a: { mode: "stretch" }, o: { mode: "stretch", slant: 5 }, word: { mode: "shrink" }, note: { mode: "shrink" } },
  tracks: [
    { id: "a-wide", target: { part: "a" }, prop: "width", keys: [{ t: 0, v: 60 }, { t: 400, v: 120, ease: "linear" }], source: { status: "estimated" } },
    { id: "sheet-in", target: { part: "sheet" }, prop: "opacity", keys: [{ t: 600, v: 0 }, { t: 800, v: 1, ease: "linear" }], source: { status: "estimated" } },
  ],
  offsets: { o: { x: 4, y: 3 } }, markers: [{ id: "start", t: 0, label: "Start" }, { id: "end", t: 1000, label: "End" }], interactions: [],
  slots: [{ id: "a", kind: "text", value: "x" }, { id: "o", kind: "text", value: "O" }, { id: "word", kind: "text", value: "Strip" }, { id: "note", kind: "text", value: "Hi" }],
  report: { recreated: [], reused: [], notRecreated: [], confidence: "high" },
});

describe.skipIf(!CHROME)("pointing at the preview", () => {
  let browser: Browser, page: Page;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROME!, env: chromiumEnv(), chromiumSandbox: true });
    page = await browser.newPage({ viewport: { width: 500, height: 400 } });
    await page.setContent("<body></body>");
    await page.evaluate(async (html) => {
      const frame = document.createElement("iframe"), w = window as unknown as { ask: (m: object, type: string) => Promise<unknown> };
      frame.setAttribute("sandbox", "allow-scripts"); frame.width = "400"; frame.height = "300"; frame.srcdoc = html;
      await new Promise((ok) => { frame.onload = ok; document.body.append(frame); });
      w.ask = (m, type) => new Promise((ok, no) => {
        const on = (e: MessageEvent) => { if (e.data.type === type || e.data.type === "error") { removeEventListener("message", on); if (e.data.type === "error") no(new Error(e.data.message)); else ok(e.data); } };
        addEventListener("message", on); frame.contentWindow!.postMessage({ ...m, channel: "test" }, "*");
      });
      await w.ask({ type: "init" }, "ready");
    }, buildPreview({ spec: piece(), urls: {} }).html);
  }, 60_000);
  afterAll(async () => { await browser?.close(); });

  const ask = (m: object, type: string) => page.evaluate(([m, type]) => (window as unknown as { ask: (m: object, type: string) => Promise<Message> }).ask(m as object, type as string), [m, type] as const);
  const seek = (t: number) => ask({ type: "seek", t, seq: t }, "settled");
  const hit = async (x: number, y: number) => (await ask({ type: "hit", point: { x, y }, ticket: 1 }, "hit")).id;
  const frames = async (...ids: string[]) => Object.fromEntries((await ask({ type: "watch", ids }, "bounds")).boxes.map((b) => [b.id, [b.x, b.y, b.width, b.height].map((n) => Math.round(n * 10) / 10)]));

  it("never picks a part that cannot be seen, whatever lies on top", async () => {
    await seek(500);
    expect(await hit(290, 180)).toBe("note"); // the letters, though the piece lets the pointer through its plate
    expect(await hit(210, 155)).toBe("note"); // the smaller of two that are both there
    expect(await hit(60, 160)).toBe("window"); // beside its strip, where only parts without anything of their own are; the smallest
    expect(await hit(100, 180)).toBe("strip");
    expect(Object.keys(await frames("sheet", "word", "strip"))).toEqual(["strip"]);
    await seek(900);
    expect(await hit(290, 180)).toBe("sheet");
  });

  it("frames a stretched text by its lettering and picks it there", async () => {
    await seek(500);
    // The row leans 15 degrees about its own middle, so a box in it is as much wider as it is tall times tan 15.
    const lean = Math.tan(Math.PI / 12), at = (x: number, y: number, w: number, h: number) => [20 + x + (50 - y - h) * lean, 20 + y, w + h * lean, h].map((n) => Math.round(n * 10) / 10);
    expect(await frames("a", "o")).toEqual({ a: at(10, 20, 120, 30), o: at(124, 13, 60, 60) });
    expect((await frames("strip")).strip).toEqual([80, 160, 40, 40]); // the part of it the window lets through
    expect(await hit(20 + 70 + 15 * lean, 55)).toBe("a"); // the middle of the x
    expect(await hit(20 + 154 + 7 * lean, 63)).toBe("o"); // the hole of the O
    expect(await hit(20 + 70, 25)).toBe("row"); // above the x, still inside its line box
    await seek(0);
    expect((await frames("a")).a).toEqual(at(10, 20, 60, 30));
    await ask({ type: "offset", ids: ["a"], x: 7, y: -5 }, "bounds");
    expect((await frames("a")).a).toEqual(at(17, 15, 60, 30));
  });
});
