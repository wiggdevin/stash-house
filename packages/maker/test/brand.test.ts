import { BrandKitSpecSchema, DesignKitPayloadSchema, NodePlanListSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { contrast } from "../src/color";
import { assignRoles, brandKitPayload, brandKitPlan, clusterColors, deriveBrandKit, designMd, kitRoles, pickTypefaces, roleHex, safeFamily, tokensCss, typeRamp, type BrandSource } from "../src/brand";

const src = (id: string, o: Partial<BrandSource> = {}): BrandSource => ({
  id, kind: "image", title: id, tags: [], colors: [], typefaces: [], packetType: null,
  cover: { media: { root: "library", path: `${id}.jpg` }, width: 800, height: 600 }, ...o,
});

describe("brand roles, cluster & type", () => {
  it("picks canvas, ink, fallbacks, assigns core roles and readable primary", () => {
    const r = kitRoles([{ hex: "#FF5A1F", role: "accent" }, { hex: "#F4F1EA", usage: "background" }, { hex: "#1A1A1A", usage: "text" }]);
    expect([r.canvas, r.ink, r.accent]).toEqual(["#f4f1ea", "#1a1a1a", "#ff5a1f"]);
    expect(contrast(r.secondaryInk, r.canvas)).toBeGreaterThanOrEqual(4.5);
    const fb = kitRoles([{ hex: "#777777" }, { hex: "#888888" }]);
    expect(fb.inkFallback).toBe(true);
    expect(contrast(fb.ink, fb.canvas)).toBeGreaterThanOrEqual(4.5);
    const p = assignRoles([{ hex: "#0B0B0F" }, { hex: "#FAFAFA" }, { hex: "#3B5BFF" }, { hex: "#FFC700" }]);
    for (const role of ["background", "surface", "text", "muted", "border", "primary"]) expect(p.filter((x) => x.role === role)).toHaveLength(1);
    const bg = roleHex(p, "background", "");
    expect(contrast(roleHex(p, "text", ""), bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(roleHex(p, "muted", ""), bg)).toBeGreaterThanOrEqual(4.5);
    const p2 = assignRoles([{ hex: "#2e241f", usage: "background" }, { hex: "#ffffff", role: "text" }, { hex: "#000000", name: "Primary", role: "primary" }, { hex: "#ff5532" }]);
    expect(roleHex(p2, "primary", "")).toBe("#ff5532");
  });

  it("clusters near colours, cleans typefaces, ranks fonts and builds ramp", () => {
    const c = clusterColors([["#FF0000", "#FFFFFF"], ["#FE0101", "#000000"], ["#FF0000"], ["#FFFFFF"]]);
    expect([c[0]!.hex, c[0]!.count]).toEqual(["#ff0000", 2]);
    expect(c.map((x) => x.hex)).toContain("#ffffff");
    expect(clusterColors([["nope", "#12345"]])).toEqual([]);
    expect([safeFamily("Custom"), safeFamily("Inter<script>"), safeFamily("GT America; color:red")]).toEqual([null, "Interscript", "GT America colorred"]);
    const t = pickTypefaces(["Geist", "Custom", "Geist", "Inter", "Geist Mono"], [{ itemId: "font-geist", family: "Geist" }]);
    expect(t[0]).toMatchObject({ role: "display", family: "Geist", fontItemId: "font-geist" });
    expect(t[1]).toMatchObject({ role: "text", family: "Inter", fontItemId: null });
    expect(t[2]).toMatchObject({ role: "mono", family: "Geist Mono" });
    expect(pickTypefaces([], [])[0]!.family).toBe("Inter Variable");
    const r = typeRamp(16, 1.25);
    expect(["base", "lg", "xl"].map((n) => r.find((s) => s.name === n)!.size)).toEqual([16, 20, 25]);
  });
});

describe("deriveBrandKit, outputs & layout", () => {
  const sources = [
    src("a", { colors: ["#F5F2EC", "#111111", "#E4572E"], typefaces: ["Geist"], tags: ["Minimal", "Warm", "logo"] }),
    src("b", { colors: ["#F5F2EC", "#121212"], typefaces: ["Geist"], tags: ["minimal", "editorial"], packetType: "logo" }),
    src("c", { kind: "font-family", title: "Inter", cover: null }),
    src("d", { colors: ["#2E86AB"], tags: ["warm"] }),
  ];

  it("derives valid spec with explicit/empty fallbacks and provenance", () => {
    const { spec, madeFrom } = deriveBrandKit({ name: "Ember", sources, fonts: [{ itemId: "c", family: "Inter" }], componentIds: ["d"] });
    expect(BrandKitSpecSchema.parse(spec)).toEqual(spec);
    expect(roleHex(spec.palette, "background", "")).toBe("#f5f2ec");
    expect(spec.typefaces.map((t) => t.family)).toEqual(["Geist", "Inter"]);
    expect(spec.assets.map((a) => [a.itemId, a.role])).toEqual([["a", "logo"], ["b", "logo"], ["d", "component"]]);
    expect(spec.voice).toEqual(expect.arrayContaining(["Minimal", "Warm"]));
    expect(madeFrom).toEqual(expect.arrayContaining([{ itemId: "d", part: null, role: "component" }, { itemId: "a", part: null, role: "media" }, { itemId: "c", part: null, role: "font" }]));
    const exp = deriveBrandKit({ name: "X", sources: [src("r", { cover: { media: { root: "remote", url: "https://x.test/a.jpg" }, width: 1, height: 1 } })], palette: ["#000000", "#FFFFFF", "#FF0066"], componentIds: ["r"] });
    expect(exp.spec.palette.map((s) => s.hex)).toEqual(expect.arrayContaining(["#000000", "#ffffff", "#ff0066"]));
    expect(exp.spec.assets).toEqual([]);
    expect(exp.notes.join(" ")).toMatch(/no local image/);
    const empty = deriveBrandKit({ name: "Empty", sources: [] });
    expect(empty.spec.palette.length).toBeGreaterThanOrEqual(2);
    expect(empty.notes.length).toBeGreaterThan(0);
  });

  it("renders tokens.css, DESIGN.md, payload and scaled brandKitPlan", () => {
    const spec = deriveBrandKit({ name: "Ember *bold* | <b>", sources: [src("a", { colors: ["#F5F2EC", "#111111", "#E4572E"], typefaces: ["Geist"], tags: ["logo"] })] }).spec;
    const css = tokensCss(spec);
    for (const re of [/@theme \{/, /--color-background: oklch\(/, /--font-display: "Geist", ui-sans-serif/, /--text-base: 1rem;/, /--radius-brand: 12px;/]) expect(css).toMatch(re);
    const first = tokensCss({ ...spec, name: "**//x */ body{}" }).split("\n")[0]!;
    expect(first.indexOf("*/")).toBe(first.length - 2);
    const md = designMd(spec);
    expect(md.split("\n")[0]).toBe("# Ember \\*bold\\* \\| \\<b\\>");
    expect(md).toMatch(/\| Text \| Text \| `#111111` \|/);
    const p = brandKitPayload(spec);
    expect(DesignKitPayloadSchema.parse(p).variant).toBe("collection");
    expect(p.tokens.some((t) => t.token === "--color-primary")).toBe(true);

    const { plan, background } = brandKitPlan(spec);
    expect(NodePlanListSchema.parse(plan)).toHaveLength(plan.length);
    expect([new Set(plan.map((n) => n.slot)).size, background, plan.filter((n) => n.type === "swatch").length, plan.some((n) => n.type === "layer")]).toEqual([plan.length, spec.palette[0]!.hex, spec.palette.length, true]);
    for (const n of plan) { expect(n.x).toBeGreaterThanOrEqual(0); expect(n.y + n.height).toBeLessThanOrEqual(1080); expect(n.x + n.width).toBeLessThanOrEqual(1920); }
    const scaled = brandKitPlan({ ...spec, scaleRatio: 1.8 }, { width: 1440, height: 1024 }).plan;
    for (const n of scaled) expect(n.y + n.height).toBeLessThanOrEqual(1024);
    const last = scaled.filter((n) => n.slot.startsWith("brand.ramp.") && !n.slot.endsWith(".tag")).at(-1)!;
    expect(last.y + last.height).toBeLessThan(scaled.find((n) => n.slot === "brand.button")!.y);
  });
});
