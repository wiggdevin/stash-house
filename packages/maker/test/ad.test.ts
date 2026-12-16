import { NodePlanListSchema, type BrandKitSpec } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { AD_MODULE_BUILT, AD_DEFAULT_COLORS, adColors, buildAdSpec, composeAd, defaultTemplate, fitText, lineCount } from "../src/ad";
import { deriveBrandKit, type BrandSource } from "../src/brand";
import { contrast } from "../src/color";

const img = (id: string, o: Partial<BrandSource> = {}): BrandSource => ({
  id, kind: "image", title: id, tags: [], colors: [], typefaces: [], packetType: null,
  cover: { media: { root: "library", path: `${id}.jpg` }, width: 1200, height: 800 }, ...o,
});
const PRESETS = [
  { width: 1080, height: 1080 },
  { width: 1080, height: 1350 },
  { width: 1080, height: 1920 },
  { width: 1920, height: 1080 },
  { width: 1200, height: 628 },
  { width: 728, height: 90 },
  { width: 300, height: 250 },
  { width: 160, height: 600 },
];

describe("fit", () => {
  it("wraps by words and shrinks to fit", () => {
    expect(lineCount("one two three", 10, 1000)).toBe(1);
    expect(lineCount("one two three", 100, 300)).toBe(3);
    const f = fitText("A long headline that needs to wrap a few times", { width: 400, height: 200 }, 120, 10, 1.1);
    expect(f.lines * f.size * 1.1).toBeLessThanOrEqual(200);
    expect(f.size).toBeGreaterThan(10);
  });
});

describe("colors", () => {
  it("takes brand roles and keeps text readable", () => {
    const brand = deriveBrandKit({ name: "B", sources: [], palette: ["#F4F1EA", "#151515", "#FF5A1F"] }).spec;
    const c = adColors({ brand });
    expect(c.background).toBe("#f4f1ea");
    expect(contrast(c.text, c.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.onAccent, c.accent)).toBeGreaterThanOrEqual(4.5);
  });
  it("uses a palette or the default", () => {
    expect(adColors({ palette: ["#000000", "#FFFFFF", "#00AAFF"] }).accent).toBe("#00aaff");
    expect(adColors({})).toEqual(AD_DEFAULT_COLORS);
  });
});

describe("buildAdSpec (audit 2026-12-09 #98, #171)", () => {
  it("credits only the components it draws", () => {
    const r = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", components: ["a", "b", "c", "d", "e", "f"].map((n) => img(n)) });
    expect(r.spec.components).toHaveLength(4);
    expect(r.madeFrom.filter((m) => m.role === "component")).toHaveLength(4);
    expect(r.notes.join(" ")).toMatch(/2 were left out/);
  });
  it("credits the brand kit's display font when the ad inherits it", () => {
    const brand = deriveBrandKit({ name: "B", sources: [], palette: ["#F4F1EA", "#151515"] }).spec;
    const withFont = { ...brand, typefaces: [{ role: "display" as const, family: "Brand Sans", fontItemId: "it_font" }] } as BrandKitSpec;
    const r = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", brand: { makeId: `m_${"a".repeat(32)}`, spec: withFont } });
    expect(r.madeFrom).toContainEqual({ itemId: "it_font", part: null, role: "font" });
  });
});

describe("buildAdSpec", () => {
  it("picks a template by media and shape and records provenance", () => {
    const r = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hello", background: img("bg"), components: [img("logo")], palette: { itemId: "pal", colors: ["#000000", "#ffffff"] } });
    expect(r.spec.templateId).toBe("overlay");
    expect(r.madeFrom).toEqual([
      { itemId: "bg", part: null, role: "background" },
      { itemId: "logo", part: null, role: "component" },
      { itemId: "pal", part: null, role: "palette" },
    ]);
    expect(defaultTemplate(true, { width: 1200, height: 628 })).toBe("split");
    expect(defaultTemplate(false, { width: 1080, height: 1080 })).toBe("poster");
  });
  it("falls back to poster without local media and notes it", () => {
    const r = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", templateId: "inset", background: img("r", { cover: { media: { root: "remote", url: "https://x.test/a.jpg" }, width: 1, height: 1 } }) });
    expect(r.spec.templateId).toBe("poster");
    expect(r.spec.background).toBeNull();
    expect(r.notes.length).toBe(2);
  });
  it("takes the brand kit's display face and make id", () => {
    const brand: BrandKitSpec = deriveBrandKit({ name: "B", sources: [img("a", { typefaces: ["Geist"] })] }).spec;
    const r = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", brand: { makeId: `m_${"a".repeat(32)}`, spec: brand } });
    expect(r.spec.font.family).toBe("Geist");
    expect(r.spec.brandMakeId).toBe(`m_${"a".repeat(32)}`);
  });
});

describe("composeAd", () => {
  for (const templateId of ["overlay", "split", "poster", "inset"] as const) {
    for (const frame of PRESETS) {
      it(`${templateId} fits ${frame.width}x${frame.height}`, () => {
        const { spec } = buildAdSpec({ frame, templateId, headline: "Spring collection, made to last", subline: "Recycled wool, cut in Porto. Free returns.", cta: "Shop now", background: img("bg"), components: [img("logo")] });
        const { plan, background } = composeAd(spec, frame);
        expect(background).toBe(spec.colors.background);
        expect(NodePlanListSchema.parse(plan)).toHaveLength(plan.length);
        expect(new Set(plan.map((n) => n.slot)).size).toBe(plan.length);
        for (const n of plan) {
          expect(n.x).toBeGreaterThanOrEqual(0);
          expect(n.y).toBeGreaterThanOrEqual(0);
          expect(n.x + n.width).toBeLessThanOrEqual(frame.width + 0.5);
          expect(n.y + n.height).toBeLessThanOrEqual(frame.height + 0.5);
        }
        const head = plan.find((n) => n.slot === "ad.headline")!;
        expect(head.type).toBe("text");
        expect(plan.some((n) => n.slot === "ad.cta")).toBe(true);
        expect(plan.some((n) => n.type === "layer" && n.pickRole === "background")).toBe(templateId !== "poster");
      });
    }
  }
  it("poster has no background layer", () => {
    const { spec } = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Type only" });
    const { plan } = composeAd(spec, { width: 1080, height: 1080 });
    expect(plan.some((n) => n.type === "layer")).toBe(false);
  });
  it("is built", () => expect(AD_MODULE_BUILT).toBe(true));
});

describe("audit 2026-12-15 wave 3 (maker-rest)", () => {
  it("does not credit a palette too small to colour the ad (neon-pkg-maker-r1-5)", () => {
    const r = buildAdSpec({ frame: { width: 1080, height: 1080 }, headline: "Hi", palette: { itemId: "pal1", colors: ["#ff0000"] } });
    expect(r.spec.colors).toEqual(AD_DEFAULT_COLORS);
    expect(r.madeFrom).not.toContainEqual(expect.objectContaining({ itemId: "pal1" }));
  });
});
