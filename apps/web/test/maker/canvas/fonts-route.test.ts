// @vitest-environment node
/** GET /api/fonts against the real (read-only) data home: every face is a local file the canvas can load. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FontsResponseSchema, type StashItem } from "@stash/schema";
import { dataHome } from "@stash/data";
import { GET } from "@/app/api/fonts/route";
import { fontFacesFor, labelWeight } from "@/maker-canvas/font-faces";
import { fontFaceRules } from "@/maker/node-css";

describe("GET /api/fonts", () => {
  it("lists local font files of library font families", async () => {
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
    // Every face passes the CSS filter, so nothing the route serves is dropped at load time.
    expect(fontFaceRules(body.fonts).split("\n")).toHaveLength(body.fonts.length);
    const again = await GET(new Request("http://127.0.0.1:5340/api/fonts"));
    expect((await again.json()).fonts).toHaveLength(body.fonts.length);
  });

  it("refuses a foreign host", async () => {
    const res = await GET(new Request("http://evil.test/api/fonts", { headers: { host: "evil.test" } }));
    expect(res.status).toBe(403);
  });
});

describe("fontFacesFor", () => {
  const item = (files: unknown[], axes: unknown[] = []) =>
    ({ id: "font/x y", kind: "font-family", payload: { family: "X", files, axes } }) as unknown as StashItem;
  it("spans a variable file's wght axis and reads static weights from labels", () => {
    const faces = fontFacesFor(
      item(
        [
          { label: "X Variable", media: { root: "library", path: "f/x[wght].woff2" }, style: "normal", format: "woff2", variable: true },
          { label: "X SemiBold Italic", media: { root: "library", path: "f/x-sbi.otf" }, style: "italic", format: "otf", variable: false },
          { label: "Remote", media: { root: "remote", url: "https://x.test/x.ttf" }, style: "normal", format: "ttf", variable: false },
        ],
        [{ tag: "wght", min: 100, max: 900, default: 400 }],
      ),
    );
    expect(faces).toEqual([
      { itemId: "font/x y", family: "stash-font-font_x_y", url: "/media/library/f/x%5Bwght%5D.woff2", weight: "100 900", style: "normal" },
      { itemId: "font/x y", family: "stash-font-font_x_y", url: "/media/library/f/x-sbi.otf", weight: "600", style: "italic" },
    ]);
    expect(labelWeight("Regular")).toBe(400);
    expect(labelWeight("Extra Light")).toBe(200);
  });
});
