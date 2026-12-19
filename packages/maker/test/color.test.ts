import { describe, expect, it } from "vitest";
import { contrast, hexToOklch, oklchCss, oklchToHex, parseHex, passesAA, readableOn } from "../src/color";

describe("color", () => {
  it("parses hex, checks WCAG contrast, and round-trips OKLCH", () => {
    expect([parseHex("#fff"), parseHex("2f2f2f"), parseHex("#2f2f2f80")]).toEqual([{ r: 255, g: 255, b: 255 }, { r: 47, g: 47, b: 47 }, { r: 47, g: 47, b: 47 }]);
    expect(() => parseHex("red")).toThrow();
    expect(oklchCss("#2f2f2f80")).toBe(oklchCss("#2f2f2f"));
    expect(contrast("#000", "#fff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect([passesAA("#767676", "#ffffff"), readableOn("#000000"), readableOn("#ffff00")]).toEqual([true, "#fdfdfd", "#000000"]);
    for (const hex of ["#000000", "#ffffff", "#ff0000", "#2f2f2f", "#3366cc", "#e2725b"]) expect(oklchToHex(hexToOklch(hex))).toBe(hex);
    expect(hexToOklch("#ffffff").l).toBeCloseTo(1, 3);
    expect(oklchCss("#ff0000")).toMatch(/^oklch\(62\.8% 0\.25\d 29\.\d\)$/);
  });
});
