import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { planSiteFonts, type SiteFontSource } from "../src/site/build";
import { prepareTargetFonts, targetFontPlan } from "../src/site/target-fonts";

const dir = mkdtempSync(join(tmpdir(), "target-fonts-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, weight: string, variable = false, style: "normal" | "italic" = "normal") => {
  const path = join(dir, `${name}.woff2`); writeFileSync(path, name);
  return { file: path, format: "woff2" as const, style, variable, weight };
};
const face = (weight: string, src = "media/gone.woff2") => ({ family: "Grot", src, format: "woff2" as const, style: "normal" as const, weight });
const restore = (weight: string, files: SiteFontSource["files"], src?: string) => {
  const bound = { families: ["Grot"], faces: [face(weight, src)], defaultFamily: "Inter Variable", itemIds: ["grot"] };
  return prepareTargetFonts(targetFontPlan(["grot"], ["grot"], bound, dir), [{ itemId: "grot", family: "Grot", files }], { mediaDir: dir, defaultFont: null });
};

it("ships each file under its real weight, regular first", () => {
  const files = [file("black", "900"), file("bold", "700"), file("regular", "400")];
  const plan = planSiteFonts({ fonts: [{ itemId: "grot", family: "Grot", files }], defaultFont: null, mediaDir: dir });
  expect(plan.fonts.faces.map((f) => f.weight)).toEqual(["400", "700", "900"]);
});

it("still restores a lost face of a site built when every variable file was called 100 900", () => {
  const out = restore("100 900", [file("var", "300 700", true)]);
  expect(out.fonts.faces.map((f) => f.weight)).toEqual(["100 900"]);
  expect([...out.copies.values()]).toEqual([join(dir, "var.woff2")]);
});

it("restores the face with the same real weight, not a neighbour", () => {
  const out = restore("400", [file("bold", "700"), file("regular", "400")]);
  expect([...out.copies.values()]).toEqual([join(dir, "regular.woff2")]);
});

it("knows an old mislabelled face by its stored name, and never lets a neighbouring weight stand in", () => {
  const bold = file("only-bold", "700");
  const src = planSiteFonts({ fonts: [{ itemId: "grot", family: "Grot", files: [bold] }], defaultFont: null, mediaDir: dir }).fonts.faces[0]!.src;
  expect([...restore("400", [bold], src).copies.values()]).toEqual([bold.file]);
  expect(() => restore("400", [bold])).toThrow(/cannot be replaced reliably/);
});

it("looks past the four files a new site would ship when it restores one", () => {
  const files = ["900", "400", "500", "700", "300"].map((w) => file(`w${w}`, w));
  expect([...restore("300", files).copies.values()]).toEqual([join(dir, "w300.woff2")]);
});
