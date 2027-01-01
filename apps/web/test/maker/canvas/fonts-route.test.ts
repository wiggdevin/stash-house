// @vitest-environment node
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FontsResponseSchema, type StashItem } from "@stash/schema";
import { dataHome } from "@stash/data";
import { GET } from "@/app/api/fonts/route";
import { fontFacesFor } from "@/maker-canvas/font-faces";
import { fontLabelWeight } from "@stash/schema";
import { fontFaceRules } from "@/maker/node-css";

describe("GET /api/fonts & fontFacesFor", () => {
  it("lists local font files and refuses foreign hosts", async () => {
    if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`data home missing at ${dataHome()}`);
    const res = await GET(new Request("http://127.0.0.1:5340/api/fonts"));
    expect(res.status).toBe(200);
    const body = FontsResponseSchema.parse(await res.json());
    expect(body.fonts.length).toBeGreaterThan(0);
    for (const f of body.fonts) {
      expect(f.url).toMatch(/^\/media\/(library|store)\//);
      expect(f.family).toMatch(/^stash-font-[A-Za-z0-9_-]+$/);
      expect(f.weight).toMatch(/^\d{1,4}( \d{1,4})?$/);
    }
    expect(fontFaceRules(body.fonts).split("\n")).toHaveLength(body.fonts.length);
    expect((await (await GET(new Request("http://127.0.0.1:5340/api/fonts"))).json()).fonts).toHaveLength(body.fonts.length);
    expect((await GET(new Request("http://evil.test/api/fonts", { headers: { host: "evil.test" } }))).status).toBe(403);
  });

  it("spans variable wght axes, skips remote files, and reads static weights", () => {
    const item = {
      id: "font/x y", kind: "font-family",
      payload: {
        family: "X", axes: [{ tag: "wght", min: 100, max: 900, default: 400 }],
        files: [
          { label: "X Variable", media: { root: "library", path: "f/x[wght].woff2" }, style: "normal", format: "woff2", variable: true },
          { label: "X SemiBold Italic", media: { root: "library", path: "f/x-sbi.otf" }, style: "italic", format: "otf", variable: false },
          { label: "Remote", media: { root: "remote", url: "https://x.test/x.ttf" }, style: "normal", format: "ttf", variable: false },
        ],
      },
    } as unknown as StashItem;
    expect(fontFacesFor(item)).toEqual([
      { itemId: "font/x y", family: "stash-font-font_x_y", url: "/media/library/f/x%5Bwght%5D.woff2", weight: "100 900", style: "normal" },
      { itemId: "font/x y", family: "stash-font-font_x_y", url: "/media/library/f/x-sbi.otf", weight: "600", style: "italic" },
    ]);
    expect([fontLabelWeight("Regular"), fontLabelWeight("Extra Light")]).toEqual([400, 200]);
  });
});
