// @vitest-environment node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ItemMutationResponseSchema, ItemsPageSchema, UploadResponseSchema, type StashItem } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { fixtureScope } from "../fixture-store";
import { assertLibraryHome, BASE, ctx, initTempEnv, MP4_MIN, PNG_1X1, send } from "./_helpers";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "localhost" }) }));
const env = initTempEnv("stash-review-");
const { dataHome, getStore } = await import("@stash/data");
const { readCapped, rejectForeignCaller } = await import("@/library/server/http");
const { hostAllowed, proxy } = await import("@/proxy");
const { NextRequest } = await import("next/server");
const [items, item, itemDoc, uploads, boards, board, saves, save, storeMedia, SearchPageMod] = await Promise.all([
  import("@/app/api/items/route"), import("@/app/api/items/[id]/route"), import("@/app/api/items/[id]/doc/route"),
  import("@/app/api/uploads/route"), import("@/app/api/boards/route"), import("@/app/api/boards/[id]/route"),
  import("@/app/api/saves/route"), import("@/app/api/saves/[id]/route"), import("@/app/media/store/[...path]/route"),
  import("@/app/(library)/(browse)/search/page"),
]);

async function upload(bytes: Uint8Array<ArrayBuffer>) {
  const form = new FormData(); form.set("file", new Blob([bytes]), "f.bin");
  const res = await uploads.POST(new Request(BASE + "/api/uploads", { method: "POST", body: form }));
  expect(res.status).toBe(201);
  return UploadResponseSchema.parse(await res.json()).media.path;
}
async function create(body: unknown): Promise<StashItem> {
  const res = await items.POST(send("/api/items", "POST", body));
  expect(res.status).toBe(201);
  return ItemMutationResponseSchema.parse(await res.json()).item;
}

let png = "", mp4 = "";
beforeAll(async () => { assertLibraryHome(dataHome); png = await upload(PNG_1X1); mp4 = await upload(MP4_MIN); });
afterAll(() => env.cleanup(getStore));

describe("caller check, proxy & upload caps", () => {
  it("refuses foreign origin/host across routes, enforces proxy host rules, and caps streams/uploads", async () => {
    const b = getStore(fixtureScope()).createBoard({ title: "Guarded" }), foreign = { origin: "https://evil.example" }, host = { host: "rebind.example:5330" };
    for (const c of [
      () => items.POST(send("/api/items", "POST", CREATE_INPUTS.link, foreign)), () => item.PATCH(send("/api/items/x", "PATCH", { title: "x" }, foreign), ctx("x")),
      () => item.DELETE(send("/api/items/x", "DELETE", undefined, foreign), ctx("x")), () => boards.POST(send("/api/boards", "POST", { title: "x" }, foreign)),
      () => board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { title: "x" }, foreign), ctx(b.id)), () => board.DELETE(send(`/api/boards/${b.id}`, "DELETE", undefined, foreign), ctx(b.id)),
      () => saves.POST(send("/api/saves", "POST", { boardId: b.id, itemIds: ["x"] }, foreign)), () => saves.DELETE(send("/api/saves", "DELETE", { saveIds: ["x"] }, foreign)),
      () => save.PATCH(send("/api/saves/x", "PATCH", { before: null, after: null }, foreign), ctx("x")), () => uploads.POST(new Request(BASE + "/api/uploads", { method: "POST", headers: foreign, body: new FormData() })),
      () => items.GET(new Request(BASE + "/api/items", { headers: host })), () => item.GET(new Request(BASE + "/api/items/x", { headers: host }), ctx("x")),
      () => itemDoc.GET(new Request(BASE + "/api/items/x/doc", { headers: host }), ctx("x")), () => boards.GET(new Request(BASE + "/api/boards", { headers: host })),
      () => board.GET(new Request(BASE + "/api/boards/x", { headers: host }), ctx("x")), () => saves.GET(new Request(BASE + "/api/saves", { headers: host })), () => save.GET(new Request(BASE + "/api/saves/x", { headers: host }), ctx("x")),
    ]) expect((await c()).status).toBe(403);

    expect(["127.0.0.1:5330", "localhost:5330", "[::1]:5330", null].every(hostAllowed)).toBe(true);
    expect(["rebind.example:5330", "192.168.1.20"].some(hostAllowed)).toBe(false);
    expect([proxy(new NextRequest(BASE + "/", { headers: host })).status, proxy(new NextRequest(BASE + "/", { headers: { host: "localhost:5330" } })).headers.get("x-middleware-next")]).toEqual([403, "1"]);

    const r = (headers: Record<string, string>) => new Request(BASE + "/api/boards", { method: "POST", headers });
    expect([rejectForeignCaller(r({ origin: "http://127.0.0.1:61234", host: "127.0.0.1:61234" })), rejectForeignCaller(r({ origin: "http://localhost:5330", "sec-fetch-site": "same-origin" })), rejectForeignCaller(r({}))]).toEqual([null, null, null]);
    for (const h of [{ host: "192.168.1.20:5330" }, host, { "sec-fetch-site": "cross-site" }, { origin: "null" }] as Record<string, string>[]) expect(rejectForeignCaller(r(h))?.status).toBe(403);

    const stream = () => new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 3; i++) c.enqueue(new Uint8Array(40)); c.close(); } });
    const req = (body: ReadableStream) => new Request(BASE, { method: "POST", body, duplex: "half" } as RequestInit);
    expect([await readCapped(req(stream()), 100), (await readCapped(req(stream()), 120))?.byteLength]).toEqual([null, 120]);
    const form = new FormData(); form.set("file", new Blob([PNG_1X1]), "a.png"); const enc = new Response(form);
    expect((await uploads.POST(new Request(BASE + "/api/uploads", { method: "POST", headers: { "content-type": enc.headers.get("content-type")! }, body: enc.body, duplex: "half" } as RequestInit))).status).toBe(201);
    expect((await uploads.POST(new Request(BASE + "/api/uploads", { method: "POST", headers: { "content-length": "lots" }, body: "x" }))).status).toBe(413);
  });

  it("validates upload kinds, DELETE-during-PATCH races, link URLs, boards, paging, search, and store media", async () => {
    const img = await create({ ...CREATE_INPUTS.image, payload: { media: { root: "store", path: png } } });
    const vid = await create({ ...CREATE_INPUTS.video, payload: { media: { root: "store", path: mp4 }, poster: { root: "store", path: png } } });
    const recipe = await create(CREATE_INPUTS.recipe), step = { payload: { domain: "video", goal: "g", steps: [{ title: "s", media: { media: { root: "store", path: mp4 } } }] } };
    expect([
      (await item.PATCH(send(`/api/items/${img.id}`, "PATCH", { payload: { media: { root: "store", path: mp4 } } }), ctx(img.id))).status,
      (await item.PATCH(send(`/api/items/${vid.id}`, "PATCH", { payload: { media: { root: "store", path: mp4 }, poster: { root: "store", path: mp4 } } }), ctx(vid.id))).status,
      (await item.PATCH(send(`/api/items/${recipe.id}`, "PATCH", step), ctx(recipe.id))).status,
      (await items.POST(send("/api/items", "POST", { ...CREATE_INPUTS.recipe, payload: step.payload }))).status,
    ]).toEqual([400, 400, 400, 400]);

    const p = await create(CREATE_INPUTS.prompt);
    let push!: (s: string) => void;
    const body = new ReadableStream<Uint8Array>({ start(c) { push = (s) => { c.enqueue(new TextEncoder().encode(s)); c.close(); }; } });
    const pending = item.PATCH(new Request(BASE + `/api/items/${p.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body, duplex: "half" } as RequestInit), ctx(p.id));
    await new Promise((r) => setTimeout(r, 10));
    expect((await item.DELETE(send(`/api/items/${p.id}`, "DELETE"), ctx(p.id))).status).toBe(200);
    push(JSON.stringify({ title: "Late" }));
    expect([(await pending).status, getStore(fixtureScope()).getItem(p.id)]).toEqual([404, null]);

    const link = await create(CREATE_INPUTS.link);
    const next = ItemMutationResponseSchema.pick({ item: true }).parse(await (await item.PATCH(send(`/api/items/${link.id}`, "PATCH", { payload: { url: "https://www.example.org/new" } }), ctx(link.id))).json()).item;
    expect([next.links[0], next.provenance.sourceUrl]).toEqual([{ label: "example.org", url: "https://www.example.org/new" }, "https://www.example.org/new"]);

    const b = getStore(fixtureScope()).createBoard({ title: "Edit me" }), [s1] = getStore(fixtureScope()).addSaves(b.id, ["i1", "i2"]);
    expect([
      (await boards.POST(send("/api/boards", "POST", { title: "x", parentId: "" }))).status,
      (await boards.POST(send("/api/boards", "POST", { title: "   " }))).status,
      (await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", {}), ctx(b.id))).status,
      (await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { cover: "no-such-item" }), ctx(b.id))).status,
      (await save.PATCH(send(`/api/saves/${s1!.id}`, "PATCH", { before: null, after: null }), ctx(s1!.id))).status,
    ]).toEqual([400, 400, 400, 400, 400]);
    expect(((await (await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { title: "  Trimmed  " }), ctx(b.id))).json()) as { board: { title: string } }).board.title).toBe("Trimmed");

    const page = async (q: string) => ItemsPageSchema.parse(await (await items.GET(new Request(`${BASE}/api/items?${q}`))).json());
    const first = await page("limit=5"), userIds = getStore(fixtureScope()).listItems().map((i) => i.id).reverse();
    expect((await page("limit=5&cursor=-5")).items.map((s) => s.id)).toEqual(first.items.map((s) => s.id));
    const tail = await page(`sort=oldest&limit=${userIds.length + 2}&cursor=${first.pageInfo.total - userIds.length - 2}`);
    expect([tail.items.slice(2).map((s) => s.id), tail.pageInfo.nextCursor]).toEqual([userIds, null]);

    expect(JSON.stringify(await SearchPageMod.default({ searchParams: Promise.resolve({ q: ["logo", "font"] }) }))).toContain("logo");
    mkdirSync(join(env.dir, "store", "workspaces", "personal", "misc"), { recursive: true });
    writeFileSync(join(env.dir, "store", "workspaces", "personal", "misc", "100%.png"), PNG_1X1);
    expect((await storeMedia.GET(new Request(`${BASE}/media/store/misc/100%25.png`), { params: Promise.resolve({ path: ["misc", "100%.png"] }) })).status).toBe(404);
  });
});
