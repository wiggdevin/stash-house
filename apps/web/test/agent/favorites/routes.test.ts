// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Favourites routes and the favorite=1 items filter (Agent-C), against the REAL data home (read-only) and a temp user
 * store. Library ids come from list calls; only the 404 id is made up. User items are test fixtures in the temp store.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BoardSchema, FavoriteResponseSchema, FavoritesListSchema, ItemsPageSchema, type ItemSummary, type ItemsPage } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";

vi.mock("next/headers",()=>({headers:async()=>new Headers({host:"localhost"})}));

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

const base = "http://127.0.0.1:5330";
const foreign = { host: "evil.example" };
const req = (path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) =>
  new Request(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const fctx = (itemId: string) => ({ params: Promise.resolve({ itemId }) });

async function star(id: string, on: boolean) {
  const res = on ? await favorite.PUT(req(`/api/favorites/${id}`, "PUT"), fctx(id)) : await favorite.DELETE(req(`/api/favorites/${id}`, "DELETE"), fctx(id));
  return { status: res.status, body: res.status === 200 ? FavoriteResponseSchema.parse(await res.json()) : null };
}
async function favIds(): Promise<string[]> {
  const res = await favorites.GET(req("/api/favorites"));
  expect(res.status).toBe(200);
  return FavoritesListSchema.parse(await res.json()).itemIds;
}
async function listPage(query: string): Promise<ItemsPage> {
  const res = await items.GET(req(`/api/items${query}`));
  expect(res.status).toBe(200);
  return ItemsPageSchema.parse(await res.json());
}

let image: ItemSummary; // a library image
let font: ItemSummary; // a library font family
let userId = "";

beforeAll(async () => {
  if (!existsSync(join(dataHome(), "library.json"))) {
    throw new Error(`STASH data home missing at ${dataHome()}; these tests need stash-library-data (set STASH_DATA_HOME).`);
  }
  image = (await listPage("?kind=image&limit=1")).items[0]!;
  font = (await listPage("?kind=font-family&limit=1")).items[0]!;
  const res = await items.POST(req("/api/items", "POST", {}, CREATE_INPUTS.link));
  expect(res.status).toBe(201);
  userId = ((await res.json()) as { item: { id: string } }).item.id;
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("favourites routes", () => {
  it("refuse a foreign Host on GET, PUT and DELETE", async () => {
    expect((await favorites.GET(req("/api/favorites", "GET", foreign))).status).toBe(403);
    expect((await favorite.PUT(req(`/api/favorites/${image.id}`, "PUT", foreign), fctx(image.id))).status).toBe(403);
    expect((await favorite.DELETE(req(`/api/favorites/${image.id}`, "DELETE", foreign), fctx(image.id))).status).toBe(403);
    expect(await favIds()).toEqual([]);
  });

  it("answer 404 for an unknown item", async () => {
    expect((await star("no-such-item-xyz", true)).status).toBe(404);
    expect((await star("no-such-item-xyz", false)).status).toBe(404);
    expect(await favIds()).toEqual([]);
  });

  it("round-trip a library item and a user item (PUT, GET newest first, DELETE)", async () => {
    expect(await star(image.id, true)).toEqual({ status: 200, body: { itemId: image.id, favorite: true } });
    expect(await star(userId, true)).toEqual({ status: 200, body: { itemId: userId, favorite: true } });
    expect(await star(image.id, true)).toEqual({ status: 200, body: { itemId: image.id, favorite: true } }); // idempotent
    expect(await favIds()).toEqual([userId, image.id]);
    expect(await star(userId, false)).toEqual({ status: 200, body: { itemId: userId, favorite: false } });
    expect(await favIds()).toEqual([image.id]);
    expect(await star(image.id, false)).toEqual({ status: 200, body: { itemId: image.id, favorite: false } });
    expect(await favIds()).toEqual([]);
  });

  it("decode a twice-encoded id param", async () => {
    const twice = encodeURIComponent(image.id).replaceAll("%", "%25");
    const res = await favorite.PUT(req(`/api/favorites/${twice}`, "PUT"), fctx(encodeURIComponent(image.id)));
    expect(res.status).toBe(200);
    expect(FavoriteResponseSchema.parse(await res.json()).itemId).toBe(image.id);
    await star(image.id, false);
  });
});

describe("GET /api/items?favorite=1", () => {
  it("lists only favourites, with paging, kind, q and boards still working", async () => {
    expect((await listPage("?favorite=1")).pageInfo.total).toBe(0);
    await star(image.id, true);
    await star(font.id, true);
    await star(userId, true);

    const all = await listPage("?favorite=1&limit=200");
    expect(new Set(all.items.map((s) => s.id))).toEqual(new Set([image.id, font.id, userId]));
    expect(all.pageInfo).toEqual({ nextCursor: null, total: 3 });

    // Paging: same order as the unfiltered list (user items first), 2 then 1.
    const p1 = await listPage("?favorite=1&limit=2");
    expect(p1.items).toHaveLength(2);
    expect(p1.items[0]!.id).toBe(userId);
    expect(p1.pageInfo).toEqual({ nextCursor: "2", total: 3 });
    const p2 = await listPage(`?favorite=1&limit=2&cursor=${p1.pageInfo.nextCursor}`);
    expect(p2.items).toHaveLength(1);
    expect(p2.pageInfo.nextCursor).toBeNull();
    expect(new Set([...p1.items, ...p2.items].map((s) => s.id)).size).toBe(3);

    // Sort: user items lead the default order and come last under "oldest", as without the filter.
    const oldest = await listPage("?favorite=1&sort=oldest&limit=200");
    expect(oldest.items.at(-1)!.id).toBe(userId);
    expect(oldest.pageInfo.total).toBe(3);

    // Kind and q.
    expect((await listPage("?favorite=1&kind=image")).items.map((s) => s.id)).toEqual([image.id]);
    expect((await listPage("?favorite=1&kind=font-family")).items.map((s) => s.id)).toEqual([font.id]);
    expect((await listPage("?favorite=1&kind=link")).items.map((s) => s.id)).toEqual([userId]);
    expect((await listPage(`?favorite=1&q=${encodeURIComponent("Fixture link")}`)).items.map((s) => s.id)).toEqual([userId]);

    // A library board: only favourites on that board.
    const libBoard = image.boards[0]!;
    const onBoard = await listPage(`?favorite=1&board=${encodeURIComponent(libBoard)}&limit=200`);
    expect(onBoard.items.map((s) => s.id)).toContain(image.id);
    expect(onBoard.items.map((s) => s.id)).not.toContain(userId);
    for (const s of onBoard.items) expect(s.boards).toContain(libBoard);

    // A user board: its saves, kept to favourites.
    const bres = await boards.POST(req("/api/boards", "POST", {}, { title: "Fav filter board" }));
    expect(bres.status).toBe(201);
    const board = BoardSchema.parse(((await bres.json()) as { board: unknown }).board);
    const sres = await saves.POST(req("/api/saves", "POST", {}, { boardId: board.id, itemIds: [image.id, userId, (await listPage("?kind=video&limit=1")).items[0]!.id] }));
    expect(sres.status).toBe(201);
    const userBoard = await listPage(`?favorite=1&board=${board.id}`);
    expect(new Set(userBoard.items.map((s) => s.id))).toEqual(new Set([image.id, userId]));
    expect((await listPage(`?favorite=1&board=${board.id}&kind=link`)).items.map((s) => s.id)).toEqual([userId]);

    // Unfiltered list is unchanged by favourites.
    expect((await listPage("?limit=1")).pageInfo.total).toBeGreaterThan(3);
  });

  it("skips a favourite whose user item was deleted, and DELETE still clears its row", async () => {
    const res = await items.POST(req("/api/items", "POST", {}, { ...CREATE_INPUTS.link, title: "Doomed link" }));
    const doomed = ((await res.json()) as { item: { id: string } }).item.id;
    await star(doomed, true);
    expect(await favIds()).toContain(doomed);
    expect((await item.DELETE(req(`/api/items/${doomed}`, "DELETE"), { params: Promise.resolve({ id: doomed }) })).status).toBe(200);
    expect(await favIds()).not.toContain(doomed);
    expect((await listPage("?favorite=1&limit=200")).items.map((s) => s.id)).not.toContain(doomed);
    expect((await star(doomed, true)).status).toBe(404);
    expect(await star(doomed, false)).toEqual({ status: 200, body: { itemId: doomed, favorite: false } });
    expect((await star(doomed, false)).status).toBe(404);
  });
});

describe("search page", () => {
  it("lists only favourites for ?favorite=1, kept to the board and kind in the URL", async () => {
    const { default: SearchPage } = await import("@/app/(library)/(browse)/search/page");
    type GridProps = { query: Record<string, unknown>; initial: ItemsPage; empty: string };
    const gridOf = async (sp: Record<string, string>) => {
      const tree = (await SearchPage({ searchParams: Promise.resolve(sp) })) as { props: { children: { props: unknown }[] } };
      return tree.props.children.at(-1)!.props as GridProps;
    };
    await star(image.id, true);
    await star(font.id, true);
    const favs = await gridOf({ favorite: "1" });
    expect(favs.query).toMatchObject({ favorite: "1" });
    expect(favs.initial.items.map((s) => s.id)).toEqual(expect.arrayContaining([image.id, font.id]));
    expect(favs.initial.items.every((s) => [image.id, font.id, userId].includes(s.id))).toBe(true);
    const kind = await gridOf({ favorite: "1", kind: "font-family" });
    expect(kind.initial.items.map((s) => s.id)).toEqual([font.id]);
    const onBoard = await gridOf({ favorite: "1", board: image.boards[0]! });
    expect(onBoard.initial.items.map((s) => s.id)).toContain(image.id);
    expect(onBoard.initial.items.map((s) => s.id)).not.toContain(userId);
    const none = await gridOf({ favorite: "1", kind: "palette", q: "zzzz-no-match" });
    expect(none.initial.items).toEqual([]);
    expect(none.empty).toBe("No results for “zzzz-no-match”.");
  });
});
