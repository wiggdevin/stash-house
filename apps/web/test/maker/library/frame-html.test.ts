// @vitest-environment node
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromiumEnv, resolveChromium } from "@stash/maker/export";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { addShape, addText, createFrame, LOCAL, setAnim, setTiming } from "@stash/doc";
import { FRAME_NO_FILL, type FontFamilyItem, type FrameNode, type LayerNode, type NativeNode, type TextNode } from "@stash/schema";
import { FRAME_PAGE_CSP, cssUrl, familyOf, fontFaceRules, frameHtml, styleAttr } from "@/library/server/export/frame-html";
import { SHEET, frameMotionHtml, sheetLayout } from "@/library/server/export/frame-motion-html";
import { snapshotFromDoc } from "@/library/server/export/frame-source";
import { GET as motionPageGet } from "@/app/export/frame-motion/[canvasId]/[nodeId]/route";
import { poseCss } from "@/maker/node-css";
import { dropSnapshot, heldCount, holdSheetSnapshot, holdSnapshot } from "@/maker/motion/server/snapshots";
import { VIEW_MAX_SIDE } from "@/agent-server/view";

const frame = {
  id: "f1", name: "Ad <one>", orderIndex: "a0", type: "frame", parentId: null, left: 500, top: 500, width: 400, height: 300,
  scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, makeType: "ad", presetId: "custom", background: null, makeId: null, page: 0,
} as FrameNode;
const placed = { orderIndex: "a1", parentId: "f1", scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, left: 500, top: 500, width: 100, height: 50 };
const text = (over: Partial<TextNode> = {}): TextNode => ({
  ...placed, id: "t1", name: "t", type: "text", text: '<script>alert(1)</script> & "q"', fontFamily: "Neue Haas", fontItemId: null,
  fontSize: 32, fontWeight: 600, fontStyle: "normal", lineHeight: 1.2, letterSpacing: 0, color: "#111111", align: "left", ...over,
}) as TextNode;
const layer = (over: Partial<LayerNode> = {}): LayerNode => ({
  ...placed, id: "l1", name: "l", type: "layer", itemId: "it_1", itemKind: "image", part: null,
  media: { root: "library", path: "a b/c.png" }, mediaKind: "image", fit: "cover", role: "background", ...over,
}) as LayerNode;
const font = {
  kind: "font-family",
  payload: {
    axes: [{ tag: "wght", min: 100, max: 900, default: 400 }],
    files: [
      { label: "Variable", media: { root: "library", path: "fonts/x.ttf" }, style: "normal", format: "ttf", variable: true },
      { label: "Bold Italic", media: { root: "library", path: 'fonts/y").woff2' }, style: "italic", format: "woff2", variable: false },
    ],
  },
} as unknown as FontFamilyItem;
const page = (children: NativeNode[], fonts = new Map<string, FontFamilyItem>(), posterOf?: (l: LayerNode) => null | { root: "library"; path: string }) =>
  frameHtml({ frame, children, fonts, posterOf });
const styleOf = (html: string, attr: string) => /style="([^"]*)"/.exec(html.slice(html.indexOf(attr)))![1]!.replace(/&quot;/g, '"');

describe("frameHtml & no-fill parity", () => {
  it.skipIf(!resolveChromium())("knocks out Inter ff crossings while keeping the outer stroke", async () => {
    const { chromium } = createRequire(new URL("../../../../../packages/maker/package.json", import.meta.url))("playwright-core");
    const browser = await chromium.launch({ executablePath: resolveChromium(), env: chromiumEnv(), chromiumSandbox: true });
    try {
      const view = await browser.newPage({ viewport: { width: 576, height: 220 } });
      const woff = readFileSync(new URL("../../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2", import.meta.url));
      const html = frameHtml({
        frame: { ...frame, width: 576, height: 220, background: "#202020" },
        children: [text({ text: "off", fontFamily: "Inter Variable", fontSize: 132, fontWeight: 700, align: "center", width: 256, height: 158, left: 628, top: 491, stroke: "#ff6600", strokeWidth: 1, noFill: true })],
        fonts: new Map(),
      });
      await view.setContent(html.replaceAll(/\/export\/font\/inter-[^"]+/g, "data:font/woff2;base64," + woff.toString("base64")));
      await view.evaluate(() => document.fonts.ready);
      const png = await view.screenshot();
      const [stem, bar, edge] = await view.evaluate(async (src: string) => {
        const image = new Image(); image.src = src; await image.decode();
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.canvas.width = image.width; ctx.drawImage(image, 0, 0);
        const red = (x: number, y: number, w: number, h: number) => Math.max(...ctx.getImageData(x, y, w, h).data.filter((_, i) => i % 4 === 0));
        return [red(425, 72, 10, 24), red(413, 81, 82, 6), red(413, 75, 82, 4)];
      }, "data:image/png;base64," + png.toString("base64"));
      expect({ stem, bar }).toEqual({ stem: 32, bar: 32 });
      expect(edge).toBeGreaterThan(120);
    } finally { await browser.close(); }
  });

  it("escapes HTML/CSS, enforces CSP, draws nodes/media/videos/fonts, and preserves no-fill parity", () => {
    const html = page([text({ left: 250, top: 200 }), layer()]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;");
    expect(html).toContain("<title>Ad &lt;one&gt;</title>");
    expect(html).toContain("width:400px;height:300px");
    expect(html).toContain(`background:${FRAME_NO_FILL}`);
    expect(html).toContain("left:-100px;top:-175px;width:100px;height:50px");
    expect(html).toContain('src="/media/library/a%20b/c.png"');
    expect(html).toContain("object-fit:cover");
    expect(frameHtml({ frame: { ...frame, background: "#123abc" }, children: [], fonts: new Map() })).toContain("background:#123abc");
    expect(FRAME_PAGE_CSP).toContain("default-src 'none'");
    expect(FRAME_PAGE_CSP).not.toContain("script-src");

    const hollow = page([text({ stroke: "#ff6600", strokeWidth: 1, noFill: true })]);
    expect(hollow).toContain("-webkit-text-stroke:2px white");
    expect(hollow).toContain("paint-order:stroke fill");
    expect(hollow).toContain("%23ff6600");
    expect(page([text({ stroke: "#ff6600", strokeWidth: 1 })])).toContain("-webkit-text-stroke:1px #ff6600");
    expect(page([text()])).not.toContain("-webkit-text-stroke");

    const vid = layer({ mediaKind: "video", media: { root: "library", path: "v.mp4" } });
    expect(page([vid], undefined, () => ({ root: "library", path: "p.jpg" }))).toContain('src="/media/library/p.jpg"');
    expect(page([vid])).toContain("<video muted");
    expect(page([vid])).toContain('src="/media/library/v.mp4#t=0.1"');

    const withFonts = page([text({ id: "t1", fontItemId: "font_1", fontFamily: "Inter Variable" }), text({ id: "t2", fontItemId: "font_2", fontFamily: "Grotesk <x>" })], new Map([["font_1", font], ["font_2", font]]));
    expect(familyOf("Grotesk <x>")).toBe("Grotesk x");
    expect(withFonts).toContain('@font-face{font-family:"stash-font-font_1";src:url("/media/library/fonts/x.ttf") format("truetype");font-weight:100 900');
    expect(withFonts).toContain('font-family:"stash-font-font_2"');
    const inter = withFonts.match(/@font-face\{font-family:"Inter Variable";src:url\("[^"]+"/g) ?? [];
    expect(inter.length > 0 && inter.every((r) => r.includes("/export/font/"))).toBe(true);
    expect(styleAttr({ color: "red;}</style><script>", opacity: 0.5, left: 3 })).toBe("color:red/stylescript;opacity:0.5;left:3px");
    expect(cssUrl('a").b')).not.toMatch(/["()]/);
    expect(fontFaceRules("F", font)).not.toContain('y").woff2');

    for (const f of ["maker-canvas/FrameLayer.tsx", "genui/lib/motion/parts.tsx", "maker/app/screen.tsx", "maker/app/player.tsx", "maker/storyboard/ShotPicture.tsx", "maker/motion/overlay.tsx"]) {
      const src = readFileSync(join(__dirname, "../../../src", f), "utf8");
      expect(src, f).toContain("?? NO_FILL_CANVAS");
      expect(src, f).not.toContain("?? FRAME_NO_FILL");
    }
  });

  it("poses animated nodes at t, clamps opacity, and leaves static frames unchanged", () => {
    const animated = text({ angle: 15, opacity: 0.8, anim: [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }, { prop: "y", t: 0, dur: 1, from: 40, to: 0, ease: "linear" }] } as Partial<TextNode>);
    const html = frameHtml({ frame, children: [animated], fonts: new Map(), t: 0.5 });
    expect(styleOf(html, 'data-pose="t1"')).toContain("position:absolute;left:150px;top:125px;width:100px;height:50px");
    expect(styleOf(html, 'data-pose="t1"')).toContain("translate:0px 20px;scale:1;rotate:0deg;opacity:0.5");
    const inner = styleOf(html, 'data-node="t1"');
    expect(inner).toContain("opacity:0.8;transform:rotate(15deg)");
    expect(inner).toContain("inset:0;width:100%;height:100%");
    expect(inner).not.toMatch(/left:|top:/);

    const pop = text({ anim: [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "backOut" }] } as Partial<TextNode>);
    expect(styleOf(frameHtml({ frame, children: [pop], fonts: new Map(), t: 0.7 }), 'data-pose="t1"')).toContain("opacity:1");
    expect(frameHtml({ frame, children: [animated, layer()], fonts: new Map() })).not.toContain("data-pose");
    expect(frameHtml({ frame, children: [text(), layer()], fonts: new Map(), t: 0.5 })).toBe(frameHtml({ frame, children: [text(), layer()], fonts: new Map() }));
  });
});

describe("frame-motion sheet layout, HTML, and route", () => {
  beforeEach(() => { vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_WEB_PORT", "5912"); });
  const CANVAS = "frame-motion-page";
  const snapshot = () => {
    const doc = new Y.Doc();
    const id = createFrame(doc, { makeType: "motion", width: 400, height: 300, name: "Page <name>", background: "#102030", x: 0, y: 0 }, LOCAL);
    setTiming(doc, id, { durationS: 2, fps: 30 }, LOCAL);
    const mover = addShape(doc, { frameId: id, x: 10, y: 20, width: 40, height: 40, shape: "rect" }, LOCAL);
    setAnim(doc, mover, [{ prop: "x", t: 0, dur: 2, from: 0, to: 300, ease: "linear" }, { prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }], LOCAL);
    addText(doc, { frameId: id, x: 10, y: 200, width: 200, height: 40, text: "<b>still</b>" }, LOCAL);
    return snapshotFromDoc(doc, id)!;
  };
  const get = (path: string, nodeId: string, o: { canvasId?: string; host?: string } = {}) => {
    const host = o.host ?? "127.0.0.1:5912", canvasId = o.canvasId ?? CANVAS;
    return motionPageGet(new Request(`http://${host}/export/frame-motion/${canvasId}/${nodeId}${path}`, { headers: { host } }), { params: Promise.resolve({ canvasId, nodeId }) });
  };

  it("maximizes tile size within VIEW_MAX_SIDE and renders posed tiles safely", () => {
    expect(SHEET.maxSide).toBe(VIEW_MAX_SIDE);
    for (const [width, height] of [[400, 300], [1080, 1920], [1920, 1080], [4096, 4096], [1000, 100], [100, 1000], [64, 64]] as const) {
      for (let count = 1; count <= 9; count++) {
        const l = sheetLayout({ width, height }, count);
        expect(l.cols * l.rows >= count && l.rows === Math.ceil(count / l.cols) && Math.max(l.width, l.height) <= 1024).toBe(true);
        expect(l.width).toBe(2 * SHEET.pad + l.cols * l.tile.width + (l.cols - 1) * SHEET.gap);
        expect(l.height).toBe(2 * SHEET.pad + l.rows * (l.tile.height + SHEET.caption) + (l.rows - 1) * SHEET.gap);
        for (let cols = 1; cols <= count; cols++) {
          const rows = Math.ceil(count / cols);
          const s = Math.min(1, (1024 - 2 * SHEET.pad - (cols - 1) * SHEET.gap) / (cols * width), (1024 - 2 * SHEET.pad - (rows - 1) * SHEET.gap - rows * SHEET.caption) / (rows * height));
          expect(l.tile.width + 1).toBeGreaterThanOrEqual(Math.floor(width * s));
        }
      }
    }

    const snap = snapshot(), times = [0, 0.5, 1.233], html = frameMotionHtml({ ...snap, fonts: new Map(), times });
    const tiles = html.split("data-tile=").slice(1), l = sheetLayout(snap.frame, 3);
    expect(tiles).toHaveLength(3);
    times.forEach((t, i) => {
      const css = poseCss(snap.children[0]!, t);
      expect(tiles[i]).toContain(`translate:${css.translate}`);
      expect(tiles[i]).toContain(`opacity:${css.opacity}`);
      expect(tiles[i]).toContain(`>${[0, 500, 1233][i]} ms<`);
      expect(tiles[i]).toContain(`width:${l.tile.width}px;height:${l.tile.height}px`);
    });
    expect(html).toContain("&lt;b&gt;still&lt;/b&gt;");
    expect(html).toContain("video::-webkit-media-controls{display:none!important}");
    expect(html).not.toContain("<script");
  });

  it("route serves only valid held snapshots/times and blocks foreign hosts", async () => {
    const snap = snapshot(), id = snap.frame.id, token = holdSnapshot(CANVAS, id, snap);
    const res = await get(`?snap=${token}&t=0,1.966`, id);
    expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control"), res.headers.get("x-content-type-options"), res.headers.get("referrer-policy")])
      .toEqual([200, "text/html; charset=utf-8", "no-store", "nosniff", "no-referrer"]);
    expect(res.headers.get("content-security-policy")).toMatch(/^default-src 'none'; img-src 'self' data:; media-src 'self'/);
    expect((await res.text()).match(/data-tile=/g)).toHaveLength(2);

    const nine = Array.from({ length: 9 }, (_, i) => `0.${i}`).join(",");
    expect((await get(`?snap=${token}&t=${nine}`, id)).status).toBe(200);
    for (const q of ["", "&t=", "&t=0,", "&t=,0", "&t=0,,1", "&t=2", "&t=0,2", "&t=2.001", "&t=-1", "&t=1e0", "&t=0.1234", "&t=NaN", "&t=%200", `&t=${nine},1`]) {
      expect((await get(`?snap=${token}${q}`, id)).status, q).toBe(400);
    }
    expect((await get(`?snap=${token}&t=0`, id, { host: "evil.example" })).status).toBe(403);

    const sheet = holdSheetSnapshot("storyboard", CANVAS, id, { title: "x", frames: [snap] });
    for (const bad of [get("?t=0", id), get(`?snap=${"0".repeat(32)}&t=0`, id), get("?snap=&t=0", id), get(`?snap=${token}&t=0`, "other"), get(`?snap=${token}&t=0`, id, { canvasId: "other" }), get(`?snap=${sheet}&t=0`, id)]) {
      expect((await bad).status).toBe(404);
    }
    dropSnapshot(sheet); dropSnapshot(token);
    expect((await get(`?snap=${token}&t=0`, id)).status).toBe(404);
    expect(heldCount()).toBe(0);
  });
});
