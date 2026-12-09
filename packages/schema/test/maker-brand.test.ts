import { describe, expect, it } from "vitest";
import { AdSpecSchema, BRAND_MAKER_TOOL_INPUTS, BrandKitRouteInputSchema, BrandKitSpecSchema, NodePlanSchema } from "../src";

const spec = {
  name: "Ember",
  palette: [
    { name: "Background", hex: "#F5F2EC", role: "background" },
    { name: "Text", hex: "#111111", role: "text" },
  ],
  typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }],
  baseSize: 16,
  scaleRatio: 1.25,
  radius: 12,
  sourceItemIds: [],
};

describe("brand kit schemas", () => {
  it("accepts a minimal spec and fills defaults", () => {
    const s = BrandKitSpecSchema.parse(spec);
    expect(s.assets).toEqual([]);
    expect(s.voice).toEqual([]);
  });
  it("refuses markup in labels and CSS in family names", () => {
    expect(BrandKitSpecSchema.safeParse({ ...spec, palette: [{ name: "<b>x</b>", hex: "#000000", role: "text" }, spec.palette[0]] }).success).toBe(false);
    expect(BrandKitSpecSchema.safeParse({ ...spec, typefaces: [{ role: "display", family: 'Geist"; } body { x', fontItemId: null, weights: [400] }] }).success).toBe(false);
    expect(BrandKitSpecSchema.safeParse({ ...spec, voice: ["ok", "line\nbreak"] }).success).toBe(false);
  });
  it("refuses remote asset media", () => {
    const asset = { itemId: "a", part: null, role: "logo", itemKind: "image", title: "a", media: { root: "remote", url: "https://x.test/a.png" }, mediaKind: "image", width: null, height: null };
    expect(BrandKitSpecSchema.safeParse({ ...spec, assets: [asset] }).success).toBe(false);
    expect(BrandKitSpecSchema.safeParse({ ...spec, assets: [{ ...asset, media: { root: "library", path: "a.png" } }] }).success).toBe(true);
  });
  it("parses route actions", () => {
    expect(BrandKitRouteInputSchema.parse({ action: "derive", name: "X" })).toMatchObject({ sourceItemIds: [] });
    expect(BrandKitRouteInputSchema.safeParse({ action: "write", spec: BrandKitSpecSchema.parse(spec) }).success).toBe(true);
    expect(BrandKitRouteInputSchema.safeParse({ action: "compose-ad", width: 1080, height: 1080, headline: "Hi", templateId: "split" }).success).toBe(true);
    expect(BrandKitRouteInputSchema.safeParse({ action: "drop" }).success).toBe(false);
  });
  it("checks ad specs and node plans", () => {
    const ad = AdSpecSchema.parse({ templateId: "poster", headline: "Hi", colors: { background: "#000000", text: "#ffffff", accent: "#ff0000", onAccent: "#000000" }, font: { family: "Inter Variable", fontItemId: null } });
    expect(ad).toMatchObject({ subline: "", cta: "", background: null, components: [], brandMakeId: null });
    expect(NodePlanSchema.safeParse({ slot: "s", type: "swatch", x: 0, y: 0, width: 10, height: 10, hex: "#000000", label: null, swatchRole: null }).success).toBe(true);
    expect(NodePlanSchema.safeParse({ slot: "s", type: "swatch", x: 0, y: 0, width: 0, height: 10, hex: "#000000", label: null, swatchRole: null }).success).toBe(false);
  });
  it("tool inputs accept a template id", () => {
    expect(BRAND_MAKER_TOOL_INPUTS.compose_ad.safeParse({ presetId: "ad-square", headline: "Hi", templateId: "inset" }).success).toBe(true);
    expect(BRAND_MAKER_TOOL_INPUTS.make_brand_kit.safeParse({ name: "K", palette: ["#000000"] }).success).toBe(false);
  });
});
