/** Shared node drawing (canvas and export page use the same function). */
import { LOCAL, addLayer, addShape, addText, createCanvasDoc, createFrame, frameChildren, getFrame } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { cssFamily, fontFaceRules, frameLocalBox, layerMediaCss, nodeCss, posedNodeCss, textFontStack } from "@/maker/node-css";

describe("nodeCss", () => {
  const doc = createCanvasDoc();
  const f = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 5000, y: -300 }, LOCAL);
  addText(doc, { frameId: f, x: 40, y: 60, width: 500, height: 120, text: "Spring" }, LOCAL);
  addShape(doc, { frameId: f, x: 0, y: 0, width: 1080, height: 1350, shape: "ellipse" }, LOCAL);
  addLayer(doc, { frameId: f, x: 10, y: 20, width: 300, height: 200, itemId: "i1", itemKind: "image", media: { root: "library", path: "p/a.png" }, mediaKind: "image" }, LOCAL);
  const frame = getFrame(doc, f)!;
  const kids = frameChildren(doc, f);

  it("draws a text stroke with optional fill only for a colour and positive width", () => {
    const text = kids.find((k) => k.type === "text")!;
    const outlined = { ...text, stroke: "#ff6600", strokeWidth: 1 };
    expect(nodeCss(frame, outlined).css).toMatchObject({ WebkitTextStroke: "1px #ff6600", color: text.color });
    const hollow = { ...outlined, noFill: true };
    const expected = { WebkitTextStroke: "2px white", paintOrder: "stroke fill", filter: expect.stringContaining("%23ff6600") };
    expect(nodeCss(frame, { ...hollow, strokeWidth: 0.01 }).css).toMatchObject(expected);
    expect(nodeCss(frame, hollow).css).toMatchObject(expected);
    expect(posedNodeCss(frame, hollow, 1).inner).toMatchObject(expected);
    for (const n of [text, { ...hollow, stroke: null }, { ...hollow, strokeWidth: 0 }, { ...text, stroke: "#ff6600" }]) {
      const { css } = nodeCss(frame, n);
      expect(css).not.toHaveProperty("WebkitTextStroke");
      expect(css.color).toBe(text.color);
    }
  });

  it("maps world-centre children back to frame-local top-left px", () => {
    const text = kids.find((k) => k.type === "text")!;
    expect(frameLocalBox(frame, text)).toEqual({ left: 40, top: 60, width: 500, height: 120 });
    const { css } = nodeCss(frame, text);
    // No fill is white, so default text is near-black (3z BLOCK 1).
    expect(css).toMatchObject({ left: "40px", top: "60px", fontSize: "48px", color: "#0e0e0e" });
  });

  it("draws shapes and layers", () => {
    expect(nodeCss(frame, kids.find((k) => k.type === "shape")!).css.borderRadius).toBe("50%");
    expect(nodeCss(frame, kids.find((k) => k.type === "layer")!).box).toEqual({ left: 10, top: 20, width: 300, height: 200 });
  });

  it("keeps untrusted font names inert", () => {
    expect(cssFamily('Evil"; } body { display:none')).toBe('"Evil  body  displaynone", "Inter Variable", system-ui, sans-serif');
  });
});

describe("node-css additions (Maker-A)", () => {
  it("puts a library font first in a text node's stack", () => {
    expect(textFontStack({ fontFamily: "Söhne", fontItemId: "font/a b" })).toBe('"stash-font-font_a_b", "Söhne", "Inter Variable", system-ui, sans-serif');
    expect(textFontStack({ fontFamily: "Inter Variable", fontItemId: null })).toBe(cssFamily("Inter Variable"));
  });

  it("writes @font-face rules only for local URLs, stash families and numeric weights", () => {
    const ok = { itemId: "a", family: "stash-font-a", url: "/media/library/f/a.woff2", weight: "100 900", style: "normal" as const };
    const css = fontFaceRules([
      ok,
      { ...ok, url: "https://evil.test/a.woff2" },
      { ...ok, family: "x}body{display:none" },
      { ...ok, weight: "bold;}" },
      { ...ok, url: '/media/library/f/a".woff2', style: "italic" },
    ]);
    const rules = css.split("\n");
    expect(rules).toHaveLength(2);
    expect(rules[0]).toBe('@font-face{font-family:"stash-font-a";src:url("/media/library/f/a.woff2") format("woff2");font-weight:100 900;font-style:normal;font-display:swap;}');
    expect(rules[1]).toContain("a%22.woff2");
    expect(rules[1]).toContain("font-style:italic");
  });

  it("draws a line as a centred stroke and fills a layer's media", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    addShape(doc, { frameId: f, shape: "line", width: 400, height: 40, style: { stroke: "#ff0000", strokeWidth: 6 } }, LOCAL);
    const line = frameChildren(doc, f)[0]!;
    const { css, box } = nodeCss(getFrame(doc, f)!, line);
    expect(css.background).toBe("linear-gradient(#ff0000, #ff0000) center / 100% 6px no-repeat");
    expect(box.height).toBe(40);
    expect(layerMediaCss({ fit: "contain" })).toMatchObject({ width: "100%", height: "100%", objectFit: "contain" });
  });
});
