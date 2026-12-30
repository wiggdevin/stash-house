// @vitest-environment node
/** Site media and font resolution (Maker-D): local files only, contained, typed. */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StashItem } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-resolve");
const {getStore,getIdentityStore}=await import("@stash/data");
const repository=getStore(fixtureScope());
const store = join(dir, "store","workspaces","personal");
const imageName="u_"+"a".repeat(32)+".png", videoName="u_"+"b".repeat(32)+".mp4", linkName="u_"+"c".repeat(32)+".png";
mkdirSync(join(store, "uploads"), { recursive: true });
writeFileSync(join(store, "uploads", imageName), "png");
writeFileSync(join(store, "uploads", videoName), "mp4");
mkdirSync(join(dir,"library"));
process.env.STASH_DATA_HOME=join(dir,"library");
writeFileSync(join(dir,"library","f.woff2"),"woff2");
writeFileSync(join(dir, "outside.png"), "png");
symlinkSync(join(dir, "outside.png"), join(store, "uploads", linkName));
for(const [name,kind] of [[imageName,"image"],[videoName,"video"],[linkName,"image"]]) getIdentityStore().db.prepare("INSERT INTO uploads VALUES (?,?,?,?,?,?,?,?)").run(repository.scope.workspaceId,name!,"uploads/"+name,repository.scope.userId,kind!,3,new Date().toISOString(),"ready");
const { resolveSiteFonts, resolveSiteMedia } = await import("@/maker/site/resolve");

const media = (path: string) => ({ root: "store" as const, path });
const items: Record<string, unknown> = {
  img: { id: "img", kind: "image", payload: { media: media("uploads/"+imageName) }, cover: null, assets: [] },
  vid: { id: "vid", kind: "reference", payload: {}, cover: null, assets: [{ kind: "video", media: media("uploads/"+videoName), poster: null }] },
  clip: { id: "clip", kind: "video", payload: { media: media("uploads/"+videoName) }, cover: { media: media("uploads/"+imageName) }, assets: [{ kind: "video", media: media("uploads/"+videoName), poster: media("uploads/"+imageName) }] },
  loop: { id: "loop", kind: "motion", payload: { variant: "background-loop", media: media("uploads/"+videoName) }, cover: { media: media("uploads/"+imageName) }, assets: [] },
  logo: { id: "logo", kind: "motion", payload: { variant: "logo-animation", media: null }, cover: { media: media("uploads/"+imageName) }, assets: [] },
  link: { id: "link", kind: "image", payload: { media: media("uploads/"+linkName) }, cover: null, assets: [] },
  remote: { id: "remote", kind: "image", payload: { media: { root: "remote", url: "https://x.example/a.png" } }, cover: null, assets: [] },
  font: {
    id: "font",
    kind: "font-family",
    payload: { family: "Grot", classification: null, designer: null, licence: null, variable: true, weights: [], styles: [], axes: [], files: [{ label: "v", media: {root:"library",path:"f.woff2"}, style: "normal", format: "woff2", variable: true }], specimens: [], pairsWith: [], cssFamily: null, sampleText: null },
  },
};
const find = (id: string) => (items[id] as StashItem | undefined) ?? null;

describe("resolveSiteMedia", () => {
  it("resolves images, video parts and refuses remote, symlink escapes and unknown items", () => {
    expect(resolveSiteMedia({ itemId: "img", part: null }, find, repository)?.bytes).toBe(3);
    expect(resolveSiteMedia({ itemId: "vid", part: "assets[0]" }, find, repository)?.file).toMatch(/\.mp4$/);
    expect(resolveSiteMedia({ itemId: "vid", part: "assets[4]" }, find, repository)).toBeNull();
    expect(resolveSiteMedia({ itemId: "remote", part: null }, find, repository)).toBeNull();
    expect(resolveSiteMedia({ itemId: "link", part: null }, find, repository)).toBeNull();
    expect(resolveSiteMedia({ itemId: "nope", part: null }, find, repository)).toBeNull();
  });
});

describe("resolveSiteMedia in an image slot", () => {
  it("answers a video's poster or cover for <img> and keeps the video for <video>", () => {
    expect(resolveSiteMedia({ itemId: "clip", part: null }, find, repository)?.file).toMatch(/\.mp4$/);
    expect(resolveSiteMedia({ itemId: "clip", part: null }, find, repository, "image")?.file).toMatch(/\.png$/);
    expect(resolveSiteMedia({ itemId: "clip", part: "assets[0]" }, find, repository, "image")?.file).toMatch(/\.png$/);
    // No poster and no cover: nothing to show in an image slot.
    expect(resolveSiteMedia({ itemId: "vid", part: "assets[0]" }, find, repository, "image")).toBeNull();
    expect(resolveSiteMedia({ itemId: "img", part: null }, find, repository, "image")?.file).toMatch(/\.png$/);
  });
});

describe("resolveSiteMedia for a motion item", () => {
  it("answers its film, its cover for <img>, and its cover when it has no film", () => {
    expect(resolveSiteMedia({ itemId: "loop", part: null }, find, repository)?.file).toMatch(/\.mp4$/);
    expect(resolveSiteMedia({ itemId: "loop", part: null }, find, repository, "image")?.file).toMatch(/\.png$/);
    expect(resolveSiteMedia({ itemId: "logo", part: null }, find, repository)?.file).toMatch(/\.png$/);
  });
});

describe("strict targeted media resolution", () => {
  it("allows actual local image items/parts, not a cover or poster of another item or a non-image part", () => {
    const image = items.img as { assets: unknown[] };
    image.assets = [{kind:"image",media:media("uploads/"+imageName)},{kind:"video",media:media("uploads/"+videoName),poster:media("uploads/"+imageName)}];
    const font = items.font as {cover?: unknown};
    font.cover = {media:media("uploads/"+imageName)};
    const strict = (itemId:string,part:string|null=null) => resolveSiteMedia({itemId,part},find,repository,"image",true);
    expect(strict("img")?.file).toMatch(/\.png$/);
    expect(strict("img","assets[0]")?.file).toMatch(/\.png$/);
    expect(strict("img","assets[1]")).toBeNull();
    expect(strict("img","assets[2]")).toBeNull();
    expect(strict("img","cover[0]")).toBeNull();
    expect(strict("clip")).toBeNull();
    expect(strict("clip","assets[0]")).toBeNull();
    expect(strict("loop")).toBeNull();
    expect(strict("font")).toBeNull();
    expect(strict("remote")).toBeNull();
    expect(strict("nope")).toBeNull();
    expect(strict("link")).toBeNull();
  });
});

describe("resolveSiteFonts", () => {
  it("returns font families with their local files and warns on the rest", () => {
    const r = resolveSiteFonts(["font", "img"], find, repository);
    expect(r.fonts).toEqual([{ itemId: "font", family: "Grot", files: [expect.objectContaining({ format: "woff2", variable: true })] }]);
    expect(r.warnings).toEqual(["font img is not a font family in the library"]);
  });
});
