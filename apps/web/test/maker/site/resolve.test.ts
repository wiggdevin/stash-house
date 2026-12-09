// @vitest-environment node
/** Site media and font resolution (Maker-D): local files only, contained, typed. */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StashItem } from "@stash/schema";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-resolve");
const store = join(dir, "store");
mkdirSync(join(store, "uploads"), { recursive: true });
writeFileSync(join(store, "uploads", "a.png"), "png");
writeFileSync(join(store, "uploads", "b.mp4"), "mp4");
writeFileSync(join(store, "uploads", "f.woff2"), "woff2");
writeFileSync(join(dir, "outside.png"), "png");
symlinkSync(join(dir, "outside.png"), join(store, "uploads", "link.png"));
const { resolveSiteFonts, resolveSiteMedia } = await import("@/maker/site/resolve");

const media = (path: string) => ({ root: "store" as const, path });
const items: Record<string, unknown> = {
  img: { id: "img", kind: "image", payload: { media: media("uploads/a.png") }, cover: null, assets: [] },
  vid: { id: "vid", kind: "reference", payload: {}, cover: null, assets: [{ kind: "video", media: media("uploads/b.mp4"), poster: null }] },
  clip: { id: "clip", kind: "video", payload: { media: media("uploads/b.mp4") }, cover: { media: media("uploads/a.png") }, assets: [{ kind: "video", media: media("uploads/b.mp4"), poster: media("uploads/a.png") }] },
  link: { id: "link", kind: "image", payload: { media: media("uploads/link.png") }, cover: null, assets: [] },
  remote: { id: "remote", kind: "image", payload: { media: { root: "remote", url: "https://x.example/a.png" } }, cover: null, assets: [] },
  font: {
    id: "font",
    kind: "font-family",
    payload: { family: "Grot", classification: null, designer: null, licence: null, variable: true, weights: [], styles: [], axes: [], files: [{ label: "v", media: media("uploads/f.woff2"), style: "normal", format: "woff2", variable: true }], specimens: [], pairsWith: [], cssFamily: null, sampleText: null },
  },
};
const find = (id: string) => (items[id] as StashItem | undefined) ?? null;

describe("resolveSiteMedia", () => {
  it("resolves images, video parts and refuses remote, symlink escapes and unknown items", () => {
    expect(resolveSiteMedia({ itemId: "img", part: null }, find)?.bytes).toBe(3);
    expect(resolveSiteMedia({ itemId: "vid", part: "assets[0]" }, find)?.file).toMatch(/b\.mp4$/);
    expect(resolveSiteMedia({ itemId: "vid", part: "assets[4]" }, find)).toBeNull();
    expect(resolveSiteMedia({ itemId: "remote", part: null }, find)).toBeNull();
    expect(resolveSiteMedia({ itemId: "link", part: null }, find)).toBeNull();
    expect(resolveSiteMedia({ itemId: "nope", part: null }, find)).toBeNull();
  });
});

describe("resolveSiteMedia in an image slot", () => {
  it("answers a video's poster or cover for <img> and keeps the video for <video>", () => {
    expect(resolveSiteMedia({ itemId: "clip", part: null }, find)?.file).toMatch(/b\.mp4$/);
    expect(resolveSiteMedia({ itemId: "clip", part: null }, find, "image")?.file).toMatch(/a\.png$/);
    expect(resolveSiteMedia({ itemId: "clip", part: "assets[0]" }, find, "image")?.file).toMatch(/a\.png$/);
    // No poster and no cover: nothing to show in an image slot.
    expect(resolveSiteMedia({ itemId: "vid", part: "assets[0]" }, find, "image")).toBeNull();
    expect(resolveSiteMedia({ itemId: "img", part: null }, find, "image")?.file).toMatch(/a\.png$/);
  });
});

describe("resolveSiteFonts", () => {
  it("returns font families with their local files and warns on the rest", () => {
    const r = resolveSiteFonts(["font", "img"], find);
    expect(r.fonts).toEqual([{ itemId: "font", family: "Grot", files: [expect.objectContaining({ format: "woff2", variable: true })] }]);
    expect(r.warnings).toEqual(["font img is not a font family in the library"]);
  });
});
