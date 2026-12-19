// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BoardSchema, FavoriteResponseSchema, FavoritesListSchema, ItemsPageSchema, type ItemSummary, type ItemsPage } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { fixtureScope } from "../../fixture-store";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "localhost" }) }));

const dir = mkdtempSync(join(tmpdir(), "stash-fav-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore } = await import("@stash/data");
const favorites = await import("@/app/api/favorites/route");
const favorite = await import("@/app/api/favorites/[itemId]/route");
const items = await import("@/app/api/items/route");
const item = await import("@/app/api/items/[id]/route");
const boards = await import("@/app/api/boards/route");
const saves = await import("@/app/api/saves/route");

const req = (path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) =>
  new Request(`http://127.0.0.1:5330${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const fctx = (itemId: string) => ({ params: Promise.resolve({ itemId }) });

async function star(id: string, on: boolean) {
  const res = await (on ? favorite.PUT : favorite.DELETE)(req(`/api/favorites/${id}`, on ? "PUT" : "DELETE"), fctx(id));
  return { status: res.status, body: res.status === 200 ? FavoriteResponseSchema.parse(await res.json()) : null };
}
const favIds = async () => { const res = await favorites.GET(req("/api/favorites")); expect(res.status).toBe(200); return FavoritesListSchema.parse(await res.json()).itemIds; };
const listPage = async (query: string) => { const res = await items.GET(req(`/api/items${query}`)); expect(res.status).toBe(200); return ItemsPageSchema.parse(await res.json()); };

let image: ItemSummary, font: ItemSummary, userId = "";

beforeAll(async () => {
  if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`STASH data home missing at ${dataHome()}`);
  image = (await listPage("?kind=image&limit=1")).items[0]!;
  font = (await listPage("?kind=font-family&limit=1")).items[0]!;
  const res = await items.POST(req("/api/items", "POST", {}, CREATE_INPUTS.link));
  expect(res.status).toBe(201);
  userId = ((await res.json()) as { item: { id: string } }).item.id;
});
afterAll(() => { getStore(fixtureScope()).close(); rmSync(dir, { recursive: true, force: true }); });

describe("favourites routes", () => {
  it("refuses foreign Host, 404s unknown items, round-trips PUT/GET/DELETE, and decodes double-encoded ids", async () => {
    const foreign = { host: "evil.example" };
    expect((await favorites.GET(req("/api/favorites", "GET", foreign))).status).toBe(403);
    expect((await favorite.PUT(req(`/api/favorites/${image.id}`, "PUT", foreign), fctx(image.id))).status).toBe(403);
    expect((await favorite.DELETE(req(`/api/favorites/${image.id}`, "DELETE", foreign), fctx(image.id))).status).toBe(403);
    expect((await star("no-such-item-xyz", true)).status).toBe(404);
    expect((await star("no-such-item-xyz", false)).status).toBe(404);
    expect(await favIds()).toEqual([]);

    expect(await star(image.id, true)).toEqual({ status: 200, body: { itemId: image.id, favorite: true } });
    expect(await star(userId, true)).toEqual({ status: 200, body: { itemId: userId, favorite: true } });
    expect(await star(image.id, true)).toEqual({ status: 200, body: { itemId: image.id, favorite: true } });
    expect(await favIds()).toEqual([userId, image.id]);
    expect(await star(userId, false)).toEqual({ status: 200, body: { itemId: userId, favorite: false } });
    expect(await star(image.id, false)).toEqual({ status: 200, body: { itemId: image.id, favorite: false } });
    expect(await favIds()).toEqual([]);

    const enc = encodeURIComponent(image.id);
    const res = await favorite.PUT(req(`/api/favorites/${enc.replaceAll("%", "%25")}`, "PUT"), fctx(enc));
    expect(res.status).toBe(200);
    expect(FavoriteResponseSchema.parse(await res.json()).itemId).toBe(image.id);
    await star(image.id, false);
  });
});

describe("GET /api/items?favorite=1 & search page", () => {
  it("filters by favourites with paging, sort, kind, q, boards, deleted items, and SearchPage", async () => {
    expect((await listPage("?favorite=1")).pageInfo.total).toBe(0);
    await star(image.id, true);
    await star(font.id, true);
    await star(userId, true);

    const all = await listPage("?favorite=1&limit=200");
    expect(new Set(all.items.map((s) => s.id))).toEqual(new Set([image.id, font.id, userId]));
    const p1 = await listPage("?favorite=1&limit=2");
    expect([p1.items[0]!.id, p1.pageInfo.nextCursor, p1.pageInfo.total]).toEqual([userId, "2", 3]);
    const p2 = await listPage("?favorite=1&limit=2&cursor=2");
    expect(new Set([...p1.items, ...p2.items].map((s) => s.id)).size).toBe(3);
    expect((await listPage("?favorite=1&sort=oldest&limit=200")).items.at(-1)!.id).toBe(userId);
    expect((await listPage("?favorite=1&kind=image")).items.map((s) => s.id)).toEqual([image.id]);
    expect((await listPage("?favorite=1&kind=font-family")).items.map((s) => s.id)).toEqual([font.id]);
    expect((await listPage(`?favorite=1&q=${encodeURIComponent("Fixture link")}`)).items.map((s) => s.id)).toEqual([userId]);

    const libBoard = image.boards[0]!;
    const onLib = await listPage(`?favorite=1&board=${encodeURIComponent(libBoard)}&limit=200`);
    expect(onLib.items.map((s) => s.id)).toContain(image.id);
    expect(onLib.items.map((s) => s.id)).not.toContain(userId);

    const board = BoardSchema.parse(((await (await boards.POST(req("/api/boards", "POST", {}, { title: "Fav filter board" }))).json()) as { board: unknown }).board);
    const vid = (await listPage("?kind=video&limit=1")).items[0]!.id;
    expect((await saves.POST(req("/api/saves", "POST", {}, { boardId: board.id, itemIds: [image.id, userId, vid] }))).status).toBe(201);
    expect(new Set((await listPage(`?favorite=1&board=${board.id}`)).items.map((s) => s.id))).toEqual(new Set([image.id, userId]));
    expect((await listPage(`?favorite=1&board=${board.id}&kind=link`)).items.map((s) => s.id)).toEqual([userId]);
    expect((await listPage("?limit=1")).pageInfo.total).toBeGreaterThan(3);

    const doomed = ((await (await items.POST(req("/api/items", "POST", {}, { ...CREATE_INPUTS.link, title: "Doomed link" }))).json()) as { item: { id: string } }).item.id;
    await star(doomed, true);
    expect((await item.DELETE(req(`/api/items/${doomed}`, "DELETE"), { params: Promise.resolve({ id: doomed }) })).status).toBe(200);
    expect(await favIds()).not.toContain(doomed);
    expect((await star(doomed, true)).status).toBe(404);
    expect(await star(doomed, false)).toEqual({ status: 200, body: { itemId: doomed, favorite: false } });
    expect((await star(doomed, false)).status).toBe(404);

    const { default: SearchPage } = await import("@/app/(library)/(browse)/search/page");
    const gridOf = async (sp: Record<string, string>) => {
      const tree = (await SearchPage({ searchParams: Promise.resolve(sp) })) as { props: { children: { props: unknown }[] } };
      return tree.props.children.at(-1)!.props as { query: Record<string, unknown>; initial: ItemsPage; empty: string };
    };
    const favs = await gridOf({ favorite: "1" });
    expect(favs.initial.items.map((s) => s.id)).toEqual(expect.arrayContaining([image.id, font.id]));
    expect((await gridOf({ favorite: "1", kind: "font-family" })).initial.items.map((s) => s.id)).toEqual([font.id]);
    expect((await gridOf({ favorite: "1", kind: "palette", q: "zzzz-no-match" })).empty).toBe("No results for “zzzz-no-match”.");
  });
});
