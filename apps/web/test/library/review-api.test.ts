// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Server fixes from the 2026-12-07 second-model review: caller checks, the streamed upload cap, PATCH ordering and
 * type rules, board input, save order, catalog paging, repeated search params and media names with '%'.
 * Real data home (read-only), temp user store and upload folder.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { ItemMutationResponseSchema, ItemsPageSchema, UploadResponseSchema, type StashItem } from "@stash/schema";

vi.mock("next/headers",()=>({headers:async()=>new Headers({host:"localhost"})}));

const dir = mkdtempSync(join(tmpdir(), "stash-review-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore } = await import("@stash/data");
const { readCapped, rejectForeignCaller } = await import("@/library/server/http");
const items = await import("@/app/api/items/route");
const item = await import("@/app/api/items/[id]/route");
const itemDoc = await import("@/app/api/items/[id]/doc/route");
const { hostAllowed, proxy } = await import("@/proxy");
const { NextRequest } = await import("next/server");
const uploads = await import("@/app/api/uploads/route");
const boards = await import("@/app/api/boards/route");
const board = await import("@/app/api/boards/[id]/route");
const saves = await import("@/app/api/saves/route");
const save = await import("@/app/api/saves/[id]/route");
const storeMedia = await import("@/app/media/store/[...path]/route");
const SearchPage = (await import("@/app/(library)/(browse)/search/page")).default;

const base = "http://127.0.0.1:5330";
const send = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(base + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const MP4 = new Uint8Array([
  0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32,
  0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76,
]);

async function upload(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const form = new FormData();
  form.set("file", new Blob([bytes]), "f.bin");
  const res = await uploads.POST(new Request(base + "/api/uploads", { method: "POST", body: form }));
  expect(res.status).toBe(201);
  return UploadResponseSchema.parse(await res.json()).media.path;
}

async function create(body: unknown): Promise<StashItem> {
  const res = await items.POST(send("/api/items", "POST", body));
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return ItemMutationResponseSchema.parse(await res.json()).item;
}

let png = "";
let mp4 = "";
beforeAll(async () => {
  if (!existsSync(join(dataHome(), "library.json"))) {
    throw new Error(`STASH data home missing at ${dataHome()}; these tests need stash-library-data (set STASH_DATA_HOME).`);
  }
  png = await upload(PNG);
  mp4 = await upload(MP4);
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("caller check", () => {
  const foreign = { origin: "https://evil.example" };
  it("every mutating handler refuses a foreign Origin, a foreign Host and a cross-site fetch", async () => {
    const b = getStore(fixtureScope()).createBoard({ title: "Guarded" });
    const calls: [string, () => Promise<Response>][] = [
      ["POST items", () => items.POST(send("/api/items", "POST", CREATE_INPUTS.link, foreign))],
      ["PATCH item", () => item.PATCH(send("/api/items/x", "PATCH", { title: "x" }, foreign), ctx("x"))],
      ["DELETE item", () => item.DELETE(send("/api/items/x", "DELETE", undefined, foreign), ctx("x"))],
      ["POST boards", () => boards.POST(send("/api/boards", "POST", { title: "x" }, foreign))],
      ["PATCH board", () => board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { title: "x" }, foreign), ctx(b.id))],
      ["DELETE board", () => board.DELETE(send(`/api/boards/${b.id}`, "DELETE", undefined, foreign), ctx(b.id))],
      ["POST saves", () => saves.POST(send("/api/saves", "POST", { boardId: b.id, itemIds: ["x"] }, foreign))],
      ["DELETE saves", () => saves.DELETE(send("/api/saves", "DELETE", { saveIds: ["x"] }, foreign))],
      ["PATCH save", () => save.PATCH(send("/api/saves/x", "PATCH", { before: null, after: null }, foreign), ctx("x"))],
      ["POST uploads", () => uploads.POST(new Request(base + "/api/uploads", { method: "POST", headers: foreign, body: new FormData() }))],
    ];
    for (const [name, call] of calls) expect((await call()).status, name).toBe(403);
    expect(getStore(fixtureScope()).getBoard(b.id)?.title).toBe("Guarded");
  });

  it("every read handler refuses a foreign Host", async () => {
    const host = { host: "rebind.example:5330" };
    const get = (path: string) => new Request(base + path, { headers: host });
    const calls: [string, () => Promise<Response>][] = [
      ["GET items", () => items.GET(get("/api/items"))],
      ["GET item", () => item.GET(get("/api/items/x"), ctx("x"))],
      ["GET item doc", () => itemDoc.GET(get("/api/items/x/doc"), ctx("x"))],
      ["GET boards", () => boards.GET(get("/api/boards"))],
      ["GET board", () => board.GET(get("/api/boards/x"), ctx("x"))],
      ["GET saves", () => saves.GET(get("/api/saves"))],
      ["GET save", () => save.GET(get("/api/saves/x"), ctx("x"))],
    ];
    for (const [name, call] of calls) expect((await call()).status, name).toBe(403);
  });

  it("the proxy refuses pages under a foreign Host and lets loopback through", () => {
    expect(hostAllowed("127.0.0.1:5330")).toBe(true);
    expect(hostAllowed("localhost:5330")).toBe(true);
    expect(hostAllowed("[::1]:5330")).toBe(true);
    expect(hostAllowed(null)).toBe(true);
    expect(hostAllowed("rebind.example:5330")).toBe(false);
    expect(hostAllowed("192.168.1.20")).toBe(false);
    const page = (host: string) => new NextRequest(base + "/", { headers: { host } });
    expect(proxy(page("rebind.example:5330")).status).toBe(403);
    expect(proxy(page("localhost:5330")).headers.get("x-middleware-next")).toBe("1");
  });

  it("allows loopback origins on any port and requests without the headers", () => {
    const req = (headers: Record<string, string>) => new Request(base + "/api/boards", { method: "POST", headers });
    expect(rejectForeignCaller(req({ origin: "http://127.0.0.1:61234", host: "127.0.0.1:61234" }))).toBeNull();
    expect(rejectForeignCaller(req({ origin: "http://localhost:5330", "sec-fetch-site": "same-origin" }))).toBeNull();
    expect(rejectForeignCaller(req({}))).toBeNull();
    expect(rejectForeignCaller(req({ host: "192.168.1.20:5330" }))?.status).toBe(403);
    expect(rejectForeignCaller(req({ host: "rebind.example:5330" }))?.status).toBe(403);
    expect(rejectForeignCaller(req({ "sec-fetch-site": "cross-site" }))?.status).toBe(403);
    expect(rejectForeignCaller(req({ origin: "null" }))?.status).toBe(403);
  });
});

describe("upload cap", () => {
  it("readCapped stops at the cap whatever Content-Length says", async () => {
    const chunks = [new Uint8Array(40), new Uint8Array(40), new Uint8Array(40)];
    const stream = () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          for (const x of chunks) c.enqueue(x);
          c.close();
        },
      });
    const req = (body: ReadableStream) => new Request(base, { method: "POST", body, duplex: "half" } as RequestInit);
    expect(await readCapped(req(stream()), 100)).toBeNull();
    expect((await readCapped(req(stream()), 120))?.byteLength).toBe(120);
  });

  it("a chunked upload with no Content-Length works; a bad Content-Length is 413", async () => {
    const form = new FormData();
    form.set("file", new Blob([PNG]), "a.png");
    const encoded = new Response(form);
    const chunked = new Request(base + "/api/uploads", {
      method: "POST",
      headers: { "content-type": encoded.headers.get("content-type")! },
      body: encoded.body,
      duplex: "half",
    } as RequestInit);
    expect(chunked.headers.get("content-length")).toBeNull();
    expect((await uploads.POST(chunked)).status).toBe(201);
    const bad = new Request(base + "/api/uploads", { method: "POST", headers: { "content-length": "lots" }, body: "x" });
    expect((await uploads.POST(bad)).status).toBe(413);
  });
});

describe("PATCH /api/items/:id", () => {
  it("refuses a video upload as an image item's media and a video as a poster or recipe step", async () => {
    const img = await create({ ...CREATE_INPUTS.image, payload: { media: { root: "store", path: png } } });
    expect((await item.PATCH(send(`/api/items/${img.id}`, "PATCH", { payload: { media: { root: "store", path: mp4 } } }), ctx(img.id))).status).toBe(400);
    const vid = await create({ ...CREATE_INPUTS.video, payload: { media: { root: "store", path: mp4 }, poster: { root: "store", path: png } } });
    const asPoster = { payload: { media: { root: "store", path: mp4 }, poster: { root: "store", path: mp4 } } };
    expect((await item.PATCH(send(`/api/items/${vid.id}`, "PATCH", asPoster), ctx(vid.id))).status).toBe(400);
    const recipe = await create(CREATE_INPUTS.recipe);
    const step = { payload: { domain: "video", goal: "g", steps: [{ title: "s", media: { media: { root: "store", path: mp4 } } }] } };
    expect((await item.PATCH(send(`/api/items/${recipe.id}`, "PATCH", step), ctx(recipe.id))).status).toBe(400);
    expect((await items.POST(send("/api/items", "POST", { ...CREATE_INPUTS.recipe, payload: step.payload }))).status).toBe(400);
  });

  it("a DELETE that lands while a PATCH body is still arriving stays deleted", async () => {
    const p = await create(CREATE_INPUTS.prompt);
    let push!: (s: string) => void;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        push = (s) => {
          c.enqueue(new TextEncoder().encode(s));
          c.close();
        };
      },
    });
    const pending = item.PATCH(
      new Request(base + `/api/items/${p.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body, duplex: "half" } as RequestInit),
      ctx(p.id),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect((await item.DELETE(send(`/api/items/${p.id}`, "DELETE"), ctx(p.id))).status).toBe(200);
    push(JSON.stringify({ title: "Late" }));
    expect((await pending).status).toBe(404);
    expect(getStore(fixtureScope()).getItem(p.id)).toBeNull();
  });

  it("a new link URL also moves links[0] and provenance.sourceUrl", async () => {
    const link = await create(CREATE_INPUTS.link);
    const res = await item.PATCH(send(`/api/items/${link.id}`, "PATCH", { payload: { url: "https://www.example.org/new" } }), ctx(link.id));
    const next = ItemMutationResponseSchema.pick({ item: true }).parse(await res.json()).item;
    expect(next.links[0]).toEqual({ label: "example.org", url: "https://www.example.org/new" });
    expect(next.provenance.sourceUrl).toBe("https://www.example.org/new");
  });
});

describe("board input", () => {
  it("rejects an empty parentId, blank titles, an empty PATCH and an unknown cover", async () => {
    expect((await boards.POST(send("/api/boards", "POST", { title: "x", parentId: "" }))).status).toBe(400);
    expect((await boards.POST(send("/api/boards", "POST", { title: "   " }))).status).toBe(400);
    const b = getStore(fixtureScope()).createBoard({ title: "Edit me" });
    expect((await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", {}), ctx(b.id))).status).toBe(400);
    expect((await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { cover: "no-such-item" }), ctx(b.id))).status).toBe(400);
    const res = await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { title: "  Trimmed  " }), ctx(b.id));
    expect(((await res.json()) as { board: { title: string } }).board.title).toBe("Trimmed");
  });
});

describe("save order", () => {
  it("PATCH with both neighbours null is 400 on a board with other saves", async () => {
    const b = getStore(fixtureScope()).createBoard({ title: "Order" });
    const [a] = getStore(fixtureScope()).addSaves(b.id, ["i1", "i2"]);
    expect((await save.PATCH(send(`/api/saves/${a!.id}`, "PATCH", { before: null, after: null }), ctx(a!.id))).status).toBe(400);
  });
});

describe("catalog paging", () => {
  const page = async (q: string) => ItemsPageSchema.parse(await (await items.GET(new Request(`${base}/api/items?${q}`))).json());
  it("a negative cursor is page one, and sort=oldest puts user items last, oldest first", async () => {
    const first = await page("limit=5");
    expect((await page("limit=5&cursor=-5")).items.map((s) => s.id)).toEqual(first.items.map((s) => s.id));
    const userIds = getStore(fixtureScope())
      .listItems()
      .map((i) => i.id)
      .reverse();
    const total = first.pageInfo.total;
    const tail = await page(`sort=oldest&limit=${userIds.length + 2}&cursor=${total - userIds.length - 2}`);
    expect(tail.items.slice(2).map((s) => s.id)).toEqual(userIds);
    expect(tail.items.slice(0, 2).every((s) => !s.id.startsWith("u_"))).toBe(true);
    expect(tail.pageInfo.nextCursor).toBeNull();
  });
});

describe("pages and media", () => {
  it("/search with a repeated q renders the first value", async () => {
    const el = await SearchPage({ searchParams: Promise.resolve({ q: ["logo", "font"] }) });
    expect(JSON.stringify(el)).toContain("logo");
  });

  it("an unregistered store file is refused, not a 500", async () => {
    mkdirSync(join(dir, "store", "workspaces","personal","misc"), { recursive: true });
    writeFileSync(join(dir, "store", "workspaces","personal","misc", "100%.png"), PNG);
    const res = await storeMedia.GET(new Request(`${base}/media/store/misc/100%25.png`), { params: Promise.resolve({ path: ["misc", "100%.png"] }) });
    expect(res.status).toBe(404);
  });
});
