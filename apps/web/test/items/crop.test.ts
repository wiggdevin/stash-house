// @vitest-environment node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getIdentityStore, getStore, Store, workspaceMediaPath } from "@stash/data";
import { MADE_BOARD_ID, StashItemSchema, UploadResponseSchema, type Rights, type StashItem } from "@stash/schema";
import * as cropRoute from "@/app/api/items/[id]/crop/route";
import * as itemRoute from "@/app/api/items/[id]/route";
import * as itemsRoute from "@/app/api/items/route";
import * as savesRoute from "@/app/api/saves/route";
import * as uploads from "@/app/api/uploads/route";
import { CropError, cropItem, magickDecoder, resolveMagick, type CropDecoder, type CropInput } from "@/library/server/crop";
import { fixtureScope } from "../fixture-store";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const MAGICK = resolveMagick(), pixelIt = !MAGICK && process.env.CI ? it.skip : it;
const avifIt = MAGICK && /^\s*AVIF\b.*\br/m.test(execFileSync(MAGICK, ["-list", "format"]).toString()) ? it : it.skip;
const lib = join(dirname(process.env.STASH_DB!), "library-crop"), base = "http://127.0.0.1:5680";
const req = (path: string, method = "GET", body?: unknown) => new Request(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }), store = () => getStore(fixtureScope());
const RIGHTS: Rights = { use: "educational", educationalUse: true, commercialUse: false, redistribution: false, attribution: "Credit Fixture Studio", note: "Fixture reference only; no commercial use.", basis: "fixture-stamp", setAt: "2026-12-01" };
const STILL_W = 64, STILL_H = 48;
type Px = [number, number, number, number];
const stillPx = (x: number, y: number): Px => [x * 3, y * 5, (x * 7 + y * 11) % 256, 255];

function png(w: number, h: number, pix: (x: number, y: number) => Px): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h), ihdr = Buffer.alloc(13);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(pix(x, y), y * (w * 4 + 1) + 1 + x * 4);
  const chunk = (t: string, d: Buffer) => { const len = Buffer.alloc(4), td = Buffer.concat([Buffer.from(t, "latin1"), d]), crc = Buffer.alloc(4); len.writeUInt32BE(d.length); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const withOrientation = (jpeg: Buffer, o: number) => {
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0])]);
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255]), body, jpeg.subarray(2)]);
};
const rgba = (f: string) => execFileSync(MAGICK!, [f, "-depth", "8", "rgba:-"]);
const dims = (f: string) => execFileSync(MAGICK!, ["identify", "-format", "%w %h", f]).toString();
const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex");
const filePath = (item: StashItem) => workspaceMediaPath(fixtureScope(), (item.payload as { media: { path: string } }).media.path);
const getItem = async (id: string) => ((await (await itemRoute.GET(req(`/api/items/${id}`), ctx(id))).json()) as { item: StashItem }).item;
const box = (over: Partial<CropInput> = {}): CropInput => ({ x: 40, y: 30, width: 12, height: 9, sourceWidth: STILL_W, sourceHeight: STILL_H, sourceUpdatedAt: null, ...over });
function residue() {
  const db = getIdentityStore().db, dir = workspaceMediaPath(fixtureScope(), "uploads");
  const n = (t: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n);
  return { items: n("items"), uploads: n("uploads"), saves: n("saves"), files: existsSync(dir) ? readdirSync(dir).sort() : [], temps: readdirSync(tmpdir()).filter((f) => f.startsWith("stash-crop-")) };
}
async function refused(id: string, body: unknown, status: number, error?: RegExp) {
  const before = residue(), res = await cropRoute.POST(req(`/api/items/${id}/crop`, "POST", body), ctx(id)), json = (await res.json()) as { error: string };
  expect(res.status, JSON.stringify(json)).toBe(status);
  if (error) expect(json.error).toMatch(error);
  expect(residue()).toEqual(before);
}
async function cropOk(id: string, body: CropInput): Promise<StashItem> {
  const res = await cropRoute.POST(req(`/api/items/${id}/crop`, "POST", body), ctx(id));
  expect(res.status).toBe(201);
  return StashItemSchema.parse(((await res.json()) as { item: unknown }).item);
}
async function uploadPng(bytes: Buffer): Promise<string> {
  const form = new FormData(); form.set("file", new Blob([new Uint8Array(bytes)]), "still.png");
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
  const dir = join(lib, "crop"); mkdirSync(dir, { recursive: true }); vi.stubEnv("TMPDIR", dir);
  writeFileSync(join(dir, "still.png"), png(STILL_W, STILL_H, stillPx));
  writeFileSync(join(dir, "vector.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>');
  writeFileSync(join(dir, "fake.png"), Buffer.from("not a png at all, just text"));
  if (MAGICK) {
    execFileSync(MAGICK, ["-size", "20x20", "xc:#ff0000", "-size", "20x20", "xc:#0000ff", "+append", "-quality", "95", "jpeg:" + join(dir, "plain.jpg")]);
    writeFileSync(join(dir, "rot.jpg"), withOrientation(readFileSync(join(dir, "plain.jpg")), 6));
  }
  const row = (id: string, file: string | null, over: Record<string, unknown> = {}) => ({ id, source: "fixture-studio", boards: [], title: `Fixture ${id}`, tags: ["type:logo"], kind: "image", file, remote: null, poster: null, width: STILL_W, height: STILL_H, sourceUrl: `https://example.test/${id}`, rights: RIGHTS, ...over });
  writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [row("lib-still", "crop/still.png"), ...(MAGICK ? [row("lib-rot", "crop/rot.jpg", { width: 40, height: 20 })] : []), row("lib-remote", null, { remote: "https://example.test/remote.png" }), row("lib-svg", "crop/vector.svg"), row("lib-fake", "crop/fake.png"), row("lib-gif", "crop/still.png", { kind: "gif" })] }));
  vi.stubEnv("STASH_DATA_HOME", lib);
});
afterAll(() => vi.unstubAllEnvs());

describe("crop pixels & refusals", () => {
  pixelIt("saves exact pixels, respects page offsets, chains crops with locked rights, handles EXIF orientation, and saves to board", async () => {
    const libFile = join(lib, "crop", "still.png"), hash = sha(libFile), originalBefore = await getItem("lib-still");
    const crop = await cropOk("lib-still", box());
    expect(crop.provenance).toMatchObject({ origin: "derived", source: originalBefore.provenance.source, sourceUrl: "https://example.test/lib-still", derivedFrom: { itemId: "lib-still", part: null }, sourceMeta: { crop: { x: 40, y: 30, width: 12, height: 9, sourceWidth: STILL_W, sourceHeight: STILL_H }, cropOfItemId: "lib-still" } });
    expect([crop.rights, dims(filePath(crop)), sha(libFile), residue().temps]).toEqual([RIGHTS, "12 9", hash, []]);
    const got = rgba(filePath(crop));
    for (let y = 0; y < 9; y++) for (let x = 0; x < 12; x++) expect([...got.subarray((y * 12 + x) * 4, (y * 12 + x) * 4 + 4)]).toEqual(stillPx(40 + x, 30 + y));

    const offsetStill = await userImage(await uploadPng(execFileSync(MAGICK!, [libFile, "-page", "+8+4", "png:-"])), STILL_W, STILL_H);
    expect([...rgba(filePath(await cropOk(offsetStill.id, box({ sourceUpdatedAt: offsetStill.updatedAt })))).subarray(0, 4)]).toEqual(stillPx(40, 30));

    const first = await cropOk("lib-still", box({ x: 8, y: 4, width: 32, height: 24 }));
    const second = await cropOk(first.id, box({ x: 10, y: 6, width: 8, height: 8, sourceWidth: 32, sourceHeight: 24, sourceUpdatedAt: first.updatedAt }));
    expect(second.provenance).toMatchObject({ derivedFrom: { itemId: first.id, part: null }, sourceMeta: { cropOfItemId: "lib-still" } });
    expect([...rgba(filePath(second)).subarray(0, 4)]).toEqual(stillPx(18, 10));
    expect((await itemRoute.PATCH(req(`/api/items/${second.id}`, "PATCH", { owned: true }), ctx(second.id))).status).toBe(400);
    expect((await getItem(second.id)).rights).toEqual(RIGHTS);

    await refused("lib-rot", box({ x: 6, y: 4, width: 8, height: 8, sourceWidth: 40, sourceHeight: 20 }), 409, /20 x 40/);
    const top = await cropOk("lib-rot", box({ x: 6, y: 4, width: 8, height: 8, sourceWidth: 20, sourceHeight: 40 }));
    const bottom = await cropOk("lib-rot", box({ x: 6, y: 28, width: 8, height: 8, sourceWidth: 20, sourceHeight: 40 }));
    const near = (p: Buffer, rgb: number[]) => rgb.every((v, i) => Math.abs(p[i]! - v) < 40);
    expect([near(rgba(filePath(top)).subarray(4 * 36), [255, 0, 0]), near(rgba(filePath(bottom)).subarray(4 * 36), [0, 0, 255])]).toEqual([true, true]);
    expect(execFileSync(MAGICK!, ["identify", "-format", "%[orientation]", filePath(bottom)]).toString()).toMatch(/^(TopLeft|Undefined)$/);

    const path = await uploadPng(png(STILL_W, STILL_H, stillPx)), still = await userImage(path, STILL_W, STILL_H), uploadBytes = sha(workspaceMediaPath(fixtureScope(), path)), board = store().createBoard({ title: "Crops" });
    const saved = await cropOk(still.id, box({ x: 2, y: 3, width: 5, height: 6, sourceUpdatedAt: still.updatedAt, boardId: board.id }));
    expect((((await (await savesRoute.GET(req(`/api/saves?boardId=${board.id}`))).json()) as { saves: { itemId: string }[] }).saves).map((s) => s.itemId)).toEqual([saved.id]);
    expect((await itemRoute.DELETE(req(`/api/items/${saved.id}`, "DELETE"), ctx(saved.id))).status).toBe(200);
    expect([existsSync(filePath(saved)), sha(workspaceMediaPath(fixtureScope(), path))]).toEqual([false, uploadBytes]);
  });

  avifIt("crops an AVIF still into a PNG with the pixels of the chosen area", async () => {
    const avif = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#0000ff" } })
      .composite([{ input: await sharp({ create: { width: 32, height: 48, channels: 3, background: "#ff0000" } }).png().toBuffer(), left: 0, top: 0 }]).avif({ quality: 95 }).toBuffer();
    const still = await userImage(await uploadPng(avif), 64, 48);
    expect((still.payload as { media: { path: string } }).media.path).toMatch(/\.avif$/);
    for (const [x, rgb] of [[4, [255, 0, 0]], [44, [0, 0, 255]]] as const) {
      const file = filePath(await cropOk(still.id, box({ x, y: 8, width: 12, height: 9, sourceUpdatedAt: still.updatedAt })));
      expect([file.endsWith(".png"), dims(file)]).toEqual([true, "12 9"]);
      const px = rgba(file).subarray(4 * 54); rgb.forEach((v, i) => expect(Math.abs(px[i]! - v)).toBeLessThan(40));
    }
  });

  it("refuses bad inputs, bounds, media kinds, stale versions, invalid boards, mid-decode races, rollback, and concurrency limit", async () => {
    for (const body of [{}, box({ x: 1.5 }), box({ width: 0 }), box({ x: -1 }), { ...box(), extra: 1 }, box({ sourceWidth: 0 }), "nope"]) await refused("lib-still", body, 400);
    expect((await cropRoute.POST(new Request(base + "/api/items/lib-still/crop", { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(box()) }), ctx("lib-still"))).status).toBe(400);
    for (const [id, b, st, re] of [
      ["lib-still", box({ x: 60, width: 5 }), 400, /outside/], ["lib-still", box({ y: 40, height: 9 }), 400, /outside/], ["lib-still", box({ width: 3 }), 400, /at least/],
      ["lib-missing", box(), 404], ["lib-remote", box(), 422, /remote/], ["lib-svg", box(), 422], ["lib-fake", box(), 422], ["lib-gif", box(), 422, /still/],
      ["lib-still", box({ sourceUpdatedAt: "2026-01-01T00:00:00.000Z" }), 409], ["lib-still", box({ boardId: "b_unknown" }), 404, /board/], ["lib-still", box({ boardId: MADE_BOARD_ID }), 409, /Made/],
    ] as [string, CropInput, number, RegExp?][]) await refused(id, b, st, re);
    const promptId = ((await (await itemsRoute.POST(req("/api/items", "POST", { kind: "prompt", title: "Not a still", payload: { text: "p" } }))).json()) as { item: StashItem }).item.id;
    await refused(promptId, box(), 422, /still/);
    const userStill = async () => userImage(await uploadPng(png(16, 16, stillPx)), 16, 16);
    const still = await userStill();
    await refused(still.id, box({ x: 0, y: 0, width: 8, height: 8, sourceWidth: 16, sourceHeight: 16, sourceUpdatedAt: null }), 409);
    const db = getIdentityStore().db, uid = fixtureScope().userId!;
    db.prepare("INSERT OR IGNORE INTO workspaces VALUES ('crop-other','Other',0)").run();
    db.prepare("INSERT OR IGNORE INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('crop-other',?,'owner',0,0)").run(uid);
    await refused("lib-still", box({ boardId: new Store({ workspaceId: "crop-other", userId: uid }, db).createBoard({ title: "Not yours" }).id }), 404, /board/);

    const fake = (over: Partial<CropDecoder> = {}): CropDecoder => ({ probe: async (f) => (f.endsWith("crop.png") ? { width: 8, height: 8 } : { width: 16, height: 16 }), crop: async (_f, _c, _r, out) => writeFileSync(out, png(8, 8, stillPx)), ...over });
    const input = (it: StashItem, over: Partial<CropInput> = {}): CropInput => ({ x: 4, y: 4, width: 8, height: 8, sourceWidth: 16, sourceHeight: 16, sourceUpdatedAt: it.updatedAt, ...over });
    const expectRefusal = async (run: () => Promise<unknown>, status: number) => { const b = residue(), e = await run().then(() => null, (x: unknown) => x); expect(e).toBeInstanceOf(CropError); expect([(e as CropError).status, residue()]).toEqual([status, b]); };

    expect((await cropItem(store(), still.id, input(still), fake())).item.provenance.derivedFrom).toEqual({ itemId: still.id, part: null });
    const s1 = await userStill(), s2 = await userStill(), s3 = await userStill(), b3 = store().createBoard({ title: "Going away" });
    await expectRefusal(() => cropItem(store(), s1.id, input(s1), fake({ crop: async (_f, _c, _r, out) => { store().putItem({ ...s1, title: "Renamed", updatedAt: new Date(Date.now() + 1000).toISOString() }); writeFileSync(out, png(8, 8, stillPx)); } })), 409);
    await expectRefusal(() => cropItem(store(), s2.id, input(s2), fake({ crop: async (_f, _c, _r, out) => { writeFileSync(filePath(s2), png(16, 16, () => [1, 2, 3, 255])); writeFileSync(out, png(8, 8, stillPx)); } })), 409);
    await expectRefusal(() => cropItem(store(), s3.id, input(s3, { boardId: b3.id }), fake({ crop: async (_f, _c, _r, out) => { store().deleteBoard(b3.id); writeFileSync(out, png(8, 8, stillPx)); } })), 404);
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({ probe: async () => ({ width: 1, height: 1 }) })), 409);
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({ probe: async (f) => (f.endsWith("crop.png") ? { width: 1, height: 1 } : { width: 16, height: 16 }) })), 422);
    await expectRefusal(() => cropItem(store(), still.id, input(still), fake({ crop: async () => { throw new Error("boom"); } })), 422);
    await expectRefusal(() => cropItem(store(), still.id, input(still), magickDecoder(null)), 503);

    const bFail = store().createBoard({ title: "Write fails" }), spy = vi.spyOn(Store.prototype, "addSaves").mockImplementationOnce(() => { throw new Error("disk full"); }), before = residue();
    await expect(cropItem(store(), still.id, input(still, { boardId: bFail.id }), fake())).rejects.toThrow("disk full");
    spy.mockRestore(); expect(residue()).toEqual(before);

    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    const slow = fake({ crop: async (_f, _c, _r, out) => { await gate; writeFileSync(out, png(8, 8, stillPx)); } });
    const [a, b] = [cropItem(store(), still.id, input(still), slow), cropItem(store(), still.id, input(still), slow)];
    await vi.waitFor(() => expect(readdirSync(tmpdir()).filter((f) => f.startsWith("stash-crop-"))).toHaveLength(2));
    expect(((await cropItem(store(), still.id, input(still), slow).then(() => null, (e: unknown) => e)) as CropError).status).toBe(429);
    release(); await Promise.all([a, b]); expect(residue().temps).toEqual([]);
  });
});
