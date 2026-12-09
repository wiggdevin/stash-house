// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * POST /api/uploads, POST /api/items, PATCH|DELETE /api/items/:id, GET /api/saves?boardId= and GET /api/saves/:id
 * against the real data home (read-only) and a temp user store + upload folder.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CREATABLE_KINDS,
  ItemMutationResponseSchema,
  SaveResponseSchema,
  SavesResponseSchema,
  UploadResponseSchema,
  type CreatableKind,
  type StashItem,
} from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";

const dir = mkdtempSync(join(tmpdir(), "stash-useritems-api-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore } = await import("@stash/data");
const items = await import("@/app/api/items/route");
const item = await import("@/app/api/items/[id]/route");
const uploads = await import("@/app/api/uploads/route");
const boards = await import("@/app/api/boards/route");
const saves = await import("@/app/api/saves/route");
const save = await import("@/app/api/saves/[id]/route");

const base = "http://stash.test";
const send = (path: string, method: string, body?: unknown) =>
  new Request(base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const MP4 = new Uint8Array([
  0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32,
  0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76,
]);

async function upload(bytes: Uint8Array<ArrayBuffer>, name: string) {
  const form = new FormData();
  form.set("file", new Blob([bytes]), name);
  return uploads.POST(new Request(base + "/api/uploads", { method: "POST", body: form }));
}

async function create(body: unknown): Promise<{ status: number; item?: StashItem; saves?: { id: string; boardId: string }[] }> {
  const res = await items.POST(send("/api/items", "POST", body));
  if (res.status !== 201) return { status: res.status };
  const parsed = ItemMutationResponseSchema.parse(await res.json());
  return { status: 201, item: parsed.item, saves: parsed.saves };
}

let pngPath = "";
let mp4Path = "";
const created = new Map<CreatableKind, StashItem>();

/** Valid body for a kind, with image/video pointing at real uploads. */
function validBody(kind: CreatableKind): Record<string, unknown> {
  const body = clone(CREATE_INPUTS[kind]) as unknown as { payload: Record<string, unknown> };
  if (kind === "image") body.payload.media = { root: "store", path: pngPath };
  if (kind === "video") {
    body.payload.media = { root: "store", path: mp4Path };
    body.payload.poster = { root: "store", path: pngPath };
  }
  if (kind === "site-template") {
    const pages = body.payload.pages as { media: { media: unknown } }[];
    pages[0]!.media.media = { root: "store", path: pngPath };
  }
  return body as unknown as Record<string, unknown>;
}

beforeAll(async () => {
  if (!existsSync(join(dataHome(), "library.json"))) {
    throw new Error(`STASH data home missing at ${dataHome()}; these tests need stash-library-data (set STASH_DATA_HOME).`);
  }
  const a = await upload(PNG, "cover.png");
  expect(a.status).toBe(201);
  pngPath = UploadResponseSchema.parse(await a.json()).media.path;
  const b = await upload(MP4, "clip.mp4");
  expect(b.status).toBe(201);
  mp4Path = UploadResponseSchema.parse(await b.json()).media.path;
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/uploads", () => {
  it("stores images and videos by their bytes and rejects other files", async () => {
    expect(pngPath).toMatch(/^uploads\/u_[0-9a-f]{32}\.png$/);
    expect(mp4Path).toMatch(/\.mp4$/);
    expect(existsSync(join(dir, "store", "workspaces", "personal", pngPath))).toBe(true);
    expect((await upload(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "x.png")).status).toBe(415);
    expect((await upload(new Uint8Array(), "x.png")).status).toBe(400);
    const noFile = await uploads.POST(new Request(base + "/api/uploads", { method: "POST", body: new FormData() }));
    expect(noFile.status).toBe(400);
  });
});

describe("POST /api/items", () => {
  for (const kind of CREATABLE_KINDS) {
    it(`creates a ${kind} and serves it back`, async () => {
      const res = await create(validBody(kind));
      expect(res.status).toBe(201);
      const it = res.item!;
      expect(it.kind).toBe(kind);
      expect(it.provenance.origin).toBe("user");
      created.set(kind, it);
      const got = await item.GET(new Request(`${base}/api/items/${it.id}`), ctx(it.id));
      expect(got.status).toBe(200);
      expect(((await got.json()) as { item: StashItem }).item).toEqual(it);
    });

    it(`rejects an invalid ${kind}`, async () => {
      const body = validBody(kind) as { title: string; payload: Record<string, unknown> };
      body.payload = { ...body.payload, unknownKey: true };
      expect((await create(body)).status).toBe(400);
      expect((await create({ ...validBody(kind), title: "" })).status).toBe(400);
      expect((await create({ ...validBody(kind), id: "u_forced" })).status).toBe(400);
    });
  }

  it("rejects kinds a user cannot create and unknown uploads", async () => {
    expect((await create({ kind: "font-family", title: "x", payload: {} })).status).toBe(400);
    const img = validBody("image") as { payload: Record<string, unknown> };
    img.payload.media = { root: "store", path: "uploads/u_ffffffffffffffffffffffffffffffff.png" };
    expect((await create(img)).status).toBe(400);
    const wrong = validBody("image") as { payload: Record<string, unknown> };
    wrong.payload.media = { root: "store", path: mp4Path };
    expect((await create(wrong)).status).toBe(400);
  });

  it("puts new items first in the grid list", async () => {
    const res = await items.GET(new Request(`${base}/api/items?limit=3`));
    const page = (await res.json()) as { items: { id: string; origin: string }[]; pageInfo: { total: number } };
    expect(page.items[0]!.origin).toBe("user");
    expect(page.pageInfo.total).toBe(2640 + created.size);
  });

  it("saves to a user board in the same request; library boards are 404", async () => {
    const bres = await boards.POST(send("/api/boards", "POST", { title: "Recipes" }));
    const board = ((await bres.json()) as { board: { id: string } }).board;
    const res = await create({ ...validBody("recipe"), boardId: board.id });
    expect(res.status).toBe(201);
    expect(res.saves).toHaveLength(1);
    expect(res.saves![0]!.boardId).toBe(board.id);

    const list = await saves.GET(new Request(`${base}/api/saves?boardId=${board.id}`));
    const parsed = SavesResponseSchema.parse(await list.json());
    expect(parsed.saves.map((s) => s.itemId)).toEqual([res.item!.id]);

    const one = await save.GET(new Request(`${base}/api/saves/${res.saves![0]!.id}`), ctx(res.saves![0]!.id));
    expect(SaveResponseSchema.parse(await one.json()).save.itemId).toBe(res.item!.id);
    expect((await save.GET(new Request(`${base}/api/saves/nope`), ctx("nope"))).status).toBe(404);
    expect((await saves.GET(new Request(`${base}/api/saves?boardId=motion`))).status).toBe(404);
    expect((await saves.GET(new Request(`${base}/api/saves`))).status).toBe(400);

    expect((await create({ ...validBody("recipe"), boardId: "motion" })).status).toBe(404);

    // Delete cleans up its saves too.
    const del = await item.DELETE(send(`/api/items/${res.item!.id}`, "DELETE"), ctx(res.item!.id));
    expect(await del.json()).toEqual({ deleted: res.item!.id, removedSaves: 1 });
    const after = SavesResponseSchema.parse(await (await saves.GET(new Request(`${base}/api/saves?boardId=${board.id}`))).json());
    expect(after.saves).toEqual([]);
  });
});

describe("PATCH and DELETE /api/items/:id", () => {
  it("patches envelope and payload of a user item", async () => {
    const recipe = created.get("recipe")!;
    const res = await item.PATCH(
      send(`/api/items/${recipe.id}`, "PATCH", { title: "Renamed", payload: { domain: "design", goal: "One step", steps: [{ title: "Do it" }] } }),
      ctx(recipe.id),
    );
    expect(res.status).toBe(200);
    const next = ItemMutationResponseSchema.parse(await res.json()).item;
    expect(next.title).toBe("Renamed");
    expect(next.id).toBe(recipe.id);
    expect(next.createdAt).toBe(recipe.createdAt);
    expect(next.kind === "recipe" && next.payload.steps.map((s) => s.title)).toEqual(["Do it"]);
  });

  it("rejects bad patches, library items (403) and unknown ids (404)", async () => {
    const recipe = created.get("recipe")!;
    expect((await item.PATCH(send(`/api/items/${recipe.id}`, "PATCH", {}), ctx(recipe.id))).status).toBe(400);
    expect((await item.PATCH(send(`/api/items/${recipe.id}`, "PATCH", { kind: "palette" }), ctx(recipe.id))).status).toBe(400);
    expect((await item.PATCH(send(`/api/items/${recipe.id}`, "PATCH", { payload: { swatches: [] } }), ctx(recipe.id))).status).toBe(400);

    const libId = ((await (await items.GET(new Request(`${base}/api/items?board=motion&limit=1`))).json()) as { items: { id: string }[] }).items[0]!.id;
    expect((await item.PATCH(send(`/api/items/${libId}`, "PATCH", { title: "x" }), ctx(libId))).status).toBe(403);
    expect((await item.DELETE(send(`/api/items/${libId}`, "DELETE"), ctx(libId))).status).toBe(403);
    expect((await item.PATCH(send("/api/items/u_nope", "PATCH", { title: "x" }), ctx("u_nope"))).status).toBe(404);
    expect((await item.DELETE(send("/api/items/u_nope", "DELETE"), ctx("u_nope"))).status).toBe(404);
  });

  it("deletes a user item and its upload files once nothing uses them", async () => {
    const image = created.get("image")!;
    const video = created.get("video")!; // shares the png poster
    const site = created.get("site-template")!; // and so does the site screenshot
    await item.DELETE(send(`/api/items/${site.id}`, "DELETE"), ctx(site.id));
    const r1 = await item.DELETE(send(`/api/items/${image.id}`, "DELETE"), ctx(image.id));
    expect(r1.status).toBe(200);
    expect((await item.GET(new Request(`${base}/api/items/${image.id}`), ctx(image.id))).status).toBe(404);
    expect(existsSync(join(dir, "store", "workspaces", "personal", pngPath))).toBe(true); // still the video's poster
    await item.DELETE(send(`/api/items/${video.id}`, "DELETE"), ctx(video.id));
    expect(existsSync(join(dir, "store", "workspaces", "personal", pngPath))).toBe(false);
    expect(existsSync(join(dir, "store", "workspaces", "personal", mp4Path))).toBe(false);
  });
});
