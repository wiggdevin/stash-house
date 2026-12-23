// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync("src/app/globals.css", "utf8");
function variables(selector: string) {
  const block = css.split(`${selector} {`)[1]?.split("}")[0];
  if (!block) throw new Error(selector);
  return Object.fromEntries([...block.matchAll(/--([\w-]+): ([^;]+);/g)].map(m => [m[1], m[2]]));
}
const base = variables(":root");
const composite = (fg: number[], opacity: number, bg: number[]) => fg.map((v, i) => v * opacity + (bg[i] ?? 0) * (1 - opacity));
function luminance(rgb: number[]) {
  return rgb.map(n => n / 255).reduce((sum, x, i) =>
    sum + ([0.2126, 0.7152, 0.0722][i] ?? 0) * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4), 0);
}

it("keeps the two dark ramps identical", () => {
  const theme = variables("@theme static");
  for (const token of ["base-page-dark", "base-gray-950", "base-gray-900", "base-gray-800", "base-gray-700"])
    expect(theme[token]).toBe(base[token]);
});

for (const theme of ["dark", "light"]) it(`${theme} text clears 4.5 on its surfaces`, () => {
  const tokens = { ...base, ...variables(`.theme-${theme}`) };
  function rgb(name: string): number[] {
    const value = tokens[name];
    if (!value) throw new Error(name);
    return value.startsWith("var(") ? rgb(value.slice(6, -1)) : value.split(" ").map(Number);
  }
  const page = rgb("page"), surface = rgb("gray-950"), raised = rgb("gray-900");
  const glass = composite(surface, 0.6, page), pill = composite(raised, 0.6, page);
  const hover = composite(rgb("white"), 0.1, glass);
  const ratios: Record<string, number> = {};
  function check(name: string, ink: string, ...backgrounds: number[][]) {
    const a = luminance(rgb(ink)) + 0.05;
    const min = Math.min(...backgrounds.map(bg => {
      const b = luminance(bg) + 0.05;
      return Math.max(a / b, b / a);
    }));
    expect(min, name).toBeGreaterThanOrEqual(4.5);
    ratios[name] = Number(min.toFixed(2));
  }
  for (const ink of ["foreground", "muted-foreground", "destructive"]) {
    check(ink, ink, page, surface, raised, rgb("gray-800"), glass, pill);
    check(`${ink} on raised`, ink, raised);
  }
  check("header", "muted-foreground", glass, surface, raised, rgb("field"));
  check("danger at rest", "destructive", ...[page, surface, raised, rgb("gray-800"), rgb("field"), glass, pill]
    .map(bg => composite(rgb("destructive"), 0.12, bg)));
  check("row", "gray-300", glass, hover, composite(rgb("white"), 0.1, surface));
  const fill = parseFloat(variables(".search-suggestions")["glass-fill"]!) / 100;
  for (const shade of [0, 255]) {
    const panel = composite(surface, fill, [shade, shade, shade]);
    check(`suggestions over ${shade}`, "gray-300", panel, composite(rgb("white"), 0.1, panel));
    check(`recents header over ${shade}`, "muted-foreground", panel);
  }
  check("danger button", "black", rgb("destructive"));
  check("primary", "black", rgb("white"), rgb("gray-200"));
  check("pressed", "base-white", rgb("base-gray-700"));
  check("secondary", "white", rgb("gray-800"), rgb("gray-700"));
  console.info(theme, ratios);
});
