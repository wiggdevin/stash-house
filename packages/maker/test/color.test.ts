import { describe, expect, it } from "vitest";
import { contrast, hexToOklch, oklchCss, oklchToHex, parseHex, passesAA, readableOn } from "../src/color";

describe("color", () => {
  it("parses short and long hex and refuses junk", () => {
    expect(parseHex("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseHex("2f2f2f")).toEqual({ r: 47, g: 47, b: 47 });
    expect(() => parseHex("red")).toThrow();
    // #RRGGBBAA (HexSchema allows it): alpha is ignored, so a token export of such a swatch cannot throw (audit #97).
    expect(parseHex("#2f2f2f80")).toEqual({ r: 47, g: 47, b: 47 });
    expect(oklchCss("#2f2f2f80")).toBe(oklchCss("#2f2f2f"));
  });
  it("matches WCAG contrast reference values", () => {
    expect(contrast("#000", "#fff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect(passesAA("#767676", "#ffffff")).toBe(true);
    expect(readableOn("#000000")).toBe("#fdfdfd");
    expect(readableOn("#ffff00")).toBe("#000000");
  });
  it("round-trips sRGB through OKLCH", () => {
    for (const hex of ["#000000", "#ffffff", "#ff0000", "#2f2f2f", "#3366cc", "#e2725b"]) expect(oklchToHex(hexToOklch(hex))).toBe(hex);
    expect(hexToOklch("#ffffff").l).toBeCloseTo(1, 3);
    expect(oklchCss("#ff0000")).toMatch(/^oklch\(62\.8% 0\.25\d 29\.\d\)$/);
  });
});
