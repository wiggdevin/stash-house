import { fixtureStore } from "./fixture-store";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CREATABLE_KINDS, CreateItemInputSchema, StashItemSchema, type CreateItemInput } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";

const dir = mkdtempSync(join(tmpdir(), "stash-useritems-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const { applyItemPatch, buildUserItem, PatchError, Store, deleteUploads, saveUpload, sniffUpload, sweepWorkspaceUploads, uploadExists, uploadPathsOf, UploadError } =
  await import("../src/index");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const input = (kind: (typeof CREATABLE_KINDS)[number]): CreateItemInput => CreateItemInputSchema.parse(CREATE_INPUTS[kind]);
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const MP4 = new Uint8Array([
  0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32,
  0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76,
]);

describe("buildUserItem", () => {
  it("builds a valid user item for every creatable kind", () => {
    for (const kind of CREATABLE_KINDS) {
      const item = buildUserItem(input(kind), { now: "2026-12-07T10:00:00.000Z" });
      expect(StashItemSchema.safeParse(item).success, kind).toBe(true);
      expect(item.kind).toBe(kind);
      expect(item.id).toMatch(/^u_[0-9a-f]{32}$/);
      expect(item.provenance.origin).toBe("user");
      expect(item.provenance.source).toBe("stash-studio");
      expect(item.createdAt).toBe("2026-12-07T10:00:00.000Z");
    }
  });

  it("builds a site-template with the screenshot as cover and takes a server-set origin", () => {
    const site = buildUserItem(input("site-template"));
    if (site.kind !== "site-template") throw new Error("kind");
    expect(site.payload.variant).toBe("user");
    expect(site.cover?.media).toEqual({ root: "store", path: "uploads/u_00000000000000000000000000000001.png" });
    expect(site.colors).toEqual(["#0E0E0E"]);
    expect(site.links).toEqual([{ label: "example.com", url: "https://example.com/" }]);
    expect(site.provenance.sourceUrl).toBe("https://example.com/");
    expect(site.rights.basis).toBe("unreviewed");
    const rights = { ...site.rights, basis: "web reference", note: "Reference only." };
    const saved = buildUserItem(input("site-template"), { origin: { source: "awwwards", sourceUrl: "https://www.awwwards.com/sites/x", sourceMeta: { slug: "x" }, rights } });
    expect(saved.provenance).toMatchObject({ source: "awwwards", sourceUrl: "https://www.awwwards.com/sites/x", sourceMeta: { slug: "x" } });
    expect(saved.rights).toEqual(rights);
  });

  it("stores an image's given sourceUrl; without it the source is null; a server origin still wins (Spec 3E)", () => {
    const given = buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.image, sourceUrl: "https://example.com/a.png" }));
    expect(given.provenance.sourceUrl).toBe("https://example.com/a.png");
    expect(given.provenance.source).toBe("stash-studio");
    expect(StashItemSchema.safeParse(given).success).toBe(true);
    expect(buildUserItem(input("image")).provenance.sourceUrl).toBeNull();
    const rights = given.rights;
    const server = buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.image, sourceUrl: "https://example.com/a.png" }), {
      origin: { source: "assistant", sourceUrl: "https://example.org/b.png", sourceMeta: {}, rights },
    });
    expect(server.provenance.sourceUrl).toBe("https://example.org/b.png");
  });

  it("derives server fields per kind", () => {
    const link = buildUserItem(input("link"));
    expect(link.kind === "link" && link.payload.domain).toBe("example.com");
    expect(link.rights.basis).toBe("unreviewed");

    const recipe = buildUserItem(input("recipe"));
    if (recipe.kind !== "recipe") throw new Error("kind");
    expect(recipe.payload.steps.map((s) => s.n)).toEqual([1, 2]);
    expect(recipe.payload.steps[1]!.atS).toBe(12.5);
    expect(recipe.payload.steps[1]!.body).toBe("");
    expect(recipe.payload.ingredients).toEqual([{ name: "Raw take", amount: "1", ref: null }]);
    expect(recipe.rights.use).toBe("owned");
    expect(recipe.cover).toBeNull();

    const palette = buildUserItem(input("palette"));
    if (palette.kind !== "palette") throw new Error("kind");
    expect(palette.payload.swatches.map((s) => s.name)).toEqual(["Ink", "Colour 2"]);
    expect(palette.colors).toEqual(["#0E0E0E", "#3E46FF"]);

    const image = buildUserItem(input("image"));
    expect(image.cover?.width).toBe(4);
    const video = buildUserItem(input("video"));
    expect(video.cover?.media).toEqual({ root: "store", path: "uploads/u_00000000000000000000000000000001.png" });
    expect(uploadPathsOf(video).sort()).toEqual([
      "uploads/u_00000000000000000000000000000001.png",
      "uploads/u_00000000000000000000000000000002.mp4",
    ]);
  });
});

describe("applyItemPatch", () => {
  it("changes envelope and payload but keeps id, kind, provenance and createdAt", () => {
    const item = buildUserItem(input("recipe"), { now: "2026-12-07T10:00:00.000Z" });
    const next = applyItemPatch(item, { title: "Renamed", payload: { domain: "design", goal: "g", steps: [{ title: "Only" }] } }, "2026-12-07T11:00:00.000Z");
    expect(next.id).toBe(item.id);
    expect(next.kind).toBe("recipe");
    expect(next.createdAt).toBe(item.createdAt);
    expect(next.updatedAt).toBe("2026-12-07T11:00:00.000Z");
    expect(next.title).toBe("Renamed");
    expect(next.kind === "recipe" && next.payload.steps).toHaveLength(1);
  });

  it("rejects a payload of the wrong kind and library items", () => {
    const item = buildUserItem(input("recipe"));
    expect(() => applyItemPatch(item, { payload: { swatches: [{ hex: "#000000" }] } })).toThrow(PatchError);
    const lib = { ...item, provenance: { ...item.provenance, origin: "library" as const } };
    expect(() => applyItemPatch(lib, { title: "x" })).toThrow(/only user items/);
  });

  it("owned cannot lift the rights of an item made from other items (audit #165)", () => {
    const item = buildUserItem(input("recipe"));
    const made = { ...item, provenance: { ...item.provenance, madeFrom: [{ itemId: "i1", part: null, role: "media" as const }] } };
    expect(() => applyItemPatch(made, { owned: true })).toThrow(/rights follow its sources/);
    expect(applyItemPatch(made, { owned: false }).rights.use).not.toBe("owned");
    expect(applyItemPatch(item, { owned: true }).rights.use).toBe("owned");
  });
});

describe("Store user items and saves", () => {
  it("getSave returns one save; deleteItem removes the item, its saves and memberships", () => {
    const s = fixtureStore(join(dir, "a.db"));
    const item = s.putItem(buildUserItem(input("prompt")));
    const b1 = s.createBoard({ title: "One" });
    const b2 = s.createBoard({ title: "Two" });
    const [save] = s.addSaves(b1.id, [item.id, "other"]);
    s.addSaves(b2.id, [item.id]);
    s.addMembership({ kitId: "kit", itemId: item.id, part: null, role: "prompt" });
    expect(s.getSave(save!.id)).toEqual(save);
    expect(s.getSave("nope")).toBeNull();

    expect(s.deleteItem(item.id)).toEqual({ removedSaves: 2 });
    expect(s.getItem(item.id)).toBeNull();
    expect(s.listSaves(b1.id).map((x) => x.itemId)).toEqual(["other"]);
    expect(s.getBoard(b2.id)!.itemCount).toBe(0);
    expect(s.listMemberships("kit")).toEqual([]);
    expect(s.deleteItem(item.id)).toBeNull();
    s.close();
  });
});

describe("uploads", () => {
  it("sniffs type from bytes, not names", () => {
    expect(sniffUpload(PNG)?.ext).toBe("png");
    expect(sniffUpload(MP4)?.kind).toBe("video");
    expect(sniffUpload(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(sniffUpload(new TextEncoder().encode("<html><script>x</script></html>"))).toBeNull();
  });

  it("refuses unknown ISO brands, Matroska and cut-off files", () => {
    const withBrand = (brand: string) => {
      const b = MP4.slice();
      b.set(new TextEncoder().encode(brand), 8);
      return b;
    };
    expect(sniffUpload(withBrand("heic"))).toBeNull();
    expect(sniffUpload(withBrand("M4A "))).toBeNull();
    expect(sniffUpload(withBrand("qt  "))?.ext).toBe("mov");
    expect(sniffUpload(MP4.subarray(0, 30))).toBeNull(); // moov box cut off
    expect(sniffUpload(MP4.subarray(0, 24))).toBeNull(); // no moov at all
    expect(sniffUpload(PNG.subarray(0, 33))).toBeNull(); // no IEND
    const ebml = (docType: string) =>
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x80 | docType.length, ...new TextEncoder().encode(docType), 0, 0]);
    expect(sniffUpload(ebml("webm"))?.ext).toBe("webm");
    expect(sniffUpload(ebml("matroska"))).toBeNull();
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    expect(sniffUpload(jpeg)?.ext).toBe("jpg");
    expect(sniffUpload(jpeg.subarray(0, 20))).toBeNull();
  });

  it("saves under uploads/ with a server name and deletes only upload paths", () => {
    const store=fixtureStore(join(dir,"a.db"));
    const up = saveUpload(PNG,store);
    expect(up.path).toMatch(/^uploads\/u_[0-9a-f]{32}\.png$/);
    expect(uploadExists(up.path,store)).toBe(true);
    expect(existsSync(join(dir, "store","workspaces","personal", up.path))).toBe(true);
    expect(deleteUploads(["../a.db", up.path],store)).toBe(1);
    expect(uploadExists(up.path,store)).toBe(false);
    expect(existsSync(join(dir, "a.db"))).toBe(true);
    expect(() => saveUpload(new Uint8Array(),store)).toThrow(UploadError);
    store.close();
  });

  it("sweeps day-old uploads that no item uses and keeps used or recent ones (REVIEW.md #29)", () => {
    const store=fixtureStore(join(dir,"a.db"));
    const used = saveUpload(PNG,store).path;
    const orphan = saveUpload(PNG,store).path;
    store.putItem(buildUserItem({kind:"image",title:"Reference",payload:{media:{root:"store",path:used},width:null,height:null}}));
    const day = 24 * 60 * 60 * 1000;
    expect(sweepWorkspaceUploads({db:store.db})).toEqual([]);
    expect(sweepWorkspaceUploads({db:store.db},Date.now()+day+1000)).toEqual(["personal/"+orphan]);
    expect(uploadExists(used,store)).toBe(true);
    expect(uploadExists(orphan,store)).toBe(false);
    store.close();
  });
});

describe("applyItemPatch site-template (audit astra-pkg-data-r1-1)", () => {
  const siteInput = (demoUrl: string, hex: string) =>
    CreateItemInputSchema.parse({ ...CREATE_INPUTS["site-template"], payload: { ...(CREATE_INPUTS["site-template"] as { payload: object }).payload, demoUrl, palette: [{ hex }] } });
  const nextPayload = (demoUrl: string, hex: string) => (siteInput(demoUrl, hex) as { payload: unknown }).payload as never;

  it("moves links[0], provenance.sourceUrl and derived colors to the new demo URL and palette", () => {
    const site = buildUserItem(siteInput("https://old.example/", "#112233"));
    const next = applyItemPatch(site, { payload: nextPayload("https://new.example/", "#AABBCC") });
    expect(next.links[0]).toEqual({ label: "new.example", url: "https://new.example/" });
    expect(next.provenance.sourceUrl).toBe("https://new.example/");
    expect(next.colors).toEqual(["#AABBCC"]);
  });

  it("keeps a server-set sourceUrl and colours the user chose", () => {
    const rights = buildUserItem(siteInput("https://old.example/", "#112233")).rights;
    const saved = buildUserItem(CreateItemInputSchema.parse({ ...siteInput("https://old.example/", "#112233"), colors: ["#445566"] }), {
      origin: { source: "awwwards", sourceUrl: "https://www.awwwards.com/sites/x", sourceMeta: {}, rights },
    });
    const next = applyItemPatch(saved, { payload: nextPayload("https://new.example/", "#AABBCC") });
    expect(next.provenance.sourceUrl).toBe("https://www.awwwards.com/sites/x");
    expect(next.colors).toEqual(["#445566"]);
    expect(next.links[0]!.url).toBe("https://new.example/");
  });
  it("leaves a Made site's Preview link and null source alone when its demo URL was null", () => {
    const site = buildUserItem(siteInput("https://old.example/", "#112233"));
    const made = { ...site, payload: { ...site.payload, demoUrl: null }, links: [{ label: "Preview", url: "/makes/site/m_x/1/index.html" }], provenance: { ...site.provenance, sourceUrl: null } } as typeof site;
    const next = applyItemPatch(made, { payload: nextPayload("https://new.example/", "#AABBCC") });
    expect(next.links).toEqual(made.links);
    expect(next.provenance.sourceUrl).toBeNull();
  });
});
