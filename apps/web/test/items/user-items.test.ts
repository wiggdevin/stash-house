// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CREATABLE_KINDS, ItemMutationResponseSchema, SaveResponseSchema, SavesResponseSchema, UploadResponseSchema, type CreatableKind, type StashItem } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { fixtureScope } from "../fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-useritems-api-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore } = await import("@stash/data");
const [items, item, uploads, boards, saves, save] = await Promise.all([
  import("@/app/api/items/route"), import("@/app/api/items/[id]/route"), import("@/app/api/uploads/route"),
  import("@/app/api/boards/route"), import("@/app/api/saves/route"), import("@/app/api/saves/[id]/route"),
]);

const base = "http://stash.test";
const send = (path: string, method: string, body?: unknown) => new Request(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);

async function upload(bytes: Uint8Array<ArrayBuffer>, name: string) {
  const form = new FormData();
  form.set("file", new Blob([bytes]), name);
  return uploads.POST(new Request(base + "/api/uploads", { method: "POST", body: form }));
}
async function create(body: unknown) {
  const res = await items.POST(send("/api/items", "POST", body));
  if (res.status !== 201) return { status: res.status };
  const parsed = ItemMutationResponseSchema.parse(await res.json());
  return { status: 201, item: parsed.item, saves: parsed.saves };
}

let pngPath = "", mp4Path = "";
const created = new Map<CreatableKind, StashItem>();
function validBody(kind: CreatableKind): Record<string, unknown> {
  const body = structuredClone(CREATE_INPUTS[kind]) as unknown as { payload: Record<string, unknown> };
  if (kind === "image") body.payload.media = { root: "store", path: pngPath };
  if (kind === "video") { body.payload.media = { root: "store", path: mp4Path }; body.payload.poster = { root: "store", path: pngPath }; }
  if (kind === "site-template") (body.payload.pages as { media: { media: unknown } }[])[0]!.media.media = { root: "store", path: pngPath };
  return body as unknown as Record<string, unknown>;
}

beforeAll(async () => {
  if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`STASH data home missing at ${dataHome()}`);
  pngPath = UploadResponseSchema.parse(await (await upload(PNG, "cover.png")).json()).media.path;
  mp4Path = UploadResponseSchema.parse(await (await upload(MP4, "clip.mp4")).json()).media.path;
});
afterAll(() => { getStore(fixtureScope()).close(); rmSync(dir, { recursive: true, force: true }); });

describe("user items & uploads API", () => {
  it("stores sniffed uploads and rejects invalid files", async () => {
    expect(pngPath).toMatch(/^uploads\/u_[0-9a-f]{32}\.png$/);
    expect(mp4Path).toMatch(/\.mp4$/);
    expect(existsSync(join(dir, "store", "workspaces", "personal", pngPath))).toBe(true);
    expect((await upload(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "x.png")).status).toBe(415);
    expect((await upload(new Uint8Array(), "x.png")).status).toBe(400);
    expect((await uploads.POST(new Request(base + "/api/uploads", { method: "POST", body: new FormData() }))).status).toBe(400);
  });

  it.each(CREATABLE_KINDS)("creates, serves, and validates %s", async (kind) => {
    const res = await create(validBody(kind));
    expect(res.status).toBe(201);
    const it = res.item!;
    expect([it.kind, it.provenance.origin]).toEqual([kind, "user"]);
    created.set(kind, it);
    const got = await item.GET(new Request(`${base}/api/items/${it.id}`), ctx(it.id));
    expect(((await got.json()) as { item: StashItem }).item).toEqual(it);

    const bad = validBody(kind) as { payload: Record<string, unknown> };
    bad.payload = { ...bad.payload, unknownKey: true };
    expect((await create(bad)).status).toBe(400);
    expect((await create({ ...validBody(kind), title: "" })).status).toBe(400);
    expect((await create({ ...validBody(kind), id: "u_forced" })).status).toBe(400);
  });

  it("rejects non-creatable kinds/bad uploads, orders user items first, and saves to boards", async () => {
    expect((await create({ kind: "font-family", title: "x", payload: {} })).status).toBe(400);
    expect((await create({ ...validBody("image"), payload: { media: { root: "store", path: "uploads/u_ffffffffffffffffffffffffffffffff.png" } } })).status).toBe(400);
    expect((await create({ ...validBody("image"), payload: { media: { root: "store", path: mp4Path } } })).status).toBe(400);

    const page = (await (await items.GET(new Request(`${base}/api/items?limit=3`))).json()) as { items: { origin: string }[]; pageInfo: { total: number } };
    expect([page.items[0]!.origin, page.pageInfo.total]).toEqual(["user", 2640 + created.size]);

    const board = ((await (await boards.POST(send("/api/boards", "POST", { title: "Recipes" }))).json()) as { board: { id: string } }).board;
    const res = await create({ ...validBody("recipe"), boardId: board.id });
    expect(res.saves?.map((s) => s.boardId)).toEqual([board.id]);
    expect(SavesResponseSchema.parse(await (await saves.GET(new Request(`${base}/api/saves?boardId=${board.id}`))).json()).saves.map((s) => s.itemId)).toEqual([res.item!.id]);
    expect(SaveResponseSchema.parse(await (await save.GET(new Request(`${base}/api/saves/${res.saves![0]!.id}`), ctx(res.saves![0]!.id))).json()).save.itemId).toBe(res.item!.id);
    expect((await save.GET(new Request(`${base}/api/saves/nope`), ctx("nope"))).status).toBe(404);
    expect((await saves.GET(new Request(`${base}/api/saves?boardId=motion`))).status).toBe(404);
    expect((await saves.GET(new Request(`${base}/api/saves`))).status).toBe(400);
    expect((await create({ ...validBody("recipe"), boardId: "motion" })).status).toBe(403);

    expect(await (await item.DELETE(send(`/api/items/${res.item!.id}`, "DELETE"), ctx(res.item!.id))).json()).toEqual({ deleted: res.item!.id, removedSaves: 1 });
    expect(SavesResponseSchema.parse(await (await saves.GET(new Request(`${base}/api/saves?boardId=${board.id}`))).json()).saves).toEqual([]);
  });

  it("patches user items, refuses bad/library/unknown patches, and GC-deletes uploads", async () => {
    const recipe = created.get("recipe")!;
    const patched = await item.PATCH(send(`/api/items/${recipe.id}`, "PATCH", { title: "Renamed", payload: { domain: "design", goal: "One step", steps: [{ title: "Do it" }] } }), ctx(recipe.id));
    expect(patched.status).toBe(200);
    const next = ItemMutationResponseSchema.parse(await patched.json()).item;
    expect([next.title, next.id, next.createdAt]).toEqual(["Renamed", recipe.id, recipe.createdAt]);
    expect(next.kind === "recipe" && next.payload.steps.map((s) => s.title)).toEqual(["Do it"]);

    for (const bad of [{}, { kind: "palette" }, { payload: { swatches: [] } }]) expect((await item.PATCH(send(`/api/items/${recipe.id}`, "PATCH", bad), ctx(recipe.id))).status).toBe(400);
    const libId = ((await (await items.GET(new Request(`${base}/api/items?board=motion&limit=1`))).json()) as { items: { id: string }[] }).items[0]!.id;
    expect((await item.PATCH(send(`/api/items/${libId}`, "PATCH", { title: "x" }), ctx(libId))).status).toBe(403);
    expect((await item.DELETE(send(`/api/items/${libId}`, "DELETE"), ctx(libId))).status).toBe(403);
    expect((await item.PATCH(send("/api/items/u_nope", "PATCH", { title: "x" }), ctx("u_nope"))).status).toBe(404);
    expect((await item.DELETE(send("/api/items/u_nope", "DELETE"), ctx("u_nope"))).status).toBe(404);

    const [img, vid, site] = [created.get("image")!, created.get("video")!, created.get("site-template")!];
    await item.DELETE(send(`/api/items/${site.id}`, "DELETE"), ctx(site.id));
    expect((await item.DELETE(send(`/api/items/${img.id}`, "DELETE"), ctx(img.id))).status).toBe(200);
    expect((await item.GET(new Request(`${base}/api/items/${img.id}`), ctx(img.id))).status).toBe(404);
    expect(existsSync(join(dir, "store", "workspaces", "personal", pngPath))).toBe(true);
    await item.DELETE(send(`/api/items/${vid.id}`, "DELETE"), ctx(vid.id));
    expect(existsSync(join(dir, "store", "workspaces", "personal", pngPath))).toBe(false);
    expect(existsSync(join(dir, "store", "workspaces", "personal", mp4Path))).toBe(false);
  });
});
