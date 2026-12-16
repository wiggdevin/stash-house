// @vitest-environment node
/** The export page HTML: escaping, CSP, the shared node drawing, fonts and video stills. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromiumEnv, resolveChromium } from "@stash/maker/export";
import { describe, expect, it } from "vitest";
import type { FontFamilyItem, FrameNode, LayerNode, NativeNode, TextNode } from "@stash/schema";
import { FRAME_PAGE_CSP, cssUrl, familyOf, fontFaceRules, frameHtml, styleAttr } from "@/library/server/export/frame-html";

const frame = {
  id: "f1",
  name: "Ad <one>",
  orderIndex: "a0",
  type: "frame",
  parentId: null,
  left: 500,
  top: 500,
  width: 400,
  height: 300,
  scaleX: 1,
  scaleY: 1,
  angle: 0,
  visible: true,
  locked: false,
  makeType: "ad",
  presetId: "custom",
  background: null,
  makeId: null,
  page: 0,
} as FrameNode;
const placed = { orderIndex: "a1", parentId: "f1", scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, left: 500, top: 500, width: 100, height: 50 };
const text = (over: Partial<TextNode> = {}): TextNode =>
  ({
    ...placed,
    id: "t1",
    name: "t",
    type: "text",
    text: "<script>alert(1)</script> & \"q\"",
    fontFamily: "Neue Haas",
    fontItemId: null,
    fontSize: 32,
    fontWeight: 600,
    fontStyle: "normal",
    lineHeight: 1.2,
    letterSpacing: 0,
    color: "#111111",
    align: "left",
    ...over,
  }) as TextNode;
const layer = (over: Partial<LayerNode> = {}): LayerNode =>
  ({
    ...placed,
    id: "l1",
    name: "l",
    type: "layer",
    itemId: "it_1",
    itemKind: "image",
    part: null,
    media: { root: "library", path: "a b/c.png" },
    mediaKind: "image",
    fit: "cover",
    role: "background",
    ...over,
  }) as LayerNode;
const font = {
  kind: "font-family",
  payload: {
    axes: [{ tag: "wght", min: 100, max: 900, default: 400 }],
    files: [
      { label: "Variable", media: { root: "library", path: "fonts/x.ttf" }, style: "normal", format: "ttf", variable: true },
      { label: "Bold Italic", media: { root: "library", path: "fonts/y\").woff2" }, style: "italic", format: "woff2", variable: false },
    ],
  },
} as unknown as FontFamilyItem;

const page = (children: NativeNode[], fonts = new Map<string, FontFamilyItem>(), posterOf?: (l: LayerNode) => null | { root: "library"; path: string }) =>
  frameHtml({ frame, children, fonts, posterOf });

describe("frameHtml", () => {
  it.skipIf(!resolveChromium())("knocks out the Inter ff crossings but retains the outer stroke", async () => {
    const { chromium } = createRequire(new URL("../../../../../packages/maker/package.json", import.meta.url))("playwright-core");
    const browser = await chromium.launch({ executablePath: resolveChromium(), env: chromiumEnv(), chromiumSandbox: true });
    try {
      const view = await browser.newPage({ viewport: { width: 576, height: 220 } });
      const font = readFileSync(new URL("../../../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2", import.meta.url));
      const html = frameHtml({
        frame: { ...frame, width: 576, height: 220, background: "#202020" },
        children: [text({ text: "off", fontFamily: "Inter Variable", fontSize: 132, fontWeight: 700, align: "center",
          width: 256, height: 158, left: 628, top: 491, stroke: "#ff6600", strokeWidth: 1, noFill: true })],
        fonts: new Map(),
      });
      await view.setContent(html.replaceAll(/\/export\/font\/inter-[^"]+/g, "data:font/woff2;base64," + font.toString("base64")));
      await view.evaluate(() => document.fonts.ready);
      const png = await view.screenshot();
      const [stem, bar, edge] = await view.evaluate(async (src: string) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.canvas.width = image.width;
        ctx.drawImage(image, 0, 0);
        const red = (x: number, y: number, w: number, h: number) =>
          Math.max(...ctx.getImageData(x, y, w, h).data.filter((_, i) => i % 4 === 0));
        return [red(425, 72, 10, 24), red(413, 81, 82, 6), red(413, 75, 82, 4)];
      }, "data:image/png;base64," + png.toString("base64"));
      expect({ stem, bar }).toEqual({ stem: 32, bar: 32 });
      expect(edge).toBeGreaterThan(120);
    } finally {
      await browser.close();
    }
  });

  it("serializes the text stroke and hollow fill in frame HTML", () => {
    const html = page([text({ stroke: "#ff6600", strokeWidth: 1, noFill: true })]);
    expect(html).toContain("-webkit-text-stroke:2px white");
    expect(html).toContain("paint-order:stroke fill");
    expect(html).toContain("%23ff6600");
    expect(page([text({ stroke: "#ff6600", strokeWidth: 1 })])).toContain("-webkit-text-stroke:1px #ff6600");
    expect(page([text()])).not.toContain("-webkit-text-stroke");
  });

  it("escapes text and the title, carries no script, and sizes the frame", () => {
    const html = page([text()]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot;");
    expect(html).toContain("<title>Ad &lt;one&gt;</title>");
    expect(html).toContain("width:400px;height:300px");
    expect(html).toMatch(/html,body\{[^}]*background:#ffffff/);
  });

  it("draws nodes through the shared nodeCss (frame-local px)", () => {
    const html = page([text({ left: 250, top: 200 })]);
    // node centre (250,200) of a 100x50 box inside a frame whose top-left is (300,350): left -100, top -175
    expect(html).toContain("left:-100px;top:-175px;width:100px;height:50px");
    expect(html).toContain("font-weight:600");
    expect(html).toContain("&quot;Neue Haas&quot;, &quot;Inter Variable&quot;");
  });

  it("puts image layers in an <img> with the fit and encoded library URL", () => {
    const html = page([layer()]);
    expect(html).toContain('src="/media/library/a%20b/c.png"');
    expect(html).toContain("object-fit:cover");
  });

  it("uses a video's poster when there is one, else a muted <video>", () => {
    const vid = layer({ mediaKind: "video", media: { root: "library", path: "v.mp4" } });
    expect(page([vid], undefined, () => ({ root: "library", path: "p.jpg" }))).toContain('src="/media/library/p.jpg"');
    const html = page([vid]);
    expect(html).toContain("<video muted");
    expect(html).toContain('src="/media/library/v.mp4#t=0.1"');
  });

  it("adds @font-face for library fonts under a unique stash-font family, not the name the text asks for", () => {
    const html = page([text({ fontItemId: "font_1", fontFamily: "Grotesk <x>" })], new Map([["font_1", font]]));
    expect(familyOf("Grotesk <x>")).toBe("Grotesk x");
    expect(html).toContain('@font-face{font-family:"stash-font-font_1";src:url("/media/library/fonts/x.ttf") format("truetype");font-weight:100 900');
    expect(html).toContain("font-weight:700;font-style:italic");
    expect(html).toContain("/export/font/inter-latin.woff2");
  });

  it("keeps two library fonts with one family name apart, and never redefines Inter Variable (audit 2026-12-09 #134)", () => {
    const html = page(
      [text({ id: "t1", fontItemId: "font_1", fontFamily: "Inter Variable" }), text({ id: "t2", fontItemId: "font_2", fontFamily: "Inter Variable" })],
      new Map([["font_1", font], ["font_2", font]]),
    );
    expect(html).toContain('font-family:"stash-font-font_1"');
    expect(html).toContain('font-family:"stash-font-font_2"');
    const inter = html.match(/@font-face\{font-family:"Inter Variable";src:url\("[^"]+"/g) ?? [];
    expect(inter.length).toBeGreaterThan(0);
    expect(inter.every((r) => r.includes("/export/font/"))).toBe(true);
    expect(html.match(/@font-face\{font-family:"Inter Variable"/g)).toHaveLength(inter.length);
  });

  it("keeps CSS values from breaking out of the attribute or the url()", () => {
    expect(styleAttr({ color: "red;}</style><script>", opacity: 0.5, left: 3 })).toBe("color:red/stylescript;opacity:0.5;left:3px");
    expect(cssUrl('a").b')).not.toMatch(/["()]/);
    expect(fontFaceRules("F", font)).not.toContain('y").woff2');
  });

  it("frame background wins, and the CSP blocks scripts and remote fetches", () => {
    expect(frameHtml({ frame: { ...frame, background: "#123abc" }, children: [], fonts: new Map() })).toContain("background:#123abc");
    expect(FRAME_PAGE_CSP).toContain("default-src 'none'");
    expect(FRAME_PAGE_CSP).not.toContain("script-src");
  });
});

describe("frameHtml at a time t (W3-0, motion)", () => {
  const animated = text({
    angle: 15,
    opacity: 0.8,
    anim: [
      { prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "linear" },
      { prop: "y", t: 0, dur: 1, from: 40, to: 0, ease: "linear" },
    ],
  } as Partial<TextNode>);
  const styleOf = (html: string, attr: string) => /style="([^"]*)"/.exec(html.slice(html.indexOf(attr)))![1]!.replace(/&quot;/g, '"');

  it("puts the pose on a wrapper at ?t=0.5 while the inner node keeps its own rotate and opacity", () => {
    const html = frameHtml({ frame, children: [animated], fonts: new Map(), t: 0.5 });
    const wrapper = styleOf(html, 'data-pose="t1"');
    expect(wrapper).toContain("position:absolute;left:150px;top:125px;width:100px;height:50px");
    expect(wrapper).toContain("translate:0px 20px;scale:1;rotate:0deg;opacity:0.5");
    const inner = styleOf(html, 'data-node="t1"');
    expect(inner).toContain("opacity:0.8;transform:rotate(15deg)");
    expect(inner).toMatch(/^position:absolute;/);
    expect(inner).toContain("inset:0;width:100%;height:100%");
    expect(inner).not.toMatch(/left:|top:/);
  });

  it("clamps an overshooting opacity and leaves a page with no t, or no anim, as the still frame", () => {
    const pop = text({ anim: [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 1, ease: "backOut" }] } as Partial<TextNode>);
    expect(styleOf(frameHtml({ frame, children: [pop], fonts: new Map(), t: 0.7 }), 'data-pose="t1"')).toContain("opacity:1");
    const still = frameHtml({ frame, children: [animated, layer()], fonts: new Map() });
    expect(still).not.toContain("data-pose");
    expect(frameHtml({ frame, children: [text(), layer()], fonts: new Map(), t: 0.5 })).toBe(frameHtml({ frame, children: [text(), layer()], fonts: new Map() }));
  });
});
