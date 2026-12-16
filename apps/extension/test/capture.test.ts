// Page captures (slice 2F): frame plan, stitching, canvas limits, region crop, encoding under the cap, rate gap.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CANVAS_MAX_AREA, CANVAS_MAX_SIDE, CAPTURE_GAP_MS, cropRect, encodeUnder, maxDocHeight, planFrames, stitchPlan, waitBeforeCapture } from "../src/capture.ts";

test("a 3-viewport page is three frames, and stitches to exactly 3 × viewport height in device pixels", () => {
  const ys = planFrames(2700, 900);
  assert.deepEqual(ys, [0, 900, 1800]);
  for (const scale of [1, 2, 1.5]) {
    const { height, slices } = stitchPlan(ys, 900, 2700, scale);
    assert.equal(height, 3 * 900 * scale);
    assert.equal(slices.reduce((n, s) => n + s.h, 0), height, "every row drawn once");
    assert.deepEqual(slices.map((s) => s.dstY), [0, 900 * scale, 1800 * scale]);
  }
});

test("the last frame aligns to the page bottom and adds only its new rows", () => {
  const ys = planFrames(2000, 900);
  assert.deepEqual(ys, [0, 900, 1100]);
  const { height, slices } = stitchPlan(ys, 900, 2000, 2);
  assert.equal(height, 4000);
  assert.deepEqual(slices[2], { srcY: 1400, dstY: 3600, h: 400 });
  assert.equal(slices.reduce((n, s) => n + s.h, 0), height);
});

test("when the page could not scroll as asked, stitching uses the positions really reached (no gaps, no doubles)", () => {
  // The page stopped short at 1700 instead of 1800.
  const { height, slices } = stitchPlan([0, 900, 1700], 900, 2600, 1);
  assert.equal(height, 2600);
  assert.equal(slices.reduce((n, s) => n + s.h, 0), 2600);
  assert.deepEqual(slices[2], { srcY: 100, dstY: 1800, h: 800 });
});

test("short pages are one frame; nothing for an empty page", () => {
  assert.deepEqual(planFrames(500, 900), [0]);
  assert.deepEqual(planFrames(900, 900), [0]);
  assert.deepEqual(planFrames(0, 900), []);
});

test("canvas limits cut a very tall page", () => {
  const h = maxDocHeight(2880, 2);
  assert.ok(h * 2 <= CANVAS_MAX_SIDE);
  assert.ok(2880 * h * 2 <= CANVAS_MAX_AREA);
  assert.equal(planFrames(100_000, 900, h).at(-1)! + 900, h, "the plan ends at the cut");
  const wide = maxDocHeight(20_000, 1);
  assert.ok(20_000 * wide <= CANVAS_MAX_AREA);
});

test("a region crops in device pixels and stays inside the capture", () => {
  assert.deepEqual(cropRect({ x: 10, y: 20, w: 100, h: 50 }, 2, 2880, 1800), { x: 20, y: 40, w: 200, h: 100 });
  assert.deepEqual(cropRect({ x: 1400, y: 850, w: 100, h: 100 }, 2, 2880, 1800), { x: 2800, y: 1700, w: 80, h: 100 });
  assert.equal(cropRect({ x: 0, y: 0, w: 0.5, h: 10 }, 2, 100, 100), null);
});

test("encoding: PNG when it fits; JPEG, then smaller, when it does not; refused when nothing fits", async () => {
  const sized = (n: number, type: string) => new Blob([new Uint8Array(n)], { type });
  assert.equal((await encodeUnder(async (s) => sized(10, s.type), 100)).step.type, "image/png");
  const tried: string[] = [];
  const got = await encodeUnder(async (s) => (tried.push(`${s.type}@${s.scale}`), sized(s.scale < 1 ? 50 : 500, s.type)), 100);
  assert.deepEqual(tried, ["image/png@1", "image/jpeg@1", "image/jpeg@0.75"]);
  assert.equal(got.blob.type, "image/jpeg");
  await assert.rejects(encodeUnder(async (s) => sized(500, s.type), 100), /too large/);
});

test("frames are at least the rate gap apart (Chrome allows two captures a second)", () => {
  assert.ok(CAPTURE_GAP_MS >= 500);
  assert.equal(waitBeforeCapture(1000, 1100), CAPTURE_GAP_MS - 100);
  assert.equal(waitBeforeCapture(1000, 5000), 0);
});

const page = readFileSync(new URL("../src/capture-page.ts", import.meta.url), "utf8");
const sw = readFileSync(new URL("../src/sw.ts", import.meta.url), "utf8");
test("page helpers: instant scroll, fixed and sticky hidden after frame 1 and restored, region overlay in a closed shadow root", () => {
  assert.match(page, /behavior: "instant"/);
  assert.match(page, /pos !== "fixed" && pos !== "sticky"/);
  assert.match(sw, /if \(i === 1\) await inPage\(tabId, captureStep, \["hideFixed"/);
  assert.match(sw, /finally \{\s*await inPage\(tabId, captureStep, \["end"/, "the page is restored even when a frame fails");
  assert.match(page, /attachShadow\(\{ mode: "closed" \}\)/);
  assert.match(page, /e\.key === "Escape"\) done\(null\)/);
  assert.match(page, /if \(!e\.isTrusted\) return;/, "only a real pointer starts a region");
});

test("captureStep: begin hides the page scrollbar and smooth scroll before measuring; end restores the page's own values", async () => {
  const { captureStep } = await import("../src/capture-page.ts");
  const style = new Map<string, [string, string]>([["scrollbar-width", ["thin", ""]]]);
  const root = {
    scrollHeight: 2400,
    style: {
      getPropertyValue: (k: string) => style.get(k)?.[0] ?? "",
      getPropertyPriority: (k: string) => style.get(k)?.[1] ?? "",
      setProperty: (k: string, v: string, p = "") => void style.set(k, [v, p]),
      removeProperty: (k: string) => void style.delete(k),
    },
  };
  const seenAtMeasure: string[] = [];
  const g = globalThis as Record<string, unknown>;
  const saved = Object.fromEntries(["window", "document", "scrollX", "scrollY", "innerHeight", "innerWidth", "scrollTo", "requestAnimationFrame"].map((k) => [k, g[k]]));
  Object.defineProperty(root, "scrollHeight", { get: () => (seenAtMeasure.push(style.get("scrollbar-width")?.[0] ?? ""), 2400) });
  Object.assign(g, { window: g, document: { documentElement: root, body: null, querySelectorAll: () => [] }, scrollX: 0, scrollY: 120, innerHeight: 800, innerWidth: 1200, scrollTo: () => undefined, requestAnimationFrame: (f: () => void) => setTimeout(f, 0) });
  try {
    const m = await captureStep("begin");
    assert.deepEqual(m, { docH: 2400, viewH: 800, viewW: 1200, scrollX: 0, scrollY: 120 });
    assert.deepEqual(seenAtMeasure, ["none"], "the page is measured with its scrollbar hidden");
    assert.deepEqual(style.get("scrollbar-width"), ["none", "important"]);
    assert.deepEqual(style.get("scroll-behavior"), ["auto", "important"]);
    await captureStep("end");
    assert.deepEqual(style.get("scrollbar-width"), ["thin", ""], "the page's own value comes back");
    assert.equal(style.has("scroll-behavior"), false, "a value the page never set is removed again");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete g[k]; else g[k] = v;
  }
});

test("astra-extension-r1-3: a full-page capture turns off root scroll snapping while it scrolls, and gives the page's value back", async () => {
  const { captureStep } = await import("../src/capture-page.ts");
  const style = new Map<string, [string, string]>([["scroll-snap-type", ["y mandatory", ""]]]);
  const root = {
    scrollHeight: 2400,
    style: {
      getPropertyValue: (k: string) => style.get(k)?.[0] ?? "",
      getPropertyPriority: (k: string) => style.get(k)?.[1] ?? "",
      setProperty: (k: string, v: string, p = "") => void style.set(k, [v, p]),
      removeProperty: (k: string) => void style.delete(k),
    },
  };
  const g = globalThis as Record<string, unknown>;
  const saved = Object.fromEntries(["window", "document", "scrollX", "scrollY", "innerHeight", "innerWidth", "scrollTo", "requestAnimationFrame"].map((k) => [k, g[k]]));
  // A snapping root (snap points every 1000 px) moves a requested scroll to the next snap point, like Chrome does.
  const scrollTo = (o: { top: number }) => {
    const snapping = (style.get("scroll-snap-type")?.[0] ?? "none") !== "none";
    g.scrollY = snapping ? Math.ceil(o.top / 1000) * 1000 : o.top;
  };
  Object.assign(g, { window: g, document: { documentElement: root, body: null, querySelectorAll: () => [] }, scrollX: 0, scrollY: 0, innerHeight: 800, innerWidth: 1200, scrollTo, requestAnimationFrame: (f: () => void) => setTimeout(f, 0) });
  try {
    await captureStep("begin");
    // A snapping root moves a requested scroll to the next snap point, and the frames would leave undrawn bands.
    assert.equal(await captureStep("scroll", 800), 800, "the scroll lands where it was asked, not on the snap point");
    assert.deepEqual(style.get("scroll-snap-type"), ["none", "important"]);
    await captureStep("end");
    assert.deepEqual(style.get("scroll-snap-type"), ["y mandatory", ""], "the page's own value comes back");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete g[k]; else g[k] = v;
  }
});
