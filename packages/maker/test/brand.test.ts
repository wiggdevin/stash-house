import { BrandKitSpecSchema, NodePlanListSchema, type BrandKitSpec } from "@stash/schema";
import { DesignKitPayloadSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { contrast } from "../src/color";
import {
  BRAND_MODULE_BUILT,
  assignRoles,
  brandKitPayload,
  brandKitPlan,
  clusterColors,
  deriveBrandKit,
  designMd,
  kitRoles,
  pickTypefaces,
  safeFamily,
  tokensCss,
  typeRamp,
  type BrandSource,
} from "../src/brand";

const src = (id: string, o: Partial<BrandSource> = {}): BrandSource => ({
  id,
  kind: "image",
  title: id,
  tags: [],
  colors: [],
  typefaces: [],
  packetType: null,
  cover: { media: { root: "library", path: `${id}.jpg` }, width: 800, height: 600 },
  ...o,
});

describe("brand roles (KitThemeLogic port)", () => {
  it("picks a neutral canvas and the ink that reads best on it", () => {
    const r = kitRoles([{ hex: "#FF5A1F", role: "accent" }, { hex: "#F4F1EA", usage: "background" }, { hex: "#1A1A1A", usage: "text" }]);
    expect(r.canvas).toBe("#f4f1ea");
    expect(r.ink).toBe("#1a1a1a");
    expect(r.accent).toBe("#ff5a1f");
    expect(contrast(r.secondaryInk, r.canvas)).toBeGreaterThanOrEqual(4.5);
  });
  it("falls back to app ink when no colour carries text", () => {
    const r = kitRoles([{ hex: "#777777" }, { hex: "#888888" }]);
    expect(r.inkFallback).toBe(true);
    expect(contrast(r.ink, r.canvas)).toBeGreaterThanOrEqual(4.5);
  });
  it("assigns every core role once and keeps text readable", () => {
    const p = assignRoles([{ hex: "#0B0B0F" }, { hex: "#FAFAFA" }, { hex: "#3B5BFF" }, { hex: "#FFC700" }]);
    const roles = p.map((s) => s.role);
    for (const r of ["background", "surface", "text", "muted", "border", "primary"]) expect(roles.filter((x) => x === r)).toHaveLength(1);
    const bg = p.find((s) => s.role === "background")!.hex;
    expect(contrast(p.find((s) => s.role === "text")!.hex, bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(p.find((s) => s.role === "muted")!.hex, bg)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("cluster", () => {
  it("merges near colours, weighs dominant ones, keeps real hex values", () => {
    const c = clusterColors([["#FF0000", "#FFFFFF"], ["#FE0101", "#000000"], ["#FF0000"], ["#FFFFFF"]]);
    expect(c[0]!.hex).toBe("#ff0000");
    expect(c[0]!.count).toBe(2);
    expect(c.map((x) => x.hex)).toContain("#ffffff");
    expect(clusterColors([["nope", "#12345"]])).toEqual([]);
  });
});

describe("type", () => {
  it("cleans names and drops Custom", () => {
    expect(safeFamily("Custom")).toBeNull();
    expect(safeFamily("Inter<script>")).toBe("Interscript");
    expect(safeFamily("GT America; color:red")).toBe("GT America colorred");
  });
  it("ranks typefaces, matches library fonts and finds mono", () => {
    const t = pickTypefaces(["Geist", "Custom", "Geist", "Inter", "Geist Mono"], [{ itemId: "font-geist", family: "Geist" }]);
    expect(t[0]).toMatchObject({ role: "display", family: "Geist", fontItemId: "font-geist" });
    expect(t[1]).toMatchObject({ role: "text", family: "Inter", fontItemId: null });
    expect(t[2]).toMatchObject({ role: "mono", family: "Geist Mono" });
  });
  it("defaults to Inter Variable", () => {
    expect(pickTypefaces([], [])[0]!.family).toBe("Inter Variable");
  });
  it("builds a modular ramp", () => {
    const r = typeRamp(16, 1.25);
    expect(r.find((s) => s.name === "base")!.size).toBe(16);
    expect(r.find((s) => s.name === "lg")!.size).toBe(20);
    expect(r.find((s) => s.name === "xl")!.size).toBe(25);
  });
});

describe("deriveBrandKit", () => {
  const sources = [
    src("a", { colors: ["#F5F2EC", "#111111", "#E4572E"], typefaces: ["Geist"], tags: ["Minimal", "Warm", "logo"] }),
    src("b", { colors: ["#F5F2EC", "#121212"], typefaces: ["Geist"], tags: ["minimal", "editorial"], packetType: "logo" }),
    src("c", { kind: "font-family", title: "Inter", cover: null }),
    src("d", { colors: ["#2E86AB"], tags: ["warm"] }),
  ];
  it("makes a valid spec with roles, fonts, logos, components and provenance", () => {
    const { spec, madeFrom } = deriveBrandKit({ name: "Ember", sources, fonts: [{ itemId: "c", family: "Inter" }], componentIds: ["d"] });
    expect(BrandKitSpecSchema.parse(spec)).toEqual(spec);
    expect(spec.palette.find((s) => s.role === "background")!.hex).toBe("#f5f2ec");
    expect(spec.typefaces.map((t) => t.family)).toEqual(["Geist", "Inter"]);
    expect(spec.assets.map((a) => [a.itemId, a.role])).toEqual([["a", "logo"], ["b", "logo"], ["d", "component"]]);
    expect(spec.voice).toEqual(expect.arrayContaining(["Minimal", "Warm"]));
    expect(madeFrom).toEqual(expect.arrayContaining([
      { itemId: "d", part: null, role: "component" },
      { itemId: "a", part: null, role: "media" },
      { itemId: "c", part: null, role: "font" },
    ]));
  });
  it("uses an explicit palette and notes skipped components", () => {
    const { spec, notes } = deriveBrandKit({ name: "X", sources: [src("r", { cover: { media: { root: "remote", url: "https://x.test/a.jpg" }, width: 1, height: 1 } })], palette: ["#000000", "#FFFFFF", "#FF0066"], componentIds: ["r"] });
    expect(spec.palette.map((s) => s.hex)).toEqual(expect.arrayContaining(["#000000", "#ffffff", "#ff0066"]));
    expect(spec.assets).toEqual([]);
    expect(notes.join(" ")).toMatch(/no local image/);
  });
  it("works from nothing", () => {
    const { spec, notes } = deriveBrandKit({ name: "Empty", sources: [] });
    expect(spec.palette.length).toBeGreaterThanOrEqual(2);
    expect(notes.length).toBeGreaterThan(0);
  });
});

describe("outputs", () => {
  const spec: BrandKitSpec = deriveBrandKit({ name: "Ember *bold* | <b>", sources: [src("a", { colors: ["#F5F2EC", "#111111", "#E4572E"], typefaces: ["Geist"] })] }).spec;
  it("writes tokens.css as a Tailwind v4 @theme block", () => {
    const css = tokensCss(spec);
    expect(css).toMatch(/@theme \{/);
    expect(css).toMatch(/--color-background: oklch\(/);
    expect(css).toMatch(/--font-display: "Geist", ui-sans-serif/);
    expect(css).toMatch(/--text-base: 1rem;/);
    expect(css).toMatch(/--radius-brand: 12px;/);
  });
  it("keeps a crafted name inside the tokens.css header comment", () => {
    const first = tokensCss({ ...spec, name: "**//x */ body{}" }).split("\n")[0]!;
    expect(first.indexOf("*/")).toBe(first.length - 2);
  });
  it("escapes library text in DESIGN.md", () => {
    const md = designMd(spec);
    expect(md.split("\n")[0]).toBe("# Ember \\*bold\\* \\| \\<b\\>");
    expect(md).toMatch(/\| Text \| Text \| `#111111` \|/);
  });
  it("builds a design-kit payload", () => {
    const p = brandKitPayload(spec);
    expect(DesignKitPayloadSchema.parse(p).variant).toBe("collection");
    expect(p.tokens.some((t) => t.token === "--color-primary")).toBe(true);
  });
});

describe("brandKitPlan", () => {
  const { spec } = deriveBrandKit({ name: "Ember", sources: [src("a", { colors: ["#111111", "#F5F2EC", "#E4572E"], tags: ["logo"] })], componentIds: [] });
  it("lays out a valid plan inside the frame with unique slots", () => {
    const { plan, background } = brandKitPlan(spec);
    expect(NodePlanListSchema.parse(plan)).toHaveLength(plan.length);
    expect(new Set(plan.map((n) => n.slot)).size).toBe(plan.length);
    expect(background).toBe(spec.palette[0]!.hex);
    for (const n of plan) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.y + n.height).toBeLessThanOrEqual(1080);
      expect(n.x + n.width).toBeLessThanOrEqual(1920);
    }
    expect(plan.filter((n) => n.type === "swatch")).toHaveLength(spec.palette.length);
    expect(plan.some((n) => n.type === "layer")).toBe(true);
  });
  it("scales to other page sizes and keeps a steep ramp in its column", () => {
    const { plan } = brandKitPlan({ ...spec, scaleRatio: 1.8 }, { width: 1440, height: 1024 });
    for (const n of plan) expect(n.y + n.height).toBeLessThanOrEqual(1024);
    const ramp = plan.filter((n) => n.slot.startsWith("brand.ramp.") && !n.slot.endsWith(".tag"));
    const last = ramp.at(-1)!;
    expect(last.y + last.height).toBeLessThan(plan.find((n) => n.slot === "brand.button")!.y);
  });
  it("is built", () => expect(BRAND_MODULE_BUILT).toBe(true));
});

describe("assignRoles primary", () => {
  it("skips a tagged primary that vanishes on the ground for a saturated colour that stands out", async () => {
    const { assignRoles, roleHex } = await import("../src/brand");
    const p = assignRoles([{ hex: "#2e241f", usage: "background" }, { hex: "#ffffff", role: "text" }, { hex: "#000000", name: "Primary", role: "primary" }, { hex: "#ff5532" }]);
    expect(roleHex(p, "primary", "")).toBe("#ff5532");
  });
});
