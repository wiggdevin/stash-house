/**
 * S4a-2 fix B2: the theme record marks a literal colour `translucent` when every use of it carries alpha below ff
 * (8- or 4-digit hex) or a Tailwind opacity modifier other than /100. Counts, order and `unverified` are unchanged.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SiteReadThemeSchema, SiteSpecSchema } from "@stash/schema";
import { buildSite, readSiteBase, verifySiteBase } from "../src/site";

async function themeOf(html: string, palette = ["#111111"]) {
  const dir = mkdtempSync(join(tmpdir(), "stash-read-translucent-"));
  try {
    const spec = SiteSpecSchema.parse({ title: "T", palette, fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }] });
    const b = await buildSite({ mediaDir: join(dir, "media"), resolveMedia: () => null, fonts: [], defaultFont: null, spec, outDir: join(dir, "r1") });
    const cur = b.pages.map((p) => ({ ...p, html: readFileSync(join(dir, "r1", p.file), "utf8") }));
    const base = { ...verifySiteBase({ spec, bindings: b.bindings, current: cur }), css: readFileSync(join(dir, "r1", "styles.css"), "utf8") };
    return SiteReadThemeSchema.parse(readSiteBase(base, cur).theme);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const byRgb = (theme: Awaited<ReturnType<typeof themeOf>>) => Object.fromEntries(theme.colors.map((c) => [c.rgb, c]));

describe("S4a-2 fix B2: translucent theme colours (engine)", () => {
  it("8-digit, 4-digit and opacity-modifier uses are translucent; /100 and plain uses are opaque", async () => {
    const theme = await themeOf(
      `<section class="bg-[#FF6F5980] text-[#2548] border-[#F2E8CF]/50 outline-[#C6F432]/[0.4]"><h2 class="text-[#ABCDEF]/100 bg-[#123456ff]">Hi</h2></section>`,
    );
    const c = byRgb(theme);
    expect(c["#FF6F59"]).toEqual({ rgb: "#FF6F59", count: 1, translucent: true });
    expect(c["#225544"]).toEqual({ rgb: "#225544", count: 1, translucent: true });
    expect(c["#F2E8CF"]).toEqual({ rgb: "#F2E8CF", count: 1, translucent: true });
    expect(c["#C6F432"]).toEqual({ rgb: "#C6F432", count: 1, translucent: true });
    expect(c["#ABCDEF"]).toEqual({ rgb: "#ABCDEF", count: 1 });
    expect(c["#123456"]).toEqual({ rgb: "#123456", count: 1 });
  });

  it("fix 2: an opacity modifier is judged by value: 1 and 100% in any spelling are opaque, anything below is translucent", async () => {
    const theme = await themeOf(
      `<section class="bg-[#FF6F59]/[1.0] text-[#254441]/[100.0%] border-[#F2E8CF]/100"><h2 class="bg-[#ABCDEF]/[0.99] text-[#123456]/99 border-[#C6F432]/[99.5%]">Hi</h2></section>`,
    );
    const c = byRgb(theme);
    expect(c["#FF6F59"]).toEqual({ rgb: "#FF6F59", count: 1 });
    expect(c["#254441"]).toEqual({ rgb: "#254441", count: 1 });
    expect(c["#F2E8CF"]).toEqual({ rgb: "#F2E8CF", count: 1 });
    expect(c["#ABCDEF"]).toEqual({ rgb: "#ABCDEF", count: 1, translucent: true });
    expect(c["#123456"]).toEqual({ rgb: "#123456", count: 1, translucent: true });
    expect(c["#C6F432"]).toEqual({ rgb: "#C6F432", count: 1, translucent: true });
  });

  it("fix 2 B2: palette entries whose every token use is translucent are listed; an opaque use clears one; a declared but unused entry is not listed (it counts)", async () => {
    const theme = await themeOf(
      `<section class="bg-p1/50 text-p2/[0.4] border-p3/50"><h2 class="border-p3 text-p4/[1.0]">Hi</h2></section>`,
      ["#FF6F59", "#254441", "#F2E8CF", "#ABCDEF", "#123456"],
    );
    expect(theme.palette).toEqual(["#FF6F59", "#254441", "#F2E8CF", "#ABCDEF", "#123456"]);
    expect(theme.translucentPalette).toEqual([0, 1]);
    expect(theme.colors).toEqual([]);
  });

  it("fix 2 B2: a site with no translucent palette use has no translucentPalette field", async () => {
    const theme = await themeOf(`<section class="bg-p1"><h2>Hi</h2></section>`, ["#FF6F59"]);
    expect("translucentPalette" in theme).toBe(false);
  });

  it("a colour with one opaque use among translucent ones is not marked", async () => {
    const theme = await themeOf(`<section class="bg-[#FF6F59]/50"><h2 class="text-[#FF6F59]">Hi</h2></section>`);
    expect(byRgb(theme)["#FF6F59"]).toEqual({ rgb: "#FF6F59", count: 2 });
  });
});
