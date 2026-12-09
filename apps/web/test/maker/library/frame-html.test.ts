// @vitest-environment node
/** The export page HTML: escaping, CSP, the shared node drawing, fonts and video stills. */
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
