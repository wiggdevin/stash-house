// Page capture, scan, SVG rebuild/render, best-source fallback, scan-more, permissions, and scan lifecycle tests.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { normalServerUrl } from "../src/api.ts";
import { CANVAS_MAX_AREA, CANVAS_MAX_SIDE, CAPTURE_GAP_MS, cropRect, encodeUnder, maxDocHeight, planFrames, stitchPlan, waitBeforeCapture } from "../src/capture.ts";
import { cancelPick, captureStep, pickRegion } from "../src/capture-page.ts";
import * as hoverLogic from "../src/hover-logic.ts";
import { ScanJobs } from "../src/jobs.ts";
import { fallbackAllowed, MediaError } from "../src/media.ts";
import { ThumbQueue } from "../src/panel/cache.ts";
import { blockedRows } from "../src/panel/results.ts";
import { scanPage } from "../src/scan.ts";
import { SCAN_STALE, ScanLife } from "../src/scan-life.ts";
import { SCAN_MORE_STEP_MS, SCAN_MORE_WALL_MS, scanMore, scanMoreNote } from "../src/scan-more.ts";
import { WORDS } from "../src/stash-word.ts";
import { rebuildSvg } from "../src/svg-rebuild.ts";
import { b64, covers, DomEl, fakeTabEvents, HoverEl, HoverImg, HoverVideo, inPage, LOOP, mkImg, mountHover, mountPanel, PAGE, paired, PNG, pngRes, settle, sized, src, sv, tick, worker, type WorkerOpts } from "./helpers.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const STALE = "This page changed since the scan. Scan again to stash from it.";
const NO_ACCESS = "Saver lost access to this page. Click the Saver icon and scan again.";
const REFUSED = "This SVG cannot be stashed", SITE = "https://cdn.other.example/*";
const BEST = "https://cdn.example.com/a@3x.png", SHOWN = "https://cdn.example.com/a.png";
const IMG = { url: SHOWN, kind: "image", w: 400, h: 300, alt: "" }, OTHER_IMG = { url: "https://cdn.other.example/logos/a.png", kind: "image", w: 0, h: 0, alt: "" };
const LOOPBACK = ["http://127.0.0.1/*", "http://localhost/*"], BOARD = { id: "b1", title: "Board" };
const HEAD = async (b: Blob | null) => Array.from(new Uint8Array(await b!.arrayBuffer()).subarray(0, 4));
const pngOf = (w: number, h: number) => {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w); new DataView(b.buffer).setUint32(20, h);
  return b;
};
const cs = <T extends DomEl>(e: T, s: Record<string, string>) => (Object.assign(e.style, s), e);
const hoverStore = (extra: object = {}) => paired(LOOP, { defaultBoardId: "b1", defaultBoardTitle: "Board", hover: true, ...extra });
const noHoverStore = (extra: object = {}) => paired(LOOP, { defaultBoardId: "b1", defaultBoardTitle: "Board", hover: false, ...extra });
const wHover = (opts: WorkerOpts = {}) => worker({ store: hoverStore(), perms: ["https://*/*"], ...opts });
const savePanel = (w: Awaited<ReturnType<typeof worker>>, items: object[], over: object = {}) =>
  w.panel({ type: "save", tabId: 7, windowId: 1, documentId: "doc-1", items, pageUrl: PAGE, pageTitle: "G", boardId: "b1", ...over });
const hSvg = (w: Awaited<ReturnType<typeof worker>>, extra: object = {}) =>
  w.content({ type: "hover-save-svg", destination: BOARD, index: 0, hash: 1, w: 100, h: 40, ...extra }, PAGE);
const hImg = (w: Awaited<ReturnType<typeof worker>>, extra: object = {}) =>
  w.content({ type: "hover-save", destination: BOARD, kind: "image", ...extra }, PAGE);

test("capture math: planFrames, stitchPlan, canvas limits, cropRect, encodeUnder, rate gap, and page invariants", async () => {
  const ys = planFrames(2700, 900);
  assert.deepEqual(ys, [0, 900, 1800]);
  for (const scale of [1, 2, 1.5]) {
    const { height, slices } = stitchPlan(ys, 900, 2700, scale);
    assert.deepEqual([height, slices.reduce((n, s) => n + s.h, 0), slices.map((s) => s.dstY)], [3 * 900 * scale, height, [0, 900 * scale, 1800 * scale]]);
  }
  assert.deepEqual([planFrames(2000, 900), planFrames(500, 900), planFrames(900, 900), planFrames(0, 900)], [[0, 900, 1100], [0], [0], []]);
  assert.deepEqual(stitchPlan([0, 900, 1100], 900, 2000, 2).slices[2], { srcY: 1400, dstY: 3600, h: 400 });
  assert.deepEqual(stitchPlan([0, 900, 1700], 900, 2600, 1).slices[2], { srcY: 100, dstY: 1800, h: 800 });
  const h = maxDocHeight(2880, 2);
  assert.ok(h * 2 <= CANVAS_MAX_SIDE && 2880 * h * 2 <= CANVAS_MAX_AREA && 20_000 * maxDocHeight(20_000, 1) <= CANVAS_MAX_AREA);
  assert.equal(planFrames(100_000, 900, h).at(-1)! + 900, h);
  assert.deepEqual(cropRect({ x: 10, y: 20, w: 100, h: 50 }, 2, 2880, 1800), { x: 20, y: 40, w: 200, h: 100 });
  assert.deepEqual(cropRect({ x: 1400, y: 850, w: 100, h: 100 }, 2, 2880, 1800), { x: 2800, y: 1700, w: 80, h: 100 });
  assert.equal(cropRect({ x: 0, y: 0, w: 0.5, h: 10 }, 2, 100, 100), null);
  const mkBlob = (n: number, type: string) => new Blob([new Uint8Array(n)], { type });
  assert.equal((await encodeUnder(async (s) => mkBlob(10, s.type), 100)).step.type, "image/png");
  const tried: string[] = [];
  assert.equal((await encodeUnder(async (s) => (tried.push(`${s.type}@${s.scale}`), mkBlob(s.scale < 1 ? 50 : 500, s.type)), 100)).blob.type, "image/jpeg");
  assert.deepEqual(tried, ["image/png@1", "image/jpeg@1", "image/jpeg@0.75"]);
  await assert.rejects(encodeUnder(async (s) => mkBlob(500, s.type), 100), /too large/);
  assert.ok(CAPTURE_GAP_MS >= 500 && waitBeforeCapture(1000, 1100) === CAPTURE_GAP_MS - 100 && waitBeforeCapture(1000, 5000) === 0);
  const page = src("src/capture-page.ts"), sw = src("src/sw.ts");
  for (const re of [/behavior: "instant"/, /pos !== "fixed" && pos !== "sticky"/, /attachShadow\(\{ mode: "closed" \}\)/, /e\.key === "Escape"\) done\(null\)/, /if \(!e\.isTrusted\) return;/]) assert.match(page, re);
  for (const re of [/if \(i === 1\) await inPage\(tabId, captureStep, \["hideFixed"/, /finally \{\s*await inPage\(tabId, captureStep, \["end"/]) assert.match(sw, re);
});

test("capture-page: captureStep hides/restores scrollbar, smooth-scroll, and scroll-snap-type; pickRegion replaces prior overlay", async () => {
  const g = globalThis as Record<string, unknown>;
  const keys = ["window", "document", "scrollX", "scrollY", "innerHeight", "innerWidth", "scrollTo", "requestAnimationFrame", "addEventListener", "removeEventListener", "__stashPickCancel"];
  const saved = Object.fromEntries(keys.map((k) => [k, g[k]]));
  try {
    const st = new Map<string, [string, string]>([["scrollbar-width", ["thin", ""]], ["scroll-snap-type", ["y mandatory", ""]]]);
    const seen: string[] = [];
    const root: any = { style: { getPropertyValue: (k: string) => st.get(k)?.[0] ?? "", getPropertyPriority: (k: string) => st.get(k)?.[1] ?? "", setProperty: (k: string, v: string, p = "") => void st.set(k, [v, p]), removeProperty: (k: string) => void st.delete(k) } };
    Object.defineProperty(root, "scrollHeight", { get: () => (seen.push(st.get("scrollbar-width")?.[0] ?? ""), 2400) });
    Object.assign(g, {
      window: g, document: { documentElement: root, body: null, querySelectorAll: () => [] }, scrollX: 0, scrollY: 120, innerHeight: 800, innerWidth: 1200,
      scrollTo: (o: { top: number }) => { g.scrollY = (st.get("scroll-snap-type")?.[0] ?? "none") !== "none" ? Math.ceil(o.top / 1000) * 1000 : o.top; },
      requestAnimationFrame: (f: () => void) => setTimeout(f, 0),
    });
    assert.deepEqual(await captureStep("begin"), { docH: 2400, viewH: 800, viewW: 1200, scrollX: 0, scrollY: 120 });
    assert.deepEqual([seen, st.get("scrollbar-width"), st.get("scroll-behavior"), st.get("scroll-snap-type")], [["none"], ["none", "important"], ["auto", "important"], ["none", "important"]]);
    assert.equal(await captureStep("scroll", 800), 800);
    await captureStep("end");
    assert.deepEqual([st.get("scrollbar-width"), st.get("scroll-snap-type"), st.has("scroll-behavior")], [["thin", ""], ["y mandatory", ""], false]);

    class PickEl {
      style: Record<string, string> = {}; classList = { add() {}, remove() {} }; parent: PickEl | null = null; kids: PickEl[] = []; tag: string;
      constructor(tag: string) { this.tag = tag; }
      attachShadow() { const m = new Map<string, PickEl>(); return { set innerHTML(_: string) {}, querySelector: (s: string) => m.get(s) ?? (m.set(s, new PickEl(s)), m.get(s)!) }; }
      addEventListener() {} setPointerCapture() {}
      append(k: PickEl) { k.parent = this; this.kids.push(k); }
      remove() { if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this); this.parent = null; }
    }
    const html = new PickEl("html"), keyLs: ((e: unknown) => void)[] = [];
    Object.assign(g, {
      document: { documentElement: html, createElement: (t: string) => new PickEl(t), querySelector: (s: string) => html.kids.find((k) => k.tag === s) ?? null },
      addEventListener: (_: string, f: (e: unknown) => void) => keyLs.push(f), removeEventListener: (_: string, f: (e: unknown) => void) => keyLs.splice(keyLs.indexOf(f), 1),
    });
    const hosts = () => html.kids.filter((k) => k.tag === "stash-house-region");
    const first = pickRegion(); assert.equal(hosts().length, 1);
    const second = pickRegion(); assert.deepEqual([hosts().length, await first, keyLs.length, cancelPick(), await second, hosts().length], [1, null, 1, true, null, 0]);
  } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete g[k]; else g[k] = v; }
});

test("wording and typeface: no user-visible Save in built bundles/manifest/panel.html; outlined SVG words with no font files", async () => {
  const ALLOWED = new Set(["save", "save-image", "save-video", "save-link", "hover-save", "hover-save-svg", "#save", "/api/ext/saves", "saves", "save-id", "x-stash-client-save-id", "/api/ext/saves/recent?limit=${limit}", "/api/ext/saves/${itemId}/cover"]);
  const out = await build({ entryPoints: { sw: join(here, "../src/sw.ts"), panel: join(here, "../src/panel/panel.ts"), hover: join(here, "../src/hover.ts") }, bundle: true, format: "iife", write: false, outdir: join(tmpdir(), "saver-wording"), target: "chrome121", legalComments: "none", logLevel: "silent" });
  const word = /\bsav(e|es|ed|ing)\b/i, bad: string[] = [];
  for (const f of out.outputFiles) for (const m of f.text.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g)) {
    const s = m[1] ?? m[2] ?? m[3] ?? "";
    if (word.test(s) && !ALLOWED.has(s)) bad.push(s.slice(0, 80));
  }
  const manifest = JSON.parse(src("manifest.json"));
  for (const s of [manifest.description, manifest.action.default_title, ...Object.values(manifest.commands).map((c: any) => c.description), src("src/panel/panel.html")]) if (word.test(s)) bad.push(String(s).slice(0, 80));
  assert.deepEqual(bad, []);
  assert.match(manifest.description, /Stash images, videos and pages/);
  assert.equal(manifest.name, "Stash House Saver");
  assert.doesNotMatch(out.outputFiles.find((f) => f.path.endsWith("hover.js"))!.text, /@font-face|\.(woff2?|ttf|otf)\b|fonts\.(googleapis|gstatic)|Familjen/i);
  for (const k of ["stash", "stashing", "stashed"] as const) assert.ok(WORDS[k].d.length > 200 && WORDS[k].width > 20);
  const hoverSrc = src("src/hover.ts");
  assert.match(hoverSrc, /fill="currentColor"|fill: currentColor/);
  assert.match(hoverSrc, /aria-label/);
  assert.doesNotMatch(src("src/sw.ts"), /shows on a page or link only while the hover script reported/);
  assert.doesNotMatch(hoverSrc, /A right-click reports what media is under the pointer/);
  assert.doesNotMatch(src("src/hover-logic.ts"), /every http and\s*\*?\s*https page/);
});

test("compact placement, overlays, backgrounds, srcset/<picture>, _next/image, sourcePage, and scan cap", () => {
  const W = hoverLogic.compactWidth(40), hoverSrc = src("src/hover.ts");
  assert.deepEqual([hoverLogic.HOVER_MIN, hoverLogic.HOVER_COMPACT, hoverLogic.COMPACT_WORD_SCALE, W], [48, 24, 0.82, Math.ceil(8 + 11 + 4 + 40 * 0.82 + 9)]);
  assert.deepEqual([hoverLogic.isCompact({ left: 0, top: 0, width: 235, height: 132 }), hoverLogic.isCompact({ left: 0, top: 0, width: 160, height: 160 })], [true, false]);
  assert.doesNotMatch(hoverSrc, /data-compact\] \.word[^{]*\{[^}]*display: none/);
  assert.match(hoverSrc, /data-compact\] \.word \{ height:/);
  assert.match(hoverSrc, /compactWidth\(WORDS\.stashing\.width\)/);
  assert.doesNotMatch(hoverSrc, /compactWidth\(WORDS\.stash\.width\)/);
  const cov = (r: { left: number; top: number; width: number; height: number }, p: { x: number; y: number }, w: number) =>
    Math.max(0, Math.min(p.x + w, r.left + r.width) - Math.max(p.x, r.left)) * Math.max(0, Math.min(p.y + 24, r.top + r.height) - Math.max(p.y, r.top));
  assert.equal(hoverLogic.placeCompact({ left: 100, top: 100, width: 235, height: 132 }, 1280, 800, W)!.outside, false);
  const out = hoverLogic.placeCompact({ left: 300, top: 300, width: 48, height: 48 }, 1280, 800, W)!;
  assert.ok(out.outside && out.x < 300 && out.y < 300 && cov({ left: 300, top: 300, width: 48, height: 48 }, out, W) <= (48 * 48) / 3);
  const widths = (["stash", "stashing", "stashed"] as const).map((k) => hoverLogic.compactWidth(WORDS[k].width)), widest = Math.max(...widths);
  const p85 = hoverLogic.placeCompact({ left: 300, top: 300, width: 85, height: 55 }, 1280, 800, widest)!;
  assert.ok(widest === hoverLogic.compactWidth(WORDS.stashing.width) && p85.outside && widths.every((w) => cov({ left: 300, top: 300, width: 85, height: 55 }, p85, w) <= (85 * 55) / 3));
  assert.deepEqual([hoverLogic.placeCompact({ left: 4, top: 4, width: 85, height: 55 }, 93, 63, widest), hoverLogic.placeCompact({ left: 0, top: 0, width: 159, height: 100 }, 60, 100, 84)], [null, null]);
  for (const vw of [60, 92, 100, 300, 1280]) for (const vh of [30, 100, 800]) for (const left of [-40, 0, 20, vw - 60]) for (const top of [-20, 0, 30, vh - 50]) {
    const p = hoverLogic.placeCompact({ left, top, width: 60, height: 55 }, vw, vh, 84);
    if (p) assert.ok(p.x >= 4 && p.y >= 4 && p.x + 84 <= vw - 4 && p.y + 24 <= vh - 4);
  }

  const pic = sized(mkImg("https://cdn.example.com/logo.png", 235, 132), 235, 132, 10, 10), fig = sized(new DomEl("figure", {}, [pic]), 235, 132, 10, 10);
  const ov = sized(new DomEl("div"), 235, 132, 10, 10), card = cs(sized(new DomEl("div"), 400, 400), { opaque: "1" });
  const desc = (e: DomEl) => ({ opaque: e.style.opaque === "1", shown: e.style.hidden !== "1" });
  const vis = mkImg("https://a.example/1.png", 60, 60), ghost = cs(mkImg("https://a.example/g.png", 60, 60), { hidden: "1" });
  const tile = sized(new DomEl("div", {}, [vis, ghost]), 60, 60), deep = sized(new DomEl("span", {}, [mkImg("https://a.example/badge.png", 60, 60)]), 60, 60);
  assert.deepEqual([
    hoverLogic.mediaUnder([ov, fig], { x: 50, y: 50 }, desc), hoverLogic.mediaUnder([pic, fig], { x: 50, y: 50 }, desc),
    hoverLogic.mediaUnder([card, fig], { x: 50, y: 50 }, desc), hoverLogic.mediaUnder([sized(new DomEl("div", {}, [mkImg("https://a.example/1.png", 60, 60), mkImg("https://a.example/2.png", 60, 60)]), 60, 60)], { x: 30, y: 30 }, desc),
    hoverLogic.mediaUnder([ov, tile], { x: 30, y: 30 }, desc), hoverLogic.mediaUnder([ghost, tile], { x: 30, y: 30 }, desc),
    hoverLogic.mediaUnder([ov, sized(new DomEl("div", {}, [ghost]), 60, 60)], { x: 30, y: 30 }, desc),
    hoverLogic.mediaUnder([sized(new DomEl("div", {}, [vis, deep]), 60, 60)], { x: 30, y: 30 }, desc),
    hoverLogic.mediaUnder([sized(new DomEl("div", {}, [deep, sized(new DomEl("span", {}, [mkImg("https://a.example/3.png", 60, 60)]), 60, 60)]), 60, 60)], { x: 30, y: 30 }, desc),
  ], [pic, pic, null, null, vis, vis, null, vis, null]);
  assert.equal(hoverLogic.isShown({ display: "block", visibility: "visible", opacity: "1" }, { width: 40, height: 40 }), true);
  for (const [s, b] of [[{ display: "none", visibility: "visible", opacity: "1" }, { width: 40, height: 40 }], [{ display: "block", visibility: "hidden", opacity: "1" }, { width: 40, height: 40 }], [{ display: "block", visibility: "collapse", opacity: "1" }, { width: 40, height: 40 }], [{ display: "block", visibility: "visible", opacity: "0" }, { width: 40, height: 40 }], [{ display: "block", visibility: "visible", opacity: "1" }, { width: 0, height: 40 }]] as const) assert.equal(hoverLogic.isShown(s, b), false);
  for (const re of [/document\.addEventListener\("pointermove", onMove, opts\)/, /document\.removeEventListener\("pointermove", onMove, opts\)/, /const onMove = [\s\S]*?requestAnimationFrame\(/, /cancelAnimationFrame\(/, /const mediaOf = [^\n]*shownEl\(/, /shown: shownEl\(el\)/]) assert.match(hoverSrc, re);

  assert.deepEqual([hoverLogic.bgUrl('url("https://cdn.example.com/hero.jpg"), linear-gradient(red, blue)'), hoverLogic.bgUrl("linear-gradient(red, blue)"), hoverLogic.bgUrl('url("data:image/png;base64,AAAA")')], ["https://cdn.example.com/hero.jpg", null, null]);
  const bgBody = cs(new DomEl("body", {}, [cs(sized(new DomEl("div"), 300, 200), { backgroundImage: 'url("https://cdn.example.com/tile.jpg")' }), cs(sized(new DomEl("i"), 24, 24), { backgroundImage: 'url("https://cdn.example.com/icon.png")' })]), { backgroundImage: 'url("https://cdn.example.com/bg.jpg")' });
  assert.deepEqual(inPage(scanPage, bgBody).items.map((c) => [c.url, c.w, c.h]), [["https://cdn.example.com/tile.jpg", 0, 0]]);

  for (const [sets, exp] of [[["a.jpg 320w, b.jpg 1280w, c.jpg 640w"], "https://page.example/b.jpg"], [["a.jpg, b.jpg 2x, c.jpg 3x"], "https://page.example/c.jpg"], [["https://img.example/w_100,h_100/a.jpg 100w, https://img.example/w_900,h_900/a.jpg 900w"], "https://img.example/w_900,h_900/a.jpg"], [[""], null]] as const) {
    assert.equal(hoverLogic.largestSrc([...sets], "https://page.example/", 300), exp);
  }
  const picture = new DomEl("picture", {}, [new DomEl("source", { srcset: "/huge.jpg 4000w", media: "(max-width: 400px)" }), new DomEl("source", { type: "image/jxl", srcset: "/a.jxl 2x" }), new DomEl("source", { type: "image/heic", srcset: "/a.heic 2x" }), new DomEl("source", { type: "IMAGE/WEBP; codecs=x", srcset: "/wide-1600.webp 1600w, /wide-800.webp 800w", media: "(min-width: 600px)" }), mkImg("/small.jpg", 300, 200, { srcset: "/small.jpg 300w, /mid.jpg 900w" })]);
  assert.deepEqual([inPage(scanPage, new DomEl("body", {}, [picture])).items[0]!.url, inPage(scanPage, new DomEl("body", {}, [picture])).items[0]!.best], ["https://page.example/small.jpg", "https://page.example/wide-1600.webp"]);
  assert.equal(inPage(scanPage, new DomEl("body", {}, [new DomEl("picture", {}, [new DomEl("source", { srcset: "/b.avif 2x" }), mkImg("/b.jpg", 300, 200)])])).items[0]!.best, "https://page.example/b.avif");
  assert.equal(inPage(scanPage, new DomEl("body", {}, [new DomEl("picture", {}, [new DomEl("source", { type: "image/svg+xml", srcset: "/c.svg" }), mkImg("/c.png", 300, 200)])])).items[0]!.best, "https://page.example/c.svg");

  const allow = (u: string) => !/127\.0\.0\.1|localhost/.test(u);
  for (const [u, exp] of [["https://page.example/_next/image?url=%2Fuploads%2Fa.png&w=640&q=75", "https://page.example/uploads/a.png"], ["https://page.example/_next/image?url=https%3A%2F%2Fcdn.example.com%2Fa.png&w=64", "https://cdn.example.com/a.png"], ["https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64", "https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64"], ["https://page.example/_next/image?url=javascript%3Aalert(1)", "https://page.example/_next/image?url=javascript%3Aalert(1)"]] as const) assert.equal(hoverLogic.unwrapNext(u, allow), exp);
  const doc = "https://logosystem.co/";
  for (const [link, base, exp] of [["https://logosystem.co/logo/a", doc, "https://logosystem.co/logo/a"], ["https://www.logosystem.co/logo/a", doc, "https://www.logosystem.co/logo/a"], ["https://logosystem.co/logo/a", "https://www.logosystem.co/", "https://logosystem.co/logo/a"], ["https://xn--bcher-kva.example/p", "https://bücher.example/", "https://xn--bcher-kva.example/p"], ["https://bucher.example/p", "https://bücher.example/", "https://bücher.example/"], ["https://user:pw@logosystem.co/a", doc, doc], ["https://logosystem.co:8443/a", doc, doc], ["http://logosystem.co/a", doc, doc], ["https://b.github.io/x", "https://a.github.io/", "https://a.github.io/"], ["https://www.www.logosystem.co/p", doc, doc], ["javascript:alert(1)", doc, doc], [undefined, doc, doc]] as const) assert.equal(hoverLogic.sourcePage(link, base), exp);
  assert.equal(inPage(scanPage, new DomEl("body", {}, [new DomEl("a", { href: "/logo/femora" }, [new DomEl("figure", {}, [mkImg("https://cdn.logosystem.co/a.png", 235, 132)])])])).items[0]!.link, "https://page.example/logo/femora");
  const hm = hoverLogic.asHoverSave({ type: "hover-save", url: SHOWN, kind: "image", alt: "", w: 1, h: 1, link: "https://page.example/p/1", best: BEST })!;
  assert.deepEqual([hm.link, hm.best, hoverLogic.asHoverSave({ type: "hover-save", url: SHOWN, link: "javascript:1" })?.link], ["https://page.example/p/1", BEST, undefined]);
  const imgs = Array.from({ length: 70 }, (_, i) => mkImg(`https://cdn.example.com/${i}.png`, 100, 100));
  let late = 0;
  for (const i of imgs.slice(60)) Object.defineProperty(i, "naturalWidth", { get: () => (++late, 200) });
  assert.deepEqual([inPage(scanPage, new DomEl("body", {}, imgs), [null, 60]).items.length, late], [60, 0]);
});

test("svg safety and rebuildSvg: allow-list, budgets, refs, intrinsic limits, display/visibility/typed/transform/stop-color", () => {
  assert.equal(hoverLogic.svgRefusal('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"/></defs><path fill="url(#g)" d="M0 0h10v10z"/><use href="#g"/></svg>'), null);
  for (const bad of ['<svg><script>alert(1)</script></svg>', '<svg><foreignObject><div/></foreignObject></svg>', '<svg><image href="https://evil.example/x.png"/></svg>', '<svg><use xlink:href="sprite.svg#a"/></svg>', '<svg><rect style="fill:url(https://evil.example/f)"/></svg>', '<svg onload="alert(1)"><rect/></svg>', '<svg><style>@import "https://evil.example/a.css";</style></svg>']) assert.ok(hoverLogic.svgRefusal(bad));
  assert.deepEqual([hoverLogic.rasterSize(100, 40), hoverLogic.rasterSize(1000, 500)], [{ w: 400, h: 160 }, { w: 2048, h: 1024 }]);

  const logoEl = sized(new DomEl("svg", { viewBox: "0 0 100 40" }, [new DomEl("path", { d: "M0 0h1" })]), 200, 80);
  const bigEl = sized(new DomEl("svg", {}, Array.from({ length: 2000 }, () => new DomEl("rect"))), 100, 100);
  Object.defineProperty(bigEl, "outerHTML", { get: () => assert.fail("serialized before budget") });
  const svgs = inPage(scanPage, new DomEl("body", {}, [new DomEl("a", { href: "/logo/acme" }, [logoEl]), sized(new DomEl("svg", {}, [sized(new DomEl("svg"), 100, 100)]), 120, 120), sized(new DomEl("svg"), 16, 16), bigEl])).items.filter((c) => /^inline-svg:/.test(c.url));
  assert.deepEqual([svgs.length, svgs[0]!.svg?.index, svgs[0]!.link, svgs[1]!.svg?.index, svgs[2]!.blocked, svgs[2]!.svg], [3, 0, "https://page.example/logo/acme", 1, REFUSED, undefined]);

  const rebuilt = (svg: DomEl, others: DomEl[] = [], w = 120, h = 40): any => {
    sized(svg, w, h); let hash = 5381;
    const text = (() => { try { return svg.outerHTML; } catch { return ""; } })();
    for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
    return inPage(rebuildSvg, new DomEl("body", {}, [svg, ...others]), [0, hash, null]);
  };
  const rebuiltFile = (text: string, parse: DomEl | "error") => {
    let parsed = 0;
    class FakeParser {
      parseFromString() {
        parsed++; const root = parse === "error" ? sv("svg") : parse;
        return { documentElement: root, getElementsByTagNameNS: (_: string, n: string) => (parse === "error" && n === "parsererror" ? [new DomEl("parsererror")] : []), getElementById: (id: string) => [root, ...root.querySelectorAll("*")].find((e) => e.attrs.id === id) ?? null };
      }
    }
    return { got: inPage(rebuildSvg, new DomEl("body"), [-1, 0, text], { DOMParser: FakeParser }) as any, parsed };
  };
  const refused = (got: any, why?: RegExp) => { assert.equal(got?.refused, REFUSED); if (why) assert.match(got.why, why); };

  const path = cs(sv("path", { d: "M0 0h10", class: "a", "data-x": "1", style: "stop-color: red; background: url(https://evil.example/x)" }), { fill: "rgb(255, 0, 0)" });
  const logo = sv("svg", { viewBox: "0 0 30 10", class: "logo", "aria-hidden": "true", width: "30", "xmlns:xlink": "http://www.w3.org/1999/xlink" }, [path, sv("use", { "xlink:href": "#icon" }), sv("title")]);
  const sprite = sv("svg", {}, [sv("symbol", { id: "icon", viewBox: "0 0 1 1" }, [sv("rect", { width: "1", height: "1", fill: 'url("#g")' })]), sv("linearGradient", { id: "g" }, [sv("stop", { offset: "0", style: "stop-color:#fff" })])]);
  const g1 = rebuilt(logo, [sprite]);
  assert.ok(g1.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 10" width="120" height="40">'));
  assert.match(g1.svg, /<path d="M0 0h10" stop-color="red" fill="rgb\(255, 0, 0\)"><\/path>/);
  assert.doesNotMatch(g1.svg, /class=|data-x|aria-|style=|xmlns:xlink|evil/);
  assert.match(g1.svg, /<defs><symbol id="icon" viewBox="0 0 1 1"><rect width="1" height="1" fill="url\(#g\)"><\/rect><\/symbol><linearGradient id="g"><stop offset="0" stop-color="#fff"><\/stop><\/linearGradient><\/defs>/);

  const stopRes = rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [sv("defs", {}, [sv("linearGradient", { id: "g" }, [cs(sv("stop", { offset: "0" }), { "stop-color": "rgb(255, 0, 128)", "stop-opacity": "0.5" })])]), sv("rect", { width: "30", height: "10", fill: "url(#g)" })]));
  assert.match(stopRes.svg, /<stop offset="0"[^>]* stop-color="rgb\(255, 0, 128\)"/);
  assert.match(stopRes.svg, /<stop offset="0"[^>]* stop-opacity="0.5"/);
  assert.doesNotMatch(stopRes.svg, /<rect[^>]*stop-color/);

  for (const t of ["script", "style", "foreignObject", "image", "a", "animate", "animateTransform", "set", "filter", "pattern", "feImage", "iframe"]) refused(rebuilt(sv("svg", {}, [sv(t)])), new RegExp(t));
  for (const [el, others, re] of [
    [sv("svg", {}, [sv("g", {}, [sv("script", { "xlink:href": "#x" })])]), [], /script/], [sv("svg", {}, [new DomEl("div")]), [], /div/],
    [sv("svg", {}, [sv("image", { href: "data:image/png;base64,iVBORw0KGgo=" })]), [], /image/], [sv("svg", {}, [sv("use", { href: "#x" })]), [new DomEl("div", { id: "x" })], /not SVG/],
    [sv("svg", {}, [sv("rect", { fill: "url(#y)" })]), [sv("svg", {}, [sv("image", { id: "y" })])], /not SVG/], [sv("svg", { "xml:base": "https://evil.example/" }, [sv("rect")]), [], /xml:base/],
    [sv("svg", { onload: "alert(1)" }), [], /event/], [sv("svg", {}, [sv("rect", { onclick: "x()" })]), [], /event/],
    [sv("svg", {}, [sv("use", { href: "https://evil.example/s.svg#a" })]), [], /link/], [sv("svg", {}, [sv("use", { "xlink:href": "sprite.svg#a" })]), [], /link/],
    [sv("svg", {}, [sv("rect", { fill: "URL( 'https://evil.example/p' )" })]), [], /url/], [sv("svg", {}, [sv("rect", { fill: "url (https://evil.example/p)" })]), [], /url/],
    [sv("svg", {}, [sv("rect", { fill: "\\75 rl(https://evil.example/p)" })]), [], /backslash/], [sv("svg", {}, [sv("rect", { style: "fill: url(https://evil.example/p)" })]), [], /url/],
    [sv("svg", {}, [cs(sv("rect"), { fill: 'url("https://evil.example/x#g")' })]), [], /url/],
  ] as [DomEl, DomEl[], RegExp][]) refused(rebuilt(el, others), re);
  assert.match(rebuilt(sv("svg", {}, [cs(sv("rect"), { fill: 'url("#g")' }), sv("linearGradient", { id: "g" })])).svg, /fill="url\(#g\)"/);

  const big = sv("svg", {}, Array.from({ length: 2000 }, () => sv("rect")));
  Object.defineProperty(big, "outerHTML", { get: () => assert.fail("serialized before budget") });
  const nest = (n: number): DomEl => (n === 0 ? sv("rect") : sv("g", {}, [nest(n - 1)]));
  refused(rebuilt(big), /2,000 elements/);
  refused(rebuilt(sv("svg", {}, [nest(31)])), /32 levels/);
  refused(rebuilt(sv("svg", {}, [sv("path", { d: "M".repeat(200_001) })])), /200,000/);
  refused(rebuilt(sv("svg", {}, [...Array.from({ length: 20 }, () => sv("rect")), sv("use", { href: "#s" })]), [sv("svg", {}, [sv("symbol", { id: "s" }, Array.from({ length: 1990 }, () => sv("rect")))])]), /2,000 elements/);
  assert.deepEqual([rebuilt(sv("svg", {}, Array.from({ length: 1999 }, () => sv("rect")))).refused, rebuilt(sv("svg", {}, [nest(30)])).refused, hoverLogic.svgOverBudget(big), hoverLogic.svgOverBudget(sv("svg", {}, [nest(31)])), hoverLogic.svgOverBudget(sv("svg", {}, [nest(30)]))], [undefined, undefined, true, true, false]);

  const ch = rebuilt(sv("svg", {}, [sv("rect", { fill: "url(#a)" })]), [sv("svg", {}, [sv("linearGradient", { id: "a", href: "#b" }), sv("linearGradient", { id: "b", href: "#c" }), sv("linearGradient", { id: "c", href: "#d" }), sv("linearGradient", { id: "d" })])]);
  assert.ok(/id="a"/.test(ch.svg) && /id="c"/.test(ch.svg) && !/id="d"/.test(ch.svg));
  refused(rebuilt(sv("svg", {}, [sv("rect")]), [], 5000, 40), /4,096/);
  refused(rebuiltFile("<svg/>", sv("svg", { width: "5000", height: "10" })).got, /4,096/);
  refused(rebuiltFile("<svg/>", sv("svg", { viewBox: "0 0 10 5000" })).got, /4,096/);
  const fOk = rebuiltFile('<svg viewBox="0 0 24 12"/>', sv("svg", { viewBox: "0 0 24 12" }, [sv("path", { d: "M0 0", style: "fill:#123456" })]));
  assert.ok(fOk.parsed === 1 && /<path d="M0 0" fill="#123456"><\/path>/.test(fOk.got.svg));
  refused(rebuiltFile("<svg", "error").got, /parse/);
  refused(rebuiltFile("<svg/>", sv("svg", {}, [sv("script")])).got, /script/);
  const huge = rebuiltFile("x".repeat(1_000_001), sv("svg"));
  refused(huge.got, /1 MB/); assert.equal(huge.parsed, 0);

  const disp = rebuilt(cs(sv("svg", { viewBox: "0 0 30 10" }, [
    sv("defs", {}, [cs(sv("linearGradient", { id: "lg" }, [cs(sv("stop", { offset: "0" }), { display: "none" })]), { display: "none" }), cs(sv("symbol", { id: "sy" }, [cs(sv("rect", { width: "7", height: "7" }), { display: "none" })]), { display: "none" })]),
    sv("clipPath", { id: "cp" }, [cs(sv("rect", { width: "5", height: "5" }), { display: "none" })]),
    sv("mask", { id: "mk" }, [cs(sv("rect", { width: "6", height: "6" }), { display: "none" })]),
    cs(sv("g", { id: "layer" }, [sv("path", { d: "M1 1h9" })]), { display: "none" }), cs(sv("path", { d: "M0 0h10", display: "none" }), { display: "inline" }),
  ]), { display: "inline" }));
  assert.ok(!/layer|M1 1h9|<path d="M0 0h10"[^>]*display="none"|<(linearGradient|symbol|stop)[^>]*display=/.test(disp.svg));
  for (const r of [/<rect width="5" height="5" display="none">/, /<rect width="6" height="6" display="none">/, /<rect width="7" height="7" display="none">/]) assert.match(disp.svg, r);
  assert.match(rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [cs(sv("g", { visibility: "visible" }, [cs(sv("rect", { width: "4", height: "4" }), { visibility: "visible" }), cs(sv("rect", { width: "3", height: "3" }), { visibility: "collapse" })]), { visibility: "hidden" })])).svg, /<g visibility="hidden"><rect width="4" height="4" visibility="visible"><\/rect><rect width="3" height="3" visibility="hidden"><\/rect><\/g>/);
  const typed = { "fill-rule": "evenodd", "clip-rule": "evenodd", "stroke-linecap": "round", "stroke-linejoin": "round", "stroke-miterlimit": "4", "stroke-dasharray": "4px, 2.5px", "stroke-dashoffset": "1px" };
  assert.match(rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [cs(sv("path", { d: "M0 0h10", "stroke-linecap": "square" }), typed)])).svg, /stroke-linecap="round" fill-rule="evenodd" clip-rule="evenodd" stroke-linejoin="round" stroke-miterlimit="4" stroke-dasharray="4, 2.5" stroke-dashoffset="1"/);
  assert.match(rebuilt(sv("svg", {}, [cs(sv("path", { d: "M0 0" }), { "stroke-dasharray": "none", "stroke-dashoffset": "0px" })])).svg, /stroke-dasharray="none" stroke-dashoffset="0"/);
  for (const [k, v] of [["fill-rule", "url(x)"], ["stroke-linecap", "inherit"], ["stroke-linejoin", "round;x"], ["stroke-miterlimit", "4px"], ["stroke-dasharray", "calc(1px)"], ["stroke-dasharray", "4px, x"], ["stroke-dashoffset", "1em"]]) refused(rebuilt(sv("svg", {}, [cs(sv("path", { d: "M0 0" }), { [k]: v })])), new RegExp(k));

  const tf = rebuilt(sv("svg", { viewBox: "0 0 30 10" }, [cs(sv("g", { transform: "translate(99 99)" }, [sv("rect", { width: "2", height: "2" })]), { transform: "matrix(0.866025, 0.5, -0.5, 0.866025, 10, 5)", "transform-origin": "20px 10px", "transform-box": "view-box", rotate: "none", translate: "none", scale: "none" })]));
  assert.ok(/<g transform="matrix\(0\.866025 0\.5 -0\.5 0\.866025 17\.6795 -3\.66025\)"><rect/.test(tf.svg) && !/translate\(99/.test(tf.svg));
  const fb = cs(sv("rect", { x: "40", y: "10", width: "20", height: "10" }), { transform: "matrix(0, 1, -1, 0, 0, 0)", "transform-origin": "10px 5px", "transform-box": "fill-box" });
  (fb as any).getBBox = () => ({ x: 40, y: 10, width: 20, height: 10 });
  assert.match(rebuilt(sv("svg", {}, [fb])).svg, /transform="matrix\(0 1 -1 0 65 -35\)"/);
  assert.doesNotMatch(rebuilt(sv("svg", {}, [cs(sv("rect", { transform: "scale(3)", width: "1", height: "1" }), { transform: "none", "transform-origin": "0px 0px" })])).svg, /transform=/);
  const lg = rebuilt(sv("svg", {}, [sv("defs", {}, [cs(sv("linearGradient", { id: "q", gradientTransform: "rotate(45)" }), { transform: "matrix(0.707107, 0.707107, -0.707107, 0.707107, 0, 0)" })])]));
  assert.ok(/gradientTransform="rotate\(45\)"/.test(lg.svg) && !/<linearGradient[^>]* transform=/.test(lg.svg));
  for (const [s, re] of [[{ transform: "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)" }, /3D/], [{ transform: "matrix(1, 0, 0, 1, 0, 0)", "transform-origin": "1px 2px 3px" }, /origin/], [{ transform: "matrix(1, 0, 0, 1, 0, 0)", "transform-box": "stroke-box" }, /transform-box/], [{ transform: "matrix(1, 0, 0, 1, 0, 0)", "transform-box": "fill-box" }, /transform-box/], [{ transform: "none", rotate: "20deg" }, /rotate/], [{ transform: "rotate(20deg)" }, /transform/]] as const) {
    refused(rebuilt(sv("svg", {}, [cs(sv("rect", { width: "1", height: "1" }), { "transform-origin": "0px 0px", "transform-box": "view-box", ...s })])), re);
  }
});

test("scanMore, ThumbQueue, blockedRows, and ScanLife unit behavior", async () => {
  assert.deepEqual([SCAN_MORE_WALL_MS, SCAN_MORE_STEP_MS, SCAN_STALE], [60_000, 5_000, STALE]);
  const mkSteps = (over: object = {}) => ({ begin: async () => 100, step: async () => true, wait: async () => undefined, collect: async () => 1, restore: async () => 100, stopped: () => false, ...over });
  const rLog: number[] = [];
  const bound = await scanMore(mkSteps({ begin: async () => 120, collect: async () => 3, restore: async (to: number) => (rLog.push(to), to) }));
  assert.deepEqual([bound.screens, bound.reason, rLog], [20, "bound", [120]]);
  const added = [4, 0, 2, 0, 0, 5]; let idx = 0, stopFlag = false, colCount = 0, t = 0, restored = 0, n = 0, r0 = 0;
  const idle = await scanMore(mkSteps({ collect: async () => added[idx++] ?? 0 }));
  const stopped = await scanMore(mkSteps({ wait: async () => void (stopFlag = true), collect: async () => (++colCount, 1), stopped: () => stopFlag }));
  const wall = await scanMore(mkSteps({ collect: async () => ((t += 25_000), 1) }), { now: () => t });
  const hung = await scanMore(mkSteps({ step: () => new Promise(() => undefined), restore: async () => (++restored, 100) }), { timer: async () => undefined });
  let liveCheck: (() => boolean) | null = null;
  await scanMore(mkSteps({ collect: (isLive: () => boolean) => ((liveCheck = isLive), new Promise(() => undefined)) }), { timer: async () => undefined });
  assert.deepEqual([idle.reason, idle.screens, stopped.reason, colCount, wall.reason, wall.screens, hung.reason, restored, liveCheck!()], ["idle", 5, "stopped", 0, "time", 3, "failed", 1, false]);
  assert.match(hung.error!, /5 s/);
  const back = await scanMore(mkSteps({ collect: async () => 0, restore: async () => 102 })), off = await scanMore(mkSteps({ collect: async () => 0, restore: async () => 103 }));
  assert.ok(back.back && /The page is back where it was\.$/.test(scanMoreNote(back, 10, 300)) && !off.back && /Could not return the page to where it was\.$/.test(scanMoreNote(off, 10, 300)));
  const failRun = await scanMore(mkSteps({ collect: async () => (++n === 3 ? Promise.reject(new Error("The page changed or closed")) : 2), restore: async () => { throw new Error("No tab"); } }));
  assert.match(scanMoreNote(failRun, 14, 300), /^Scan more stopped: The page changed or closed\. Kept 4 \(14 in all\)\.[\s\S]*Could not return the page to where it was\.$/);
  assert.deepEqual([(await scanMore(mkSteps({ begin: async () => undefined as any, restore: async () => (++r0, 0) }))).back, r0, (await scanMore(mkSteps({ begin: async () => 0, collect: async () => 0, restore: async () => NaN }))).back], [false, 0, false]);

  const got = new Map<string, number>(), gates: (() => void)[] = [], store = new Map<string, string>();
  let running = 0, peak = 0;
  const q = new ThumbQueue({ key: (k: string) => k, cache: store, get: (k: string) => (got.set(k, (got.get(k) ?? 0) + 1), peak = Math.max(peak, ++running), new Promise<string>((r) => gates.push(() => (running--, r(`data:${k}`))))), show: () => {} });
  q.add(["a", "b", "c", "d", "e", "a"]); q.add(["a", "b", "f"]);
  assert.equal(running, 3);
  while (gates.length) { gates.shift()!(); await tick(0); }
  assert.deepEqual([peak, [...got.keys()].sort(), [...got.values()].every((c) => c === 1)], [3, ["a", "b", "c", "d", "e", "f"], true]);
  q.add(["x", "y", "z", "w"]); q.reset();
  while (gates.length) { gates.shift()!(); await tick(0); }
  assert.deepEqual([got.has("w"), store.has("x")], [false, false]);

  const u = "https://cdn.other.example/media/a";
  assert.deepEqual(blockedRows([{ url: u, kind: "video", w: 0, h: 0, alt: "" }, { url: u, kind: "image", w: 0, h: 0, alt: "" }], [{ index: 0, url: u, error: "Too large" }, { index: 1, url: u, error: "Blocked", needsAccess: SITE }])[0]!.items.map((c) => c.kind), ["image"]);

  const mkLife = () => {
    const ev = fakeTabEvents(), drops: string[] = []; let verdict: unknown = "ok", probes = 0;
    const life = new ScanLife(ev as any, (_g, w) => void drops.push(w)), gen = life.begin(7, 1);
    life.ready(gen, async () => (probes++, verdict));
    return { ev, life, gen, drops, set: (v: unknown) => (verdict = v), probes: () => probes };
  };
  const l1 = mkLife();
  l1.ev.onUpdated.fire(9, { status: "loading" }); l1.ev.onUpdated.fire(7, { title: "x" } as any); await tick(5);
  assert.equal(l1.probes(), 0);
  l1.ev.onUpdated.fire(7, { status: "loading" }); l1.ev.onUpdated.fire(7, { url: "https://page.example/next", status: "complete" }); await tick(5);
  assert.equal(l1.drops.length, 0);
  l1.set("stale"); l1.ev.onUpdated.fire(7, { status: "loading" }); l1.ev.onUpdated.fire(7, { status: "complete" }); await tick(5);
  assert.deepEqual([l1.drops.length, l1.life.live(l1.gen), await l1.life.verify(l1.gen), l1.ev.count()], [1, false, "stale", 0]);
  const l2 = mkLife();
  l2.ev.onActivated.fire({ tabId: 7, windowId: 1 }); l2.ev.onActivated.fire({ tabId: 3, windowId: 2 });
  assert.equal(l2.drops.length, 0);
  l2.ev.onActivated.fire({ tabId: 9, windowId: 1 }); l2.ev.onActivated.fire({ tabId: 7, windowId: 1 });
  assert.equal(l2.drops.length, 1);
  const ev3 = fakeTabEvents(), d3: number[] = [], life3 = new ScanLife(ev3 as any, (g) => void d3.push(g));
  let rel!: (v: unknown) => void;
  life3.ready(life3.begin(7, 1), () => new Promise((r) => (rel = r)));
  ev3.onUpdated.fire(7, { status: "loading" });
  const gB = life3.begin(7, 1); life3.ready(gB, async () => "ok"); rel("stale"); await tick(5);
  assert.deepEqual([d3, life3.live(gB)], [[], true]);
});

test("worker SVG: inline/img-SVG to PNG, refusal checks, PNG header/size validation, 5s serialization, and preview abort", async (t) => {
  const okSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><path d="M0 0h10"/></svg>';
  const w1 = await wHover({ inject: { rebuildSvg: () => ({ svg: okSvg, w: 100, h: 40 }), svgToPng: (a) => (a[0] === okSvg ? { b64: b64(pngOf(400, 160)), w: 400, h: 160 } : { error: "wrong" }) } });
  assert.equal((await hSvg(w1, { link: "https://page.example/logo/acme" })).ok, true);
  assert.deepEqual([await HEAD(w1.posts[0]!.file), w1.posts[0]!.meta.pageUrl, w1.posts[0]!.meta.width], [[0x89, 0x50, 0x4e, 0x47], "https://page.example/logo/acme", 400]);

  const wBad = await wHover({ inject: { rebuildSvg: () => ({ svg: "<svg><script>1</script></svg>", w: 100, h: 40 }), svgToPng: () => ({ b64: b64(PNG), w: 1, h: 1 }) } });
  assert.match((await hSvg(wBad)).error!, /SVG/); assert.equal(wBad.injected.includes("svgToPng"), false);

  const wFile = await wHover({ page: () => new Response(okSvg, { headers: { "content-type": "image/svg+xml" } }), inject: { rebuildSvg: (a) => (a[2] === okSvg ? { svg: okSvg, w: 10, h: 10 } : { error: "wrong" }), svgToPng: () => ({ b64: b64(pngOf(960, 960)), w: 960, h: 960 }) } });
  assert.equal((await hImg(wFile, { url: "https://cdn.example.com/logo.svg", w: 240, h: 240 })).ok, true);
  assert.equal(wFile.posts[0]!.meta.assetUrl, "https://cdn.example.com/logo.svg");

  const wBig = await wHover({ page: () => new Response("<svg>" + " ".repeat(1_000_001) + "</svg>", { headers: { "content-type": "image/svg+xml" } }) });
  assert.deepEqual([(await hImg(wBig, { url: "https://cdn.example.com/big.svg", w: 100, h: 100 })).error, wBig.injected.includes("rebuildSvg")], [REFUSED, false]);

  for (const bad of [{ b64: b64(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 1, 144, 0, 0, 0, 160])), w: 400, h: 160 }, { b64: b64(pngOf(401, 160)), w: 400, h: 160 }, { b64: "A".repeat(35_000_004), w: 400, h: 160 }]) {
    const w = await wHover({ inject: { rebuildSvg: () => ({ svg: okSvg, w: 100, h: 40 }), svgToPng: () => bad } });
    assert.deepEqual([(await hSvg(w)).error, w.posts.length], [REFUSED, 0]);
  }

  let calls = 0, late: ((v: unknown) => void) | undefined, hold: ((v: unknown) => void) | undefined;
  const wSer = await wHover({ inject: { rebuildSvg: () => ({ svg: okSvg, w: 100, h: 40 }), svgToPng: () => (++calls === 1 ? new Promise((r) => (late = r)) : { b64: b64(pngOf(400, 160)), w: 400, h: 160 }) } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const r1 = hSvg(wSer), r2 = hSvg(wSer, { index: 1, hash: 2 });
  await settle(40); assert.equal(calls, 1);
  t.mock.timers.tick(5001); assert.equal((await r1).error, REFUSED);
  for (let i = 0; i < 40 && calls < 2; i++) await settle(1);
  t.mock.timers.reset(); assert.equal((await r2).ok, true);
  late?.({ b64: b64(pngOf(400, 160)), w: 400, h: 160 }); await settle(20);
  assert.equal(wSer.posts.length, 1);

  const wAb = await wHover({ inject: { rebuildSvg: () => ({ svg: okSvg, w: 100, h: 40 }), svgToPng: () => new Promise((r) => (hold = r)) } });
  const th = wAb.panel({ type: "thumb", tabId: 7, documentId: "doc-1", url: "inline-svg:0:1", svg: { index: 0, hash: 1 }, panel: "4f6c2b1e-8d3a-4b5c-9e7f-1a2b3c4d5e6f", scanId: 1 });
  for (let i = 0; i < 40 && !hold; i++) await settle(1);
  await wAb.panel({ type: "cancelThumbs", panel: "4f6c2b1e-8d3a-4b5c-9e7f-1a2b3c4d5e6f", scanId: 2 });
  assert.match((await th).error!, /Cancelled/);
});

test("worker best-source fallback, 30s deadline, _next/image, source links/session bounds, menus, 20-item cap, and capture lock", async () => {
  const mkErr = (m: string, directStatus?: number) => Object.assign(new Error(m), directStatus ? { directStatus } : {});
  for (const [e, want] of [[mkErr("Could not read the image (HTTP 404)"), true], [mkErr("Could not read the image (HTTP 410)"), true], [mkErr("Could not read the image (Failed to fetch)"), true], [mkErr("Could not read the image (Failed to fetch)", 404), true], [mkErr("Could not read the image (Failed to fetch)", 403), false], [mkErr("Could not read the image (HTTP 403)"), false], [mkErr("Could not read the image (HTTP 500)"), false], ...["Cancelled", "Refused: local", "Refused: redirects", "Image is larger than 25 MB", "Image download timed out"].map((m) => [new MediaError(m, true), false] as const)] as const) {
    assert.equal(fallbackAllowed(e), want);
  }
  for (const bad of [() => new Response("", { status: 404 }), () => new Response("", { status: 410 }), () => Promise.reject(new TypeError("Failed to fetch"))]) {
    const w = await wHover({ page: (u) => (u === BEST ? bad() : pngRes()) });
    assert.deepEqual([(await hImg(w, { url: SHOWN, best: BEST })).ok, w.posts[0]!.meta.assetUrl], [true, SHOWN]);
  }
  for (const [best, page] of [["https://localhost/a@3x.png", () => pngRes()], [BEST, (u: string) => (u === BEST ? new Response("", { status: 302, headers: { location: "https://cdn.example.com/x" } }) : pngRes())], [BEST, (u: string) => (u === BEST ? new Response("", { headers: { "content-type": "image/png", "content-length": String(30 * 1024 * 1024) } }) : pngRes())], [BEST, (u: string) => (u === BEST ? new Response("", { status: 403 }) : pngRes())]] as [string, (u: string) => Response][]) {
    const w = await wHover({ page });
    assert.deepEqual([(await hImg(w, { url: SHOWN, best })).ok, w.pageFetches.includes(SHOWN)], [false, false]);
  }
  const realTO = globalThis.setTimeout;
  (globalThis as any).setTimeout = (f: () => void, ms?: number, ...a: unknown[]) => realTO(f, (ms ?? 0) >= 10_000 ? 1 : ms, ...a);
  try {
    const wT = await wHover({ page: (u, i) => (u === BEST ? new Promise((_, no) => i?.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError")))) : pngRes()) });
    assert.match((await hImg(wT, { url: SHOWN, best: BEST })).error!, /timed out/);
    assert.equal(wT.pageFetches.includes(SHOWN), false);
  } finally { (globalThis as any).setTimeout = realTO; }

  const realNow = Date.now; let skew = 0; Date.now = () => realNow() + skew;
  try {
    const lefts: number[] = [];
    const wD = await wHover({ page: (u) => (u === BEST ? ((skew += 20_000), new Response("", { status: 404 })) : Promise.reject(new TypeError("Failed to fetch"))), inject: { fetchInPage: (a) => (lefts.push(a[2] as number), { error: "Failed to fetch" }) } });
    await hImg(wD, { url: SHOWN, best: BEST });
    assert.ok(lefts.length === 2 && lefts[1]! <= 10_000);
  } finally { Date.now = realNow; }

  const w1 = await wHover({ tabUrl: "https://elsewhere.example/" });
  assert.deepEqual(w1.menus.map((m) => [m.id, m.contexts]), [["save-image", ["image"]], ["save-video", ["video"]], ["save-link", ["page", "link"]], ["find-similar", ["image"]]]);
  assert.equal((await w1.content({ type: "hover-context" }, PAGE)).error, "Unknown message");
  await hImg(w1, { url: "https://page.example/_next/image?url=%2Fuploads%2Fa.png&w=640", link: "https://page.example/post/1" });
  await hImg(w1, { url: "https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64", link: "https://evil.example/post/1" });
  assert.deepEqual(w1.pageFetches, ["https://page.example/uploads/a.png", "https://page.example/_next/image?url=http%3A%2F%2F127.0.0.1%2Fa.png&w=64"]);
  assert.deepEqual([w1.posts.map((p) => p.meta.pageUrl), "docUrl" in w1.posts[0]!.meta], [["https://page.example/post/1", PAGE], false]);
  assert.equal(await w1.menu({ menuItemId: "save-image", srcUrl: SHOWN, linkUrl: "https://page.example/post/11" }), "stashed");
  assert.equal(w1.posts[2]!.meta.pageUrl, "https://page.example/post/11");

  const session: Record<string, unknown> = {};
  const wS1 = await wHover({ session, tabUrl: PAGE, docs: { "doc-1": PAGE } });
  await wS1.panel({ type: "scan", tabId: 7, cap: 300 });
  assert.deepEqual(wS1.scripts.find((s) => s.name === "scanPage")!.args, [null, 300]);
  const wS2 = await wHover({ session, tabUrl: PAGE, docs: { "doc-1": PAGE }, inject: { docAddress: () => { throw new Error("should use session"); } } });
  await savePanel(wS2, [{ ...IMG, link: "https://page.example/post/9" }]);
  assert.equal(wS2.posts[0]!.meta.pageUrl, "https://page.example/post/9");
  await wS2.fire("tabUpdated", 7, { status: "loading", url: PAGE });
  assert.equal(JSON.stringify(session).includes("doc-1"), false);
  await wS2.panel({ type: "scan", tabId: 7, cap: 60 });
  await wS2.fire("tabRemoved", 7);
  assert.equal(JSON.stringify(session).includes("doc-1"), false);
  const sCap: Record<string, unknown> = {}, wCap = await wHover({ session: sCap });
  for (let tab = 1; tab <= 70; tab++) await wCap.panel({ type: "scan", tabId: tab, cap: 60 });
  const recs = Object.values(sCap).find((v) => v && typeof v === "object") as Record<string, unknown>;
  assert.deepEqual([Object.keys(recs).length, "1" in recs], [64, false]);
  const wLong = await wHover({ session: {}, inject: { scanPage: () => ({ pageUrl: `${PAGE}?${"q".repeat(3000)}`, pageTitle: "", items: [] }) } });
  await wLong.panel({ type: "scan", tabId: 7, cap: 60 });
  assert.equal(JSON.stringify(wLong.session).includes("qqqq"), false);
  for (const bad of [undefined, null, NaN, Infinity, "0"]) assert.equal((await (await wHover({ inject: { scrollStep: () => bad } })).panel({ type: "scrollStep", tabId: 7, documentId: "doc-1", step: "restore", y: 0 })).ok, false);

  const w20 = await wHover();
  const r20 = await savePanel(w20, Array.from({ length: 25 }, (_, i) => ({ ...IMG, url: `https://cdn.example.com/p${i}.png` })));
  assert.deepEqual([w20.posts.length, r20.data.map((o: any) => o.index)], [20, Array.from({ length: 25 }, (_, i) => i)]);
  assert.match(r20.data[24].error, /20/);

  const picks: ((r: unknown) => void)[] = []; let shots = 0, shoot = () => {};
  const wLock = await wHover({ inject: { pickRegion: () => new Promise((r) => picks.push(r)) } });
  const quiet = { addListener() {}, removeListener() {} };
  Object.assign(wLock.chrome.tabs, { onActivated: quiet, onUpdated: quiet, onRemoved: quiet, captureVisibleTab: () => (shots++, new Promise((r) => (shoot = () => r("data:image/png;base64,")))) });
  const region = () => wLock.panel({ type: "capture", tabId: 7, kind: "region", boardId: "b1" }), capA = region();
  for (let i = 0; i < 50 && !picks.length; i++) await tick(2);
  assert.match((await region()).error!, /already/);
  picks[0]!({ x: 0, y: 0, w: 10, h: 10, viewH: 100 });
  for (let i = 0; i < 50 && !shots; i++) await tick(2);
  assert.match((await region()).error!, /already/);
  shoot(); await capA;
  const capB = region();
  for (let i = 0; i < 50 && picks.length < 2; i++) await tick(2);
  picks[1]!(null);
  assert.equal((await capB).ok, true);
});

test("permissions, standing per-site grants, hover-off loopback safety, and worker scanVerdict/acceptance probe", async () => {
  assert.equal(existsSync(join(here, "../src/grants.ts")), false);
  const hits: string[] = [];
  for (const f of readdirSync(join(here, "../src"), { recursive: true }) as string[]) if (/\.ts$/.test(f)) for (const line of src(`src/${f}`).split("\n")) if (/permissions\.remove/.test(line)) hits.push(`${f}: ${line.trim()}`);
  assert.deepEqual(hits, ["sw.ts: remove: (origins) => chrome.permissions.remove({ origins }),", "sw.ts: release: () => chrome.permissions.remove({ origins: HOVER_ORIGINS }),"]);

  const manifest = JSON.parse(src("manifest.json"));
  assert.deepEqual(manifest.host_permissions, LOOPBACK);
  for (const o of hoverLogic.HOVER_ORIGINS) for (const h of manifest.host_permissions as string[]) assert.equal(covers(o, h), false);
  for (const s of ["http://stash.example.test", "http://192.0.2.1:5340"]) assert.equal(normalServerUrl(s), null);

  const perms = new Set<string>([...LOOPBACK, SITE, "http://cdn.plain.example/*"]);
  const wH = await worker({ store: noHoverStore({ grants: [{ pattern: SITE, at: 1 }] }), perms, cors: true });
  assert.deepEqual(wH.removed, []);
  perms.add("https://*/*");
  assert.deepEqual([(await wH.panel({ type: "setHover", on: true })).ok, (await wH.panel({ type: "setHover", on: false })).ok, wH.removed], [true, true, ["https://*/*"]]);
  assert.deepEqual([[...LOOPBACK, "http://cdn.plain.example/*"].every((o) => perms.has(o)), perms.has(SITE)], [true, false]);
  const st = await wH.panel({ type: "status" });
  assert.deepEqual([st.data.paired, st.data.offline], [true, undefined]);

  const p2 = new Set<string>(LOOPBACK);
  const wG = await worker({ store: noHoverStore(), perms: p2, page: (u) => (u.startsWith("https://cdn.other.example/") && p2.has(SITE) ? pngRes() : Promise.reject(new TypeError("Failed to fetch"))) });
  assert.equal((await savePanel(wG, [{ url: "http://cdn.plain.example/a.png", kind: "image", w: 0, h: 0, alt: "" }])).data[0].needsAccess, undefined);
  assert.equal((await savePanel(wG, [OTHER_IMG])).data[0].needsAccess, SITE);
  p2.add(SITE);
  assert.deepEqual([(await savePanel(wG, [OTHER_IMG])).data[0].error, wG.posts.length, wG.removed], [undefined, 1, []]);

  for (const [tab, exp] of [[{ active: false }, STALE], [{ windowId: 2 }, STALE], [{ mainDoc: "doc-other" }, STALE], [{ mainFrame: 3 }, STALE], [{ answer: { pageUrl: PAGE } }, STALE], [{ noAccess: true }, NO_ACCESS]] as const) {
    const w = await wHover({ tab });
    assert.deepEqual([(await savePanel(w, [IMG])).error, w.posts.length, w.pageFetches], [exp, 0, []]);
  }
  assert.equal((await (await wHover({ tab: { noAccess: true } })).panel({ type: "alive", tabId: 7, windowId: 1, documentId: "doc-1" })).data, "noAccess");
  for (const bad of [{ documentId: undefined }, { documentId: "" }, { windowId: undefined }]) assert.equal((await savePanel(await wHover(), [IMG], bad)).error, STALE);
  let release!: () => void, held = false;
  const wGate = await wHover({ probeGate: () => ((held = true), new Promise<void>((r) => (release = r))) });
  const pSave = savePanel(wGate, [IMG]);
  for (let i = 0; i < 40 && !held; i++) await settle(1);
  wGate.tab.active = false; release();
  assert.deepEqual([(await pSave).error, wGate.posts.length], [STALE, 0]);

  let wBatch!: Awaited<ReturnType<typeof worker>>;
  wBatch = await wHover({ page: () => { wBatch.tab.active = false; return pngRes(); } });
  const rBatch = await savePanel(wBatch, [IMG, { ...IMG, url: "https://cdn.example.com/b.png" }]);
  assert.ok(rBatch.ok && wBatch.posts.length === 2 && wBatch.probes.every((p) => p.injectImmediately === true));
  assert.match(src("src/sw.ts"), /A batch the worker accepted runs to the end/);
});

test("hover edge cases: no-placement hides prior pill, scroll+move re-shows, opacity:0 video skipped, JXL skipped, >2048 best dropped", async () => {
  const sent: any[] = [], h = await mountHover({ onMessage: (m) => (sent.push(m), { ok: true }) });
  try {
    (globalThis as any).innerWidth = 100; (globalThis as any).innerHeight = 100;
    const a = h.add(new HoverImg("https://cdn.example/a.jpg"), { left: 0, top: 0, width: 200, height: 200 });
    const b = h.add(new HoverImg("https://cdn.example/b.jpg"), { left: 20, top: 20, width: 60, height: 60 });
    h.pointerOver(a, 90, 90); await h.advance(200); assert.equal(h.btn.style.display, "flex");
    h.pointerOver(b, 40, 40); await h.advance(200); assert.equal(h.btn.style.display, "none");
    h.clickBtn(); await h.flushMicrotasks(); assert.deepEqual(sent.filter((m) => m.type === "hover-save"), []);

    (globalThis as any).innerWidth = 1280; (globalThis as any).innerHeight = 800;
    const c = h.add(new HoverImg("https://cdn.example/c.jpg"), { left: 100, top: 100, width: 400, height: 300 });
    h.pointerOver(c, 200, 200); await h.advance(200); assert.equal(h.btn.style.display, "flex");
    h.scroll(); await h.flushMicrotasks(); assert.equal(h.btn.style.display, "none");
    h.pointerMove(c, 210, 210); await h.advance(200); assert.equal(h.btn.style.display, "flex");

    const hid = h.add(new HoverVideo("https://cdn.example/h.mp4"), { left: 0, top: 450, width: 400, height: 300 }); hid.cs = { opacity: "0" };
    const vis = h.add(new HoverVideo("https://cdn.example/v.mp4"), { left: 500, top: 450, width: 400, height: 300 });
    h.scroll(); await h.flushMicrotasks();
    h.pointerOver(hid, 100, 500); await h.advance(200); assert.equal(h.btn.style.display, "none");
    h.pointerOver(vis, 600, 500); await h.advance(200); assert.equal(h.btn.style.display, "flex");
    h.clickBtn(); await h.flushMicrotasks(); assert.equal(sent.at(-1).url, "https://cdn.example/v.mp4");

    const pic = h.add(new HoverEl("picture"), { left: 100, top: 100, width: 400, height: 300 });
    for (const [type, srcset] of [["image/jxl", "https://cdn.example/a.jxl 2x"], ["image/webp", "https://cdn.example/a.webp 2x"]]) {
      const s = new HoverEl("source"); s.setAttribute("type", type); s.setAttribute("srcset", srcset); pic.append(s);
    }
    const pi = new HoverImg("https://cdn.example/p.jpg"); pi.setRect({ left: 100, top: 100, width: 400, height: 300 }); pic.append(pi);
    h.pointerOver(pi, 200, 200); await h.advance(200); h.clickBtn(); await h.flushMicrotasks();
    assert.equal(sent.at(-1).best, "https://cdn.example/a.webp");

    const longImg = h.add(new HoverImg("https://cdn.example/long.jpg"), { left: 100, top: 100, width: 400, height: 300 });
    longImg.setAttribute("srcset", `https://cdn.example/long.jpg 1x, https://cdn.example/signed/a.jpg?sig=${"s".repeat(2100)} 2x`);
    h.pointerOver(longImg, 200, 200); await h.advance(200); h.clickBtn(); await h.flushMicrotasks();
    const last = sent.at(-1);
    assert.equal(last.best, undefined);
    assert.equal(hoverLogic.validPickMessage({ ...last, pick: BOARD }, hoverLogic.asHoverSave({ ...last, pick: BOARD })), true);
  } finally { h.cleanup(); }
});

test("panel scan lifecycle: tab switches, alive checks, late probes, cancelThumbs, tab replacement, stale save outcome, Scan more docId, 20-pick cap", async () => {
  const mk = (hold = ["scan", "alive", "save"]) => mountPanel({ hold });

  const p1 = await mk();
  await p1.scan([IMG]); await p1.activate(5, 2); assert.equal(p1.cells().length, 1);
  await p1.activate(9); await p1.activate(7);
  assert.deepEqual([p1.cells().length, p1.note(), p1.$("#scan")?.textContent, p1.listeners()], [0, STALE, "Scan again", 0]);
  await p1.click("scan"); assert.ok(p1.listeners() > 0);
  await p1.activate(9); await p1.activate(7);
  await p1.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-1" });
  assert.deepEqual([p1.held.length, p1.cells().length], [0, 0]);

  for (const [ans, line] of [["stale", STALE], ["noAccess", NO_ACCESS], [true, STALE]] as const) {
    const p = await mk(); await p.click("scan");
    await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-1" });
    const chk = p.take("alive"); assert.deepEqual(chk.msg, { type: "alive", tabId: 7, windowId: 1, documentId: "doc-1" });
    chk.resolve({ ok: true, data: ans }); await p.settle();
    assert.deepEqual([p.cells().length, p.note()], [0, line]);
  }
  const pNoDoc = await mk(); await pNoDoc.click("scan");
  await pNoDoc.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG] });
  assert.deepEqual([pNoDoc.held.length, pNoDoc.note()], [0, STALE]);
  for (const [why, line] of [["stale", STALE], ["noAccess", NO_ACCESS]] as const) {
    const p = await mk(); await p.click("scan");
    await p.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG], documentId: "doc-1" });
    const a1 = p.take("alive"); await p.update(7, { status: "loading" }); const a2 = p.take("alive");
    a1.resolve({ ok: true, data: "ok" }); a2.resolve({ ok: true, data: why }); await p.settle();
    assert.deepEqual([p.cells().length, p.listeners(), p.note()], [0, 0, line]);
  }

  const p3 = await mk(), jobs = new ScanJobs();
  const feed = () => { for (const m of p3.sent.splice(0)) if (m.type === "cancelThumbs") jobs.cancelBefore(m.scanId as number); };
  await p3.scan([IMG]); const idA = p3.sent.find((m) => m.type === "thumb")!.scanId as number; feed();
  const sigA = jobs.signal(idA);
  await p3.update(7, { status: "loading" }); const lateA = p3.take("alive");
  await p3.scan([IMG, { ...IMG, url: "https://cdn.example.com/b.png" }], "doc-2");
  const idB = p3.sent.find((m) => m.type === "cancelThumbs")!.scanId as number; feed();
  lateA.resolve({ ok: true, data: "stale" }); await p3.settle();
  assert.deepEqual([p3.cells().length, sigA.aborted, jobs.signal(idB).aborted], [2, true, false]);
  await p3.click("scan"); assert.equal(p3.cells().length, 0);
  await p3.fail("scan", "The worker went away");
  assert.ok(p3.listeners() === 0 && /The worker went away/.test(p3.text()));

  const p4 = await mk();
  await p4.scan([IMG]); await p4.replace(12, 3); assert.equal(p4.cells().length, 1);
  await p4.replace(12, 7); assert.equal(p4.note(), STALE);
  await p4.scan([IMG]); await p4.update(7, { status: "complete" }); await p4.reply("alive", "noAccess"); assert.equal(p4.note(), NO_ACCESS);
  for (const refusal of [STALE, NO_ACCESS]) {
    await p4.scan([IMG]); p4.cells()[0]!.onclick!(); await p4.settle();
    await p4.click("save"); await p4.reply("alive", "ok"); await p4.fail("save", refusal);
    assert.deepEqual([p4.cells().length, p4.note()], [0, refusal]);
  }

  const p5 = await mk();
  await p5.scan([IMG, { ...IMG, url: "https://other.example/b.png" }]);
  for (const c of p5.cells()) c.onclick!(); await p5.settle();
  await p5.click("save"); await p5.reply("alive", "ok");
  const saveMsg = p5.take("save"); await p5.activate(9); p5.sent.splice(0);
  saveMsg.resolve({ ok: true, data: [{ index: 0, url: IMG.url, item: { id: "i1" } }, { index: 1, url: "https://other.example/b.png", error: "blocked", needsAccess: "https://other.example/*" }] });
  await p5.settle();
  assert.ok(p5.note() === STALE && p5.cells().length === 0 && !/Always allow/.test(p5.text()) && /Stashed 1 to Board\./.test(p5.text()));
  assert.ok(p5.sent.some((m) => m.type === "recent") && p5.sent.some((m) => m.type === "boards"));
  await p5.scan([{ ...IMG, url: "https://other.example/b.png" }]); p5.cells()[0]!.onclick!(); await p5.settle();
  await p5.click("save"); await p5.reply("alive", "ok");
  await p5.reply("save", [{ index: 0, url: "https://other.example/b.png", error: "blocked", needsAccess: "https://other.example/*" }]);
  assert.ok(/Always allow Saver to read other\.example/.test(p5.text()) && /Allowed until you turn hover off or remove it in Chrome settings\./.test(p5.text()) && !/stays allowed/.test(p5.text()));

  const p6 = await mk(["scan", "alive", "save", "scrollStep"]);
  await p6.scan([IMG]); await p6.click("scan-more");
  await p6.reply("scrollStep", 0); await p6.reply("scrollStep", 600);
  for (let i = 0; i < 200 && !p6.held.some((h) => h.msg.type === "scan"); i++) await tick(10);
  await p6.reply("scan", { pageUrl: PAGE, pageTitle: "Gallery", items: [IMG, { ...IMG, url: "https://cdn.example.com/b.png" }] });
  while (p6.held.some((h) => h.msg.type === "scrollStep")) await p6.reply("scrollStep", 0);
  assert.equal(p6.cells().length, 1);

  const p7 = await mk();
  await p7.scan(Array.from({ length: 25 }, (_, i) => ({ ...IMG, url: `https://cdn.example.com/p${i}.png` })));
  for (let i = 0; i < 25; i++) { p7.cells()[i]!.onclick!(); await p7.settle(); }
  assert.ok(/Stash 20 to/.test(p7.text()) && /at most 20/.test(p7.note() ?? ""));
  await p7.click("save"); await p7.reply("alive", "ok");
  assert.equal((p7.take("save").msg.items as unknown[]).length, 20);
});
