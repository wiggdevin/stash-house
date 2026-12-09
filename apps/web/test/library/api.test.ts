// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Route handlers against the REAL data home (read-only) and a temp user store. Fails loudly when the data
 * home is missing: no silent skip (PRIOR-SAVEE rule 21).
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoardSchema, ItemsPageSchema, SavesResponseSchema, type Board, type ItemsPage, type Save } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-api-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore } = await import("@stash/data");
const items = await import("@/app/api/items/route");
const item = await import("@/app/api/items/[id]/route");
const boards = await import("@/app/api/boards/route");
const board = await import("@/app/api/boards/[id]/route");
const saves = await import("@/app/api/saves/route");
const save = await import("@/app/api/saves/[id]/route");

const base = "http://stash.test";
const get = (path: string) => new Request(base + path);
const send = (path: string, method: string, body: unknown) =>
  new Request(base + path, { method, headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeAll(() => {
  if (!existsSync(join(dataHome(), "library.json"))) {
    throw new Error(`STASH data home missing at ${dataHome()}; these tests need stash-library-data (set STASH_DATA_HOME).`);
  }
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

async function listPage(query: string): Promise<ItemsPage> {
  const res = await items.GET(get(`/api/items${query}`));
  expect(res.status).toBe(200);
  return ItemsPageSchema.parse(await res.json());
}

async function newBoard(title: string, parentId?: string): Promise<Board> {
  const res = await boards.POST(send("/api/boards", "POST", { title, parentId }));
  expect(res.status).toBe(201);
  return BoardSchema.parse(((await res.json()) as { board: unknown }).board);
}

describe("items", () => {
  it("lists the library with cursor paging", async () => {
    const first = await listPage("?limit=20");
    expect(first.items).toHaveLength(20);
    expect(first.pageInfo.total).toBe(2640);
    expect(first.pageInfo.nextCursor).toBe("20");
    const second = await listPage(`?limit=20&cursor=${first.pageInfo.nextCursor}`);
    expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
  });

  it("lists a library board", async () => {
    const page = await listPage("?board=motion&limit=200");
    expect(page.items.length).toBeGreaterThan(0);
    for (const s of page.items) expect(s.boards).toContain("motion");
  });

  it("searches across title, tags, source and kind", async () => {
    const page = await listPage("?q=font&limit=50");
    expect(page.pageInfo.total).toBeGreaterThan(0);
    expect(page.pageInfo.total).toBeLessThan(2640);
    const kind = await listPage("?kind=font-family&limit=5");
    for (const s of kind.items) expect(s.kind).toBe("font-family");
  });

  it("returns one full item and 404 for an unknown id", async () => {
    const id = (await listPage("?limit=1")).items[0]!.id;
    const res = await item.GET(get(`/api/items/${id}`), ctx(id));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { item: { id: string } }).item.id).toBe(id);
    expect((await item.GET(get("/api/items/nope"), ctx("nope"))).status).toBe(404);
  });

  it("?use=make admits an agent run only to items in its allowed set (audit 2026-12-09)", async () => {
    const { agentGlobals } = await import("@/agent-server/state");
    const id = (await listPage("?limit=1")).items[0]!.id;
    const run = "r_" + "e".repeat(32);
    const withRun = (path: string) => new Request(base + path, { headers: { "x-stash-agent-run": run } });
    expect((await item.GET(withRun(`/api/items/${id}?use=make`), ctx(id))).status).toBe(403);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c", agentName: "a", conversationId: "c", allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(["other"]), push: () => undefined } as never);
    try {
      expect((await item.GET(withRun(`/api/items/${id}?use=make`), ctx(id))).status).toBe(403);
      expect((await item.GET(withRun(`/api/items/${id}`), ctx(id))).status).toBe(200);
      agentGlobals().runs.get(run)!.sourceItemIds.add(id);
      expect((await item.GET(withRun(`/api/items/${id}?use=make`), ctx(id))).status).toBe(200);
      expect((await item.GET(get(`/api/items/${id}?use=make`), ctx(id))).status).toBe(200);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });

  it("400 on a bad query and on an empty create", async () => {
    expect((await items.GET(get("/api/items?limit=-3"))).status).toBe(400);
    expect((await items.GET(get("/api/items?kind=spaceship"))).status).toBe(400);
    expect((await items.POST(send("/api/items", "POST", {}))).status).toBe(400);
  });
});

describe("boards and saves", () => {
  it("saves, lists, moves and removes on a user board", async () => {
    const lib = await listPage("?board=motion&limit=3");
    const ids = lib.items.map((s) => s.id);
    const b = await newBoard("Motion picks");

    const created = await saves.POST(send("/api/saves", "POST", { boardId: b.id, itemIds: ids }));
    expect(created.status).toBe(201);
    const [s0, s1, s2] = SavesResponseSchema.parse(await created.json()).saves as [Save, Save, Save];

    const onBoard = await listPage(`?board=${b.id}`);
    expect(onBoard.items.map((s) => s.id)).toEqual(ids);

    const moved = await save.PATCH(send(`/api/saves/${s2.id}`, "PATCH", { before: null, after: s0.id }), ctx(s2.id));
    expect(moved.status).toBe(200);
    expect((await listPage(`?board=${b.id}`)).items.map((s) => s.id)).toEqual([ids[2], ids[0], ids[1]]);

    const removed = await saves.DELETE(send("/api/saves", "DELETE", { saveIds: [s1.id] }));
    expect(await removed.json()).toEqual({ removed: 1 });
    expect((await listPage(`?board=${b.id}`)).items.map((s) => s.id)).toEqual([ids[2], ids[0]]);

    const listed = await saves.GET(get(`/api/saves?boardId=${b.id}`));
    expect(SavesResponseSchema.parse(await listed.json()).saves.map((s) => s.id)).toEqual([s2.id, s0.id]);
  });

  it("404 when saving to a library board or an unknown item", async () => {
    const id = (await listPage("?limit=1")).items[0]!.id;
    expect((await saves.POST(send("/api/saves", "POST", { boardId: "motion", itemIds: [id] }))).status).toBe(404);
    const b = await newBoard("Strict");
    expect((await saves.POST(send("/api/saves", "POST", { boardId: b.id, itemIds: ["no-such-item"] }))).status).toBe(404);
  });

  it("400 on bad input", async () => {
    expect((await saves.POST(send("/api/saves", "POST", "{not json"))).status).toBe(400);
    expect((await saves.POST(send("/api/saves", "POST", { boardId: "x", itemIds: [] }))).status).toBe(400);
    expect((await saves.DELETE(send("/api/saves", "DELETE", { saveIds: "s_1" }))).status).toBe(400);
    expect((await boards.POST(send("/api/boards", "POST", { title: "" }))).status).toBe(400);
    expect((await save.PATCH(send("/api/saves/x", "PATCH", { before: 1 }), ctx("x"))).status).toBe(400);
    const b = await newBoard("Patchy");
    expect((await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { title: 5 }), ctx(b.id))).status).toBe(400);
  });

  it("404 on moving an unknown save", async () => {
    expect((await save.PATCH(send("/api/saves/s_none", "PATCH", { before: null, after: null }), ctx("s_none"))).status).toBe(404);
  });

  it("updates and deletes user boards with sub-boards; library boards are read-only", async () => {
    const parent = await newBoard("Type");
    const child = await newBoard("Serifs", parent.id);
    expect(child.parentId).toBe(parent.id);
    // one level of nesting only
    expect((await boards.POST(send("/api/boards", "POST", { title: "Too deep", parentId: child.id }))).status).toBe(400);
    expect((await boards.POST(send("/api/boards", "POST", { title: "Orphan", parentId: "b_missing" }))).status).toBe(404);

    const got = await board.GET(get(`/api/boards/${parent.id}`), ctx(parent.id));
    expect(((await got.json()) as { children: Board[] }).children.map((c) => c.id)).toEqual([child.id]);

    const patched = await board.PATCH(send(`/api/boards/${parent.id}`, "PATCH", { title: "Typography" }), ctx(parent.id));
    expect(((await patched.json()) as { board: Board }).board.title).toBe("Typography");

    expect((await board.PATCH(send("/api/boards/motion", "PATCH", { title: "Mine" }), ctx("motion"))).status).toBe(404);
    expect((await board.DELETE(get("/api/boards/motion"), ctx("motion"))).status).toBe(404);

    expect((await board.DELETE(get(`/api/boards/${parent.id}`), ctx(parent.id))).status).toBe(200);
    expect((await board.GET(get(`/api/boards/${child.id}`), ctx(child.id))).status).toBe(404);

    const all = ((await (await boards.GET(get("/api/boards"))).json()) as { boards: Board[] }).boards;
    // 59 library boards plus the virtual Made board (audit 2026-12-09 #101).
    expect(all.filter((x) => x.origin === "library")).toHaveLength(60);
    expect(all[0]).toMatchObject({ id: "made", title: "Made" });
  });
});
