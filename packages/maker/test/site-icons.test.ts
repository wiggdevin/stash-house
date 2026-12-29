import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { SiteSpec } from "@stash/schema";
import { buildSite, exportSite, IOS_ICON_MEDIA, IOS_ICON_NAMES, nearIconNames, newPlaceholderHits, cssMatchesBase, verifySiteBase } from "../src/site/index";

const root = mkdtempSync(join(tmpdir(), "stash-icons-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const spec = (html: string): SiteSpec => ({ title: "Cards", lang: "en", palette: ["#F4F0E8"], fontItemIds: [], mode: "static", pages: [{ path: "index", title: "Home", sections: [{ key: "home", name: "Home", html }] }] }) as SiteSpec;
const build = async (name: string, html: string) => {
  const outDir = join(root, name), mediaDir = join(root, `${name}-media`), s = spec(html);
  const out = await buildSite({ spec: s, outDir, mediaDir, resolveMedia: () => null, fonts: [], defaultFont: null });
  return { out, s, outDir, mediaDir, css: readFileSync(join(outDir, "styles.css"), "utf8"), html: readFileSync(join(outDir, "index.html"), "utf8") };
};
const ICON = `<section><i class="ios-icon text-[22px]">house_fill</i><p>Home</p></section>`;

describe("iPhone icons in site builds", () => {
  it("adds the font, the licence line and the class only to a site that uses them", async () => {
    const plain = await build("plain", "<section><p>Home</p></section>");
    expect(plain.css).not.toMatch(/ios-icon|iOS Icons/); expect(existsSync(join(plain.mediaDir, IOS_ICON_MEDIA))).toBe(false);
    const icon = await build("icon", ICON);
    expect(icon.out.warnings).toEqual([]);
    expect(icon.css).toContain(`url("media/${IOS_ICON_MEDIA}")`); expect(icon.css).toMatch(/\.ios-icon \{/); expect(icon.css).toContain("MIT License, Copyright (c) 2016 Vladimir Kharlampidi");
    expect(existsSync(join(icon.mediaDir, IOS_ICON_MEDIA))).toBe(true);
    expect(icon.html).toMatch(/<i [^>]*class="ios-icon text-\[22px\]"[^>]*aria-hidden="true">house_fill<\/i>/);
    expect((await build("box", `<section><div class="[&>i]:ios-icon"><p>Home</p></div></section>`)).html).not.toMatch(/<div[^>]*aria-hidden/);
    expect(newPlaceholderHits(icon.html, null).count).toBe(0);
  });

  it("names an unknown icon and close real ones", async () => {
    const { out } = await build("bad", `<section><i class="ios-icon">camera_icon_fill</i><p>Hi</p></section>`);
    expect(out.warnings).toEqual([expect.stringMatching(/unknown icon "camera_icon_fill"; close names: camera_fill/)]);
    for (const n of nearIconNames("camera_icon_fill")) expect(IOS_ICON_NAMES.has(n)).toBe(true);
    expect(IOS_ICON_NAMES.size).toBe(1252);
  });

  it("exports the font with the site and keeps the built CSS reproducible for later edits", async () => {
    const { outDir, mediaDir, s, out, css, html } = await build("export", ICON);
    const res = exportSite(outDir, mediaDir, join(root, "exported"));
    expect(res.files).toContain(`media/${IOS_ICON_MEDIA}`);
    const base = verifySiteBase({ spec: s, bindings: out.bindings, current: [{ path: "index", title: "Home", file: "index.html", html }] });
    expect(await cssMatchesBase(base, css, false)).toBe(true);
  });
});
