// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BoardSchema, ItemsPageSchema, SavesResponseSchema, type Board, type ItemsPage, type Save } from "@stash/schema";
import { assertLibraryHome, BASE, ctx, get, initTempEnv, send } from "./_helpers";

const env = initTempEnv("stash-api-");
const { dataHome, getStore } = await import("@stash/data");
const [items, item, boards, board, saves, save] = await Promise.all([
  import("@/app/api/items/route"), import("@/app/api/items/[id]/route"), import("@/app/api/boards/route"),
  import("@/app/api/boards/[id]/route"), import("@/app/api/saves/route"), import("@/app/api/saves/[id]/route"),
]);

beforeAll(() => assertLibraryHome(dataHome));
afterAll(() => env.cleanup(getStore));

const listPage = async (q: string): Promise<ItemsPage> => { const r = await items.GET(get(`/api/items${q}`)); expect(r.status).toBe(200); return ItemsPageSchema.parse(await r.json()); };
const newBoard = async (title: string, parentId?: string): Promise<Board> => { const r = await boards.POST(send("/api/boards", "POST", { title, parentId })); expect(r.status).toBe(201); return BoardSchema.parse(((await r.json()) as { board: unknown }).board); };

describe("items API", () => {
  it("lists with cursor paging, board/search/kind filters, single-item fetch, agent ?use=make guard, and 400s", async () => {
    const first = await listPage("?limit=20");
    expect([first.items.length, first.pageInfo.total, first.pageInfo.nextCursor]).toEqual([20, 2640, "20"]);
    expect((await listPage("?limit=20&cursor=20")).items[0]!.id).not.toBe(first.items[0]!.id);

    const motion = await listPage("?board=motion&limit=200");
    expect(motion.items.length).toBeGreaterThan(0);
    expect(motion.items.every((s) => s.boards.includes("motion"))).toBe(true);

    const searched = await listPage("?q=font&limit=50");
    expect(searched.pageInfo.total).toBeGreaterThan(0);
    expect(searched.pageInfo.total).toBeLessThan(2640);
    expect((await listPage("?kind=font-family&limit=5")).items.every((s) => s.kind === "font-family")).toBe(true);

    const id = first.items[0]!.id;
    expect(((await (await item.GET(get(`/api/items/${id}`), ctx(id))).json()) as { item: { id: string } }).item.id).toBe(id);
    expect((await item.GET(get("/api/items/nope"), ctx("nope"))).status).toBe(404);

    const { agentGlobals } = await import("@/agent-server/state");
    const run = "r_" + "e".repeat(32);
    const withRun = (p: string) => new Request(BASE + p, { headers: { "x-stash-agent-run": run } });
    expect((await item.GET(withRun(`/api/items/${id}?use=make`), ctx(id))).status).toBe(403);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c", agentName: "a", conversationId: "c", allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(["other"]), push: () => undefined } as never);
    try {
      expect((await item.GET(withRun(`/api/items/${id}?use=make`), ctx(id))).status).toBe(403);
      expect((await item.GET(withRun(`/api/items/${id}`), ctx(id))).status).toBe(200);
      agentGlobals().runs.get(run)!.sourceItemIds.add(id);
      expect((await item.GET(withRun(`/api/items/${id}?use=make`), ctx(id))).status).toBe(200);
      expect((await item.GET(get(`/api/items/${id}?use=make`), ctx(id))).status).toBe(200);
    } finally { agentGlobals().runs.delete(run); }

    expect((await items.GET(get("/api/items?limit=-3"))).status).toBe(400);
    expect((await items.GET(get("/api/items?kind=spaceship"))).status).toBe(400);
    expect((await items.POST(send("/api/items", "POST", {}))).status).toBe(400);
  });
});

describe("boards & saves API", () => {
  it("saves, reorders, deletes saves, enforces validation/read-only rules, and manages sub-boards", async () => {
    const ids = (await listPage("?board=motion&limit=3")).items.map((s) => s.id);
    const b = await newBoard("Motion picks");
    const created = await saves.POST(send("/api/saves", "POST", { boardId: b.id, itemIds: ids }));
    expect(created.status).toBe(201);
    const [s0, s1, s2] = SavesResponseSchema.parse(await created.json()).saves as [Save, Save, Save];
    expect((await listPage(`?board=${b.id}`)).items.map((s) => s.id)).toEqual(ids);
    expect((await save.PATCH(send(`/api/saves/${s2.id}`, "PATCH", { before: null, after: s0.id }), ctx(s2.id))).status).toBe(200);
    expect((await listPage(`?board=${b.id}`)).items.map((s) => s.id)).toEqual([ids[2], ids[0], ids[1]]);
    expect(await (await saves.DELETE(send("/api/saves", "DELETE", { saveIds: [s1.id] }))).json()).toEqual({ removed: 1 });
    expect((await listPage(`?board=${b.id}`)).items.map((s) => s.id)).toEqual([ids[2], ids[0]]);
    expect(SavesResponseSchema.parse(await (await saves.GET(get(`/api/saves?boardId=${b.id}`))).json()).saves.map((s) => s.id)).toEqual([s2.id, s0.id]);

    expect((await saves.POST(send("/api/saves", "POST", { boardId: "motion", itemIds: [ids[0]] }))).status).toBe(403);
    expect((await saves.POST(send("/api/saves", "POST", { boardId: b.id, itemIds: ["no-such-item"] }))).status).toBe(404);
    expect((await saves.POST(send("/api/saves", "POST", "{not json"))).status).toBe(400);
    expect((await saves.POST(send("/api/saves", "POST", { boardId: "x", itemIds: [] }))).status).toBe(400);
    expect((await saves.DELETE(send("/api/saves", "DELETE", { saveIds: "s_1" }))).status).toBe(400);
    expect((await boards.POST(send("/api/boards", "POST", { title: "" }))).status).toBe(400);
    expect((await save.PATCH(send("/api/saves/x", "PATCH", { before: 1 }), ctx("x"))).status).toBe(400);
    expect((await save.PATCH(send("/api/saves/s_none", "PATCH", { before: null, after: null }), ctx("s_none"))).status).toBe(404);
    expect((await board.PATCH(send(`/api/boards/${b.id}`, "PATCH", { title: 5 }), ctx(b.id))).status).toBe(400);

    const parent = await newBoard("Type"), child = await newBoard("Serifs", parent.id);
    expect(child.parentId).toBe(parent.id);
    expect((await boards.POST(send("/api/boards", "POST", { title: "Too deep", parentId: child.id }))).status).toBe(400);
    expect((await boards.POST(send("/api/boards", "POST", { title: "Orphan", parentId: "b_missing" }))).status).toBe(404);
    expect(((await (await board.GET(get(`/api/boards/${parent.id}`), ctx(parent.id))).json()) as { children: Board[] }).children.map((c) => c.id)).toEqual([child.id]);
    expect(((await (await board.PATCH(send(`/api/boards/${parent.id}`, "PATCH", { title: "Typography" }), ctx(parent.id))).json()) as { board: Board }).board.title).toBe("Typography");
    expect((await board.PATCH(send("/api/boards/motion", "PATCH", { title: "Mine" }), ctx("motion"))).status).toBe(403);
    expect((await board.DELETE(get("/api/boards/motion"), ctx("motion"))).status).toBe(403);
    // Deleting needs the digest of its preview; without it nothing goes.
    expect((await board.DELETE(get(`/api/boards/${parent.id}`), ctx(parent.id))).status).toBe(400);
    expect((await board.GET(get(`/api/boards/${child.id}`), ctx(child.id))).status).toBe(200);
    const { impact } = (await (await board.DELETE(get(`/api/boards/${parent.id}?preview=1`), ctx(parent.id))).json()) as { impact: { digest: string } };
    expect((await board.DELETE(get(`/api/boards/${parent.id}?digest=${impact.digest}`), ctx(parent.id))).status).toBe(200);
    expect((await board.GET(get(`/api/boards/${child.id}`), ctx(child.id))).status).toBe(404);

    const all = ((await (await boards.GET(get("/api/boards"))).json()) as { boards: Board[] }).boards;
    expect(all.filter((x) => x.origin === "library")).toHaveLength(60);
    expect(all[0]).toMatchObject({ id: "made", title: "Made" });
  });
});
