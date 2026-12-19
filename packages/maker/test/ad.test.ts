import { NodePlanListSchema, type BrandKitSpec } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { AD_DEFAULT_COLORS, adColors, buildAdSpec, composeAd, defaultTemplate, fitText, lineCount } from "../src/ad";
import { deriveBrandKit, type BrandSource } from "../src/brand";
import { contrast } from "../src/color";

const img = (id: string, o: Partial<BrandSource> = {}): BrandSource => ({
  id, kind: "image", title: id, tags: [], colors: [], typefaces: [], packetType: null,
  cover: { media: { root: "library", path: `${id}.jpg` }, width: 1200, height: 800 }, ...o,
});
const PRESETS = [[1080, 1080], [1080, 1350], [1080, 1920], [1920, 1080], [1200, 628], [728, 90], [300, 250], [160, 600]] as const;

describe("ad fit, colors & buildAdSpec", () => {
  it("wraps/shrinks text, derives readable ad colors, credits drawn items and handles fallbacks", () => {
    expect([lineCount("one two three", 10, 1000), lineCount("one two three", 100, 300)]).toEqual([1, 3]);
    const f = fitText("A long headline that needs to wrap a few times", { width: 400, height: 200 }, 120, 10, 1.1);
    expect(f.lines * f.size * 1.1).toBeLessThanOrEqual(200);
    expect(f.size).toBeGreaterThan(10);

    const brand = deriveBrandKit({ name: "B", sources: [img("a", { typefaces: ["Geist"] })], palette: ["#F4F1EA", "#151515", "#FF5A1F"] }).spec;
    const c = adColors({ brand });
    expect(c.background).toBe("#f4f1ea");
    expect(contrast(c.text, c.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onAccent, c.accent)).toBeGreaterThanOrEqual(4.5);
    expect(adColors({ palette: ["#000000", "#FFFFFF", "#00AAFF"] }).accent).toBe("#00aaff");
    expect(adColors({})).toEqual(AD_DEFAULT_COLORS);

    const cap = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", components: ["a", "b", "c", "d", "e", "f"].map((n) => img(n)) });
    expect([cap.spec.components.length, cap.madeFrom.filter((m) => m.role === "component").length]).toEqual([4, 4]);
    expect(cap.notes.join(" ")).toMatch(/2 were left out/);

    const makeId = `m_${"a".repeat(32)}`;
    const withFont = { ...brand, typefaces: [{ role: "display" as const, family: "Brand Sans", fontItemId: "it_font" }] } as BrandKitSpec;
    expect(buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", brand: { makeId, spec: withFont } }).madeFrom).toContainEqual({ itemId: "it_font", part: null, role: "font" });
    const inherited = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", brand: { makeId, spec: brand } });
    expect([inherited.spec.font.family, inherited.spec.brandMakeId]).toEqual(["Geist", makeId]);

    const full = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hello", background: img("bg"), components: [img("logo")], palette: { itemId: "pal", colors: ["#000000", "#ffffff"] } });
    expect([full.spec.templateId, defaultTemplate(true, { width: 1200, height: 628 }), defaultTemplate(false, { width: 1080, height: 1080 })]).toEqual(["overlay", "split", "poster"]);
    expect(full.madeFrom).toEqual([{ itemId: "bg", part: null, role: "background" }, { itemId: "logo", part: null, role: "component" }, { itemId: "pal", part: null, role: "palette" }]);

    const remote = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", templateId: "inset", background: img("r", { cover: { media: { root: "remote", url: "https://x.test/a.jpg" }, width: 1, height: 1 } }) });
    expect([remote.spec.templateId, remote.spec.background, remote.notes.length]).toEqual(["poster", null, 2]);

    const smallPal = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", palette: { itemId: "pal1", colors: ["#ff0000"] } });
    expect(smallPal.spec.colors).toEqual(AD_DEFAULT_COLORS);
    expect(smallPal.madeFrom).not.toContainEqual(expect.objectContaining({ itemId: "pal1" }));
  });
});

describe("composeAd", () => {
  it.each((["overlay", "split", "poster", "inset"] as const).flatMap((t) => PRESETS.map(([width, height]) => [t, width, height] as const)))(
    "%s fits %ix%i",
    (templateId, width, height) => {
      const frame = { width, height };
      const { spec } = buildAdSpec({ frame, templateId, headline: "Spring collection, made to last", subline: "Recycled wool, cut in Porto. Free returns.", cta: "Shop now", background: img("bg"), components: [img("logo")] });
      const { plan, background } = composeAd(spec, frame);
      expect([background, NodePlanListSchema.parse(plan).length, new Set(plan.map((n) => n.slot)).size]).toEqual([spec.colors.background, plan.length, plan.length]);
      for (const n of plan) { expect(n.x).toBeGreaterThanOrEqual(0); expect(n.y).toBeGreaterThanOrEqual(0); expect(n.x + n.width).toBeLessThanOrEqual(width + 0.5); expect(n.y + n.height).toBeLessThanOrEqual(height + 0.5); }
      expect([plan.find((n) => n.slot === "ad.headline")!.type, plan.some((n) => n.slot === "ad.cta"), plan.some((n) => n.type === "layer" && n.pickRole === "background")]).toEqual(["text", true, templateId !== "poster"]);
    },
  );
  it("poster has no background layer", () => {
    const { spec } = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Type only" });
    expect(composeAd(spec, { width: 1080, height: 1080 }).plan.some((n) => n.type === "layer")).toBe(false);
  });
});
