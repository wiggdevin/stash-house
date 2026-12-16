// @vitest-environment node
/**
 * POST /api/items/:id/crop (team request #5) on a synthetic library and a temp store. Pixel cases run ImageMagick 7
 * (`magick`); CI installs none, so they skip there and fail loudly anywhere else without it. Guard, race, failed-write
 * and no-decoder cases inject the decoder and run everywhere.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getIdentityStore, getStore, Store, workspaceMediaPath } from "@stash/data";
import { MADE_BOARD_ID, StashItemSchema, UploadResponseSchema, type Rights, type StashItem } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import * as cropRoute from "@/app/api/items/[id]/crop/route";
import * as itemRoute from "@/app/api/items/[id]/route";
import * as itemsRoute from "@/app/api/items/route";
import * as uploads from "@/app/api/uploads/route";
import * as savesRoute from "@/app/api/saves/route";
import { CropError, cropItem, magickDecoder, resolveMagick, type CropDecoder, type CropInput } from "@/library/server/crop";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const MAGICK = resolveMagick();
const pixelIt = !MAGICK && process.env.CI ? it.skip : it;

const lib = join(dirname(process.env.STASH_DB!), "library-crop");
const base = "http://127.0.0.1:5680";
const req = (path: string, method = "GET", body?: unknown) =>
  new Request(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const store = () => getStore(fixtureScope());

const RIGHTS: Rights = {
  use: "educational", educationalUse: true, commercialUse: false, redistribution: false,
  attribution: "Credit Fixture Studio", note: "Fixture reference only; no commercial use.", basis: "fixture-stamp", setAt: "2026-12-01",
};

// ---- synthetic PNG (no decoder needed to make it) -------------------------------------------------------------
type Px = [number, number, number, number];
function png(w: number, h: number, pix: (x: number, y: number) => Px): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) raw.set(pix(x, y), y * (w * 4 + 1) + 1 + x * 4);
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** Every pixel is unique, so an off-by-one or a mirrored crop cannot pass. */
const STILL_W = 64, STILL_H = 48;
const stillPx = (x: number, y: number): Px => [x * 3, y * 5, (x * 7 + y * 11) % 256, 255];

/** A JPEG with an EXIF APP1 orientation tag spliced in after SOI (magick -orient does not write one). */
function withOrientation(jpeg: Buffer, orientation: number): Buffer {
  const tiff = Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const seg = Buffer.concat([Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  return Buffer.concat([jpeg.subarray(0, 2), seg, jpeg.subarray(2)]);
}
const rgba = (file: string) => execFileSync(MAGICK!, [file, "-depth", "8", "rgba:-"]);
const dims = (file: string) => execFileSync(MAGICK!, ["identify", "-format", "%w %h", file]).toString();
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

// ---- residue -------------------------------------------------------------------------------------------------
function residue() {
  const db = getIdentityStore().db;
  const n = (t: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  const dir = workspaceMediaPath(fixtureScope(), "uploads");
  return {
    items: n("items"), uploads: n("uploads"), saves: n("saves"),
    files: existsSync(dir) ? readdirSync(dir).sort() : [],
    temps: readdirSync(tmpdir()).filter((f) => f.startsWith("stash-crop-")),
  };
}
async function refused(id: string, body: unknown, status: number, error?: RegExp) {
  const before = residue();
  const res = await cropRoute.POST(req(`/api/items/${id}/crop`, "POST", body), ctx(id));
  const json = (await res.json()) as { error: string };
  expect(res.status, JSON.stringify(json)).toBe(status);
  expect(typeof json.error).toBe("string");
  if (error) expect(json.error).toMatch(error);
  expect(residue()).toEqual(before);
}
async function cropOk(id: string, body: CropInput): Promise<StashItem> {
  const res = await cropRoute.POST(req(`/api/items/${id}/crop`, "POST", body), ctx(id));
  const json = await res.json();
  expect(res.status, JSON.stringify(json)).toBe(201);
  return StashItemSchema.parse((json as { item: unknown }).item);
}
const filePath = (item: StashItem) => workspaceMediaPath(fixtureScope(), (item.payload as { media: { path: string } }).media.path);
const getItem = async (id: string) => ((await (await itemRoute.GET(req(`/api/items/${id}`), ctx(id))).json()) as { item: StashItem }).item;

async function uploadPng(bytes: Buffer): Promise<string> {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(bytes)]), "still.png");
  const res = await uploads.POST(new Request(base + "/api/uploads", { method: "POST", body: form }));
  expect(res.status).toBe(201);
  return UploadResponseSchema.parse(await res.json()).media.path;
}
async function userImage(path: string, w: number, h: number): Promise<StashItem> {
  const res = await itemsRoute.POST(req("/api/items", "POST", { kind: "image", title: "User still", payload: { media: { root: "store", path }, width: w, height: h } }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { item: StashItem }).item;
}

beforeAll(() => {
  mkdirSync(join(lib, "crop"), { recursive: true });
  vi.stubEnv("TMPDIR", join(lib, "crop"));
  writeFileSync(join(lib, "crop", "still.png"), png(STILL_W, STILL_H, stillPx));
  writeFileSync(join(lib, "crop", "vector.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>');
  writeFileSync(join(lib, "crop", "fake.png"), Buffer.from("not a png at all, just text"));
  if (MAGICK) {
    // 40 x 20 stored: left half red, right half blue. EXIF 6 (RightTop) shows it 20 x 40: red on top, blue below.
    const dir = join(lib, "crop");
    execFileSync(MAGICK, ["-size", "20x20", "xc:#ff0000", "-size", "20x20", "xc:#0000ff", "+append", "-quality", "95", "jpeg:" + join(dir, "plain.jpg")]);
    writeFileSync(join(dir, "rot.jpg"), withOrientation(readFileSync(join(dir, "plain.jpg")), 6));
  }
  const row = (id: string, file: string | null, over: Record<string, unknown> = {}) => ({
    id, source: "fixture-studio", boards: [], title: `Fixture ${id}`, tags: ["type:logo"], kind: "image", file, remote: null, poster: null,
    width: STILL_W, height: STILL_H, sourceUrl: `https://example.test/${id}`, rights: RIGHTS, ...over,
  });
  writeFileSync(join(lib, "library.json"), JSON.stringify({
    version: 1, generated: "fixture", boards: [], items: [
      row("lib-still", "crop/still.png"),
      ...(MAGICK ? [row("lib-rot", "crop/rot.jpg", { width: 40, height: 20 })] : []),
      row("lib-remote", null, { remote: "https://example.test/remote.png" }),
      row("lib-svg", "crop/vector.svg"),
      row("lib-fake", "crop/fake.png"),
      row("lib-gif", "crop/still.png", { kind: "gif" }),
    ],
  }));
  vi.stubEnv("STASH_DATA_HOME", lib);
});
afterAll(() => vi.unstubAllEnvs());

const box = (over: Partial<CropInput> = {}): CropInput => ({ x: 40, y: 30, width: 12, height: 9, sourceWidth: STILL_W, sourceHeight: STILL_H, sourceUpdatedAt: null, ...over });

describe("crop pixels", () => {
  pixelIt("saves an off-centre crop with the exact source pixels and leaves the original untouched", async () => {
    const libFile = join(lib, "crop", "still.png");
    const hash = sha(libFile);
    const originalBefore = await getItem("lib-still");
    const crop = await cropOk("lib-still", box());

    expect(crop.kind).toBe("image");
    expect(crop.provenance).toMatchObject({
      origin: "derived", source: originalBefore.provenance.source, sourceUrl: "https://example.test/lib-still",
      derivedFrom: { itemId: "lib-still", part: null },
      sourceMeta: { crop: { x: 40, y: 30, width: 12, height: 9, sourceWidth: STILL_W, sourceHeight: STILL_H }, cropOfItemId: "lib-still" },
    });
    expect(crop.rights).toEqual(RIGHTS);
    expect(crop.payload).toMatchObject({ media: { root: "store" }, width: 12, height: 9 });

    const file = filePath(crop);
    expect(readFileSync(file).subarray(1, 4).toString()).toBe("PNG");
    expect(dims(file)).toBe("12 9");
    const got = rgba(file);
    for (let y = 0; y < 9; y++) for (let x = 0; x < 12; x++) {
      expect([...got.subarray((y * 12 + x) * 4, (y * 12 + x) * 4 + 4)], `pixel ${x},${y}`).toEqual(stillPx(40 + x, 30 + y));
    }
    // The original is the same bytes and record; the crop is its own item and file.
    expect(sha(libFile)).toBe(hash);
    expect(await getItem("lib-still")).toEqual(originalBefore);
    expect(await getItem(crop.id)).toEqual(crop);
    expect(residue().temps).toEqual([]);
  });

  pixelIt("measures from the visible PNG pixels even when the file has a page offset", async () => {
    const bytes = execFileSync(MAGICK!, [join(lib, "crop", "still.png"), "-page", "+8+4", "png:-"]);
    const still = await userImage(await uploadPng(bytes), STILL_W, STILL_H);
    const crop = await cropOk(still.id, box({ sourceUpdatedAt: still.updatedAt }));
    expect([...rgba(filePath(crop)).subarray(0, 4)]).toEqual(stillPx(40, 30));
  });

  pixelIt("a crop of a crop keeps the rights, source and links, and cannot be patched to weaker rights", async () => {
    const first = await cropOk("lib-still", box({ x: 8, y: 4, width: 32, height: 24 }));
    const second = await cropOk(first.id, box({ x: 10, y: 6, width: 8, height: 8, sourceWidth: 32, sourceHeight: 24, sourceUpdatedAt: first.updatedAt }));
    expect(second.rights).toEqual(RIGHTS);
    expect(second.links).toEqual(first.links);
    expect(second.provenance).toMatchObject({
      origin: "derived", source: first.provenance.source, sourceUrl: "https://example.test/lib-still",
      derivedFrom: { itemId: first.id, part: null }, sourceMeta: { cropOfItemId: "lib-still" },
    });
    const got = rgba(filePath(second));
    expect([...got.subarray(0, 4)]).toEqual(stillPx(18, 10));
    const res = await itemRoute.PATCH(req(`/api/items/${second.id}`, "PATCH", { owned: true }), ctx(second.id));
    expect(res.status).toBe(400);
    expect((await getItem(second.id)).rights).toEqual(RIGHTS);
  });

  pixelIt("crops a rotated JPEG in its EXIF orientation and refuses un-oriented coordinates", async () => {
    // Stored 40 x 20; shown 20 x 40. Bounds given in stored pixels are stale.
    await refused("lib-rot", box({ x: 6, y: 4, width: 8, height: 8, sourceWidth: 40, sourceHeight: 20 }), 409, /20 x 40/);
    const top = await cropOk("lib-rot", box({ x: 6, y: 4, width: 8, height: 8, sourceWidth: 20, sourceHeight: 40 }));
    const bottom = await cropOk("lib-rot", box({ x: 6, y: 28, width: 8, height: 8, sourceWidth: 20, sourceHeight: 40 }));
    expect(dims(filePath(bottom))).toBe("8 8");
    const near = (p: Buffer, rgb: number[]) => rgb.every((v, i) => Math.abs(p[i]! - v) < 40);
    const t = rgba(filePath(top)), b = rgba(filePath(bottom));
    expect(near(t.subarray(4 * 36), [255, 0, 0]), "top is red").toBe(true);
    expect(near(b.subarray(4 * 36), [0, 0, 255]), "bottom is blue").toBe(true);
    // The output carries no EXIF orientation that would turn it again.
    expect(execFileSync(MAGICK!, ["identify", "-format", "%[orientation]", filePath(bottom)]).toString()).toMatch(/^(TopLeft|Undefined)$/);
  });

  pixelIt("crops a user's own upload and saves it to a user board in the same request", async () => {
    const path = await uploadPng(png(STILL_W, STILL_H, stillPx));
    const still = await userImage(path, STILL_W, STILL_H);
    const uploadBytes = sha(workspaceMediaPath(fixtureScope(), path));
    const board = store().createBoard({ title: "Crops" });
    const crop = await cropOk(still.id, box({ x: 2, y: 3, width: 5, height: 6, sourceUpdatedAt: still.updatedAt, boardId: board.id }));
    expect(crop.provenance.derivedFrom).toEqual({ itemId: still.id, part: null });
    expect(crop.rights).toEqual(still.rights);
    expect([...rgba(filePath(crop)).subarray(0, 4)]).toEqual(stillPx(2, 3));
    const saves = (await (await savesRoute.GET(req(`/api/saves?boardId=${board.id}`))).json()) as { saves: { itemId: string }[] };
    expect(saves.saves.map((s) => s.itemId)).toEqual([crop.id]);
    const listed = async (q: string) => ((await (await itemsRoute.GET(req(`/api/items?${q}`))).json()) as { items: { id: string; origin: string }[] }).items;
    expect((await listed(`board=${board.id}`)).map((i) => [i.id, i.origin])).toEqual([[crop.id, "derived"]]);
    expect((await listed("q=User%20still%20(crop)")).map((i) => i.id)).toContain(crop.id);
    expect(sha(workspaceMediaPath(fixtureScope(), path))).toBe(uploadBytes);
    expect(await getItem(still.id)).toEqual(still);
    // Deleting the crop leaves the original's file and record.
    expect((await itemRoute.DELETE(req(`/api/items/${crop.id}`, "DELETE"), ctx(crop.id))).status).toBe(200);
    expect(existsSync(filePath(crop))).toBe(false);
    expect(sha(workspaceMediaPath(fixtureScope(), path))).toBe(uploadBytes);
  });
});

describe("crop refusals leave no residue", () => {
  it("refuses malformed bodies", async () => {
    for (const body of [
      {}, box({ x: 1.5 }), box({ width: 0 }), box({ x: -1 }), { ...box(), extra: 1 },
      box({ sourceWidth: 0 }), "nope",
    ]) await refused("lib-still", body, 400);
    const before = residue();
    const res = await cropRoute.POST(new Request(base + "/api/items/lib-still/crop", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(box()) }), ctx("lib-still"));
    expect(res.status).toBe(400);
    expect(residue()).toEqual(before);
  });

  it("refuses boxes outside the image or too small", async () => {
    await refused("lib-still", box({ x: 60, width: 5 }), 400, /outside/);
    await refused("lib-still", box({ y: 40, height: 9 }), 400, /outside/);
    await refused("lib-still", box({ width: 3 }), 400, /at least/);
  });

  it("refuses unknown, remote, svg, mislabelled, gif and non-image items", async () => {
    await refused("lib-missing", box(), 404);
    await refused("lib-remote", box(), 422, /remote/);
    await refused("lib-svg", box(), 422);
    await refused("lib-fake", box(), 422);
    await refused("lib-gif", box(), 422, /still/);
    const recipe = await itemsRoute.POST(req("/api/items", "POST", { kind: "prompt", title: "Not a still", payload: { text: "a prompt" } }));
    expect(recipe.status).toBe(201);
    const id = ((await recipe.json()) as { item: StashItem }).item.id;
    await refused(id, box(), 422, /still/);
  });

  it("refuses a stale source", async () => {
    await refused("lib-still", box({ sourceUpdatedAt: "2026-01-01T00:00:00.000Z" }), 409);
    const path = await uploadPng(png(16, 16, stillPx));
    const still = await userImage(path, 16, 16);
    await refused(still.id, box({ x: 0, y: 0, width: 8, height: 8, sourceWidth: 16, sourceHeight: 16, sourceUpdatedAt: null }), 409);
  });

  it("refuses unknown, Made and other-workspace boards", async () => {
    await refused("lib-still", box({ boardId: "b_unknown" }), 404, /board/);
    await refused("lib-still", box({ boardId: MADE_BOARD_ID }), 409, /Made/);
    const scope = fixtureScope();
    const db = getIdentityStore().db;
    db.prepare("INSERT OR IGNORE INTO workspaces VALUES ('crop-other','Other',0)").run();
    db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('crop-other',?,'owner',0,0)").run(scope.userId!);
    const foreign = new Store({ workspaceId: "crop-other", userId: scope.userId! }, db).createBoard({ title: "Not yours" });
    await refused("lib-still", box({ boardId: foreign.id }), 404, /board/);
  });
});

describe("crop races, failures and limits (injected decoder)", () => {
  const fake = (over: Partial<CropDecoder> = {}): CropDecoder => ({
    probe: async (file) => (file.endsWith("crop.png") ? { width: 8, height: 8 } : { width: 16, height: 16 }),
    crop: async (_f, _c, _r, out) => writeFileSync(out, png(8, 8, stillPx)),
    ...over,
  });
  async function userStill() {
    const path = await uploadPng(png(16, 16, stillPx));
    return userImage(path, 16, 16);
  }
  const input = (it: StashItem, over: Partial<CropInput> = {}): CropInput =>
    ({ x: 4, y: 4, width: 8, height: 8, sourceWidth: 16, sourceHeight: 16, sourceUpdatedAt: it.updatedAt, ...over });
  async function expectRefusal(run: () => Promise<unknown>, status: number) {
    const before = residue();
    const e = await run().then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(CropError);
    expect((e as CropError).status).toBe(status);
    expect(residue()).toEqual(before);
  }

  it("works end to end with a fake decoder (baseline for the cases below)", async () => {
    const still = await userStill();
    const { item } = await cropItem(store(), still.id, input(still), fake());
    expect(item.provenance.derivedFrom).toEqual({ itemId: still.id, part: null });
  });

  it("refuses when the original item changes during the decode", async () => {
    const still = await userStill();
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({
      crop: async (_f, _c, _r, out) => {
        store().putItem({ ...still, title: "Renamed meanwhile", updatedAt: new Date(Date.now() + 1000).toISOString() });
        writeFileSync(out, png(8, 8, stillPx));
      },
    })), 409);
  });

  it("refuses when the original file changes during the decode", async () => {
    const still = await userStill();
    const file = workspaceMediaPath(fixtureScope(), (still.payload as { media: { path: string } }).media.path);
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({
      crop: async (_f, _c, _r, out) => {
        writeFileSync(file, png(16, 16, () => [1, 2, 3, 255]));
        writeFileSync(out, png(8, 8, stillPx));
      },
    })), 409);
  });

  it("refuses when the board is deleted during the decode", async () => {
    const still = await userStill();
    const board = store().createBoard({ title: "Going away" });
    await expectRefusal(() => cropItem(store(), still.id, input(still, { boardId: board.id }), fake({
      crop: async (_f, _c, _r, out) => {
        store().deleteBoard(board.id);
        writeFileSync(out, png(8, 8, stillPx));
      },
    })), 404);
  });

  it("refuses a decoder result of the wrong size, a failed decode and a missing decoder", async () => {
    const still = await userStill();
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({ probe: async () => ({ width: 1, height: 1 }) })), 409);
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({
      probe: async (file) => (file.endsWith("crop.png") ? { width: 1, height: 1 } : { width: 16, height: 16 }),
    })), 422);
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({ crop: async () => { throw new Error("decoder crashed"); } })), 422);
    await expectRefusal(() => cropItem(store(), still.id, input(still), magickDecoder(null)), 503);
  });

  it("rolls back and removes the new file when the write fails", async () => {
    const still = await userStill();
    const board = store().createBoard({ title: "Write fails" });
    const spy = vi.spyOn(Store.prototype, "addSaves").mockImplementationOnce(() => { throw new Error("disk full"); });
    const before = residue();
    await expect(cropItem(store(), still.id, input(still, { boardId: board.id }), fake())).rejects.toThrow("disk full");
    spy.mockRestore();
    expect(residue()).toEqual(before);
  });

  it("limits concurrent image work", async () => {
    const still = await userStill();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = fake({ crop: async (_f, _c, _r, out) => { await gate; writeFileSync(out, png(8, 8, stillPx)); } });
    const a = cropItem(store(), still.id, input(still), slow);
    const b = cropItem(store(), still.id, input(still), slow);
    await vi.waitFor(() => expect(readdirSync(tmpdir()).filter((f) => f.startsWith("stash-crop-"))).toHaveLength(2));
    const c = await cropItem(store(), still.id, input(still), slow).then(() => null, (e: unknown) => e);
    expect((c as CropError).status).toBe(429);
    release();
    await Promise.all([a, b]);
    expect(residue().temps).toEqual([]);
  });
});
