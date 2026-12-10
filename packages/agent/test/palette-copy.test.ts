/** S4a-2 check 20: the palette copy helper (decision 8, W5). Bench references A, B and C (scripts/site-bench/run.mjs). */
import { describe, expect, it } from "vitest";
import { normalHex, paletteCopies, paletteCopyWarnings } from "../src/maker/palette-copy";

const A = ["#FF6F59", "#254441", "#F2E8CF"];
const B = ["#C6F432", "#111111", "#F5F5F5"];
const ref = (id: string, colors: string[], kind = "image") => ({ id, kind, colors });
const shift = (hex: string, d: number) => `#${(parseInt(hex.slice(1, 3), 16) - d).toString(16).padStart(2, "0")}${hex.slice(3)}`;

describe("S4a-2 check 20: paletteCopies", () => {
  it("A's three colours copied into the final theme: one warning naming all three, 'closely matches'", () => {
    const w = paletteCopyWarnings(["#ffffff", ...A, "#000000"], [ref("it_a", A)]);
    expect(w).toEqual(["palette closely matches reference it_a (#ff6f59, #254441, #f2e8cf); derive it unless the person asked for the exact colours"]);
  });

  it("A's colours as #rgb short forms or #rrggbbff give the same warning", () => {
    expect(normalHex("#abc")).toBe("#aabbcc");
    expect(normalHex("#FF6F59ff")).toBe("#ff6f59");
    const short = ["#f65", "#244", "#fec"]; // within 16 of each A colour
    expect(paletteCopies(short, A)).toEqual(["#ff6f59", "#254441", "#f2e8cf"]);
    expect(paletteCopies(A.map((c) => `${c}FF`), A)).toEqual(["#ff6f59", "#254441", "#f2e8cf"]);
    expect(paletteCopies(A, A.map((c) => `${c}ff`))).toEqual(["#ff6f59", "#254441", "#f2e8cf"]);
  });

  it("A's colours with alpha 80 are left out: no warning", () => {
    expect(normalHex("#FF6F5980")).toBeNull();
    expect(paletteCopies(A.map((c) => `${c}80`), A)).toEqual([]);
    expect(paletteCopyWarnings(A, [ref("it_a", A.map((c) => `${c}80`))])).toEqual([]);
  });

  it("B's #111111 and #F5F5F5 alone: no warning (near-neutrals never count)", () => {
    expect(paletteCopyWarnings(["#111111", "#F5F5F5"], [ref("it_b", B)])).toEqual([]);
    // C's #DAD7CD is a near-neutral too.
    expect(paletteCopies(["#DAD7CD", "#111111"], ["#DAD7CD", "#111111"])).toEqual([]);
  });

  it("a palette, brand-guideline or design-kit reference: no warning", () => {
    for (const kind of ["palette", "brand-guideline", "design-kit"]) expect(paletteCopyWarnings(A, [ref("it_p", A, kind)])).toEqual([]);
    expect(paletteCopyWarnings(A, [ref("it_a", A, "link")])).toHaveLength(1);
  });

  it("moved by 17 in one channel: no warning; moved by 16: a warning", () => {
    expect(paletteCopies(A.map((c) => shift(c, 17)), A)).toEqual([]);
    expect(paletteCopies(A.map((c) => shift(c, 16)), A)).toEqual(["#ff6f59", "#254441", "#f2e8cf"]);
  });

  it("one chromatic match is not a copy; the input list is not the final theme", () => {
    expect(paletteCopies(["#FF6F59", "#000000"], A)).toEqual([]);
    // The site side is what the caller passes as the final theme: a dropped input colour is simply not in it.
    expect(paletteCopies(["#ff6f59"], A)).toEqual([]);
  });

  it("fix W4: near-neutral site colours never match, at the spread boundary", () => {
    expect(paletteCopies(["#808080", "#999999"], ["#907070", "#a98989"])).toEqual([]);
    // Spread 24 on the site side is neutral; spread 25 is chromatic.
    expect(paletteCopies(["#887070", "#a18989"], ["#907070", "#a98989"])).toEqual([]);
    expect(paletteCopies(["#897070", "#a28989"], ["#907070", "#a98989"])).toEqual(["#907070", "#a98989"]);
  });

  it("fix W4: one site colour may match two reference colours (the brief counts reference colours, not pairs)", () => {
    expect(paletteCopies(["#A04040"], ["#A03030", "#A05050"])).toEqual(["#a03030", "#a05050"]);
  });
});
