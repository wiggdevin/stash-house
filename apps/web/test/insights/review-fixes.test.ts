// @vitest-environment node
// Review of feat/vu-insights at 949c02d: each case failed for the stated reason before its fix.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { URL_BASE, useInsightHome } from "./flow-kit";

useInsightHome("review");
const data = await import("@stash/data");
const { insightView } = await import("@/library/server/insights");
const { findBoard, findSummary, listItems, similarItems, userBoards } = await import("@/library/server/catalog");
const boardOne = await import("@/app/api/boards/[id]/route");
const itemsRoute = await import("@/app/api/items/route");
const facetsRoute = await import("@/app/api/facets/route");
const boardsRoute = await import("@/app/api/boards/route");
const { facets } = await import("@/library/server/catalog");
const { inboxPage } = await import("@/library/server/inbox");
const itemOne = await import("@/app/api/items/[id]/route");
const { setOllamaTransport } = await import("@/insights-server/ollama");
const { clearQueryVectors } = await import("@/library/server/insight-search");
const { fakeOllama } = await import("./fake-ollama");
const { AGENT_CHANGE_ROWS_MAX, CreateItemInputSchema } = await import("@stash/schema");
const { CREATE_INPUTS } = await import("@stash/schema/fixtures");

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
async function call(h: unknown, path: string, method = "GET", body?: unknown, params: Record<string, string> = {}) {
  const req = new Request(URL_BASE + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await (h as Handler)(req, { params: Promise.resolve(params) });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

const db = () => data.getIdentityStore().db;
const insight = (scope: string, id: string, title: string) => db().prepare(`INSERT INTO item_insights (workspace_id, item_id, media_key, status, version, pixels_json, caption_json, embedding, embed_key, attempts, next_at, created_at, updated_at)
  VALUES (?,?,?,'ready',1,?,?,NULL,NULL,0,0,?,?) ON CONFLICT DO UPDATE SET caption_json=excluded.caption_json, updated_at=excluded.updated_at`)
  .run(scope, id, "m", JSON.stringify({ width: 4, height: 3, palette: [{ hex: "c0392b", weight: 1 }], descriptor: [0.1], dhash: "0".repeat(16) }), JSON.stringify({ title, caption: "c", tags: ["t"] }), Date.now(), Date.now());

let store: InstanceType<typeof data.Store>;
beforeAll(() => { store = data.getStore(fixtureScope()); });
afterAll(() => vi.unstubAllEnvs());

describe("1: insights resolve by item origin", () => {
  it("a workspace row under a library item's id never reaches that library item, here or in the shared pool", () => {
    insight(store.scope.workspaceId, "lib-red", "Workspace secret");
    insight(data.LIBRARY_INSIGHT_SCOPE, "lib-red", "Library caption");
    const lib = findSummary("lib-red", store)!;
    expect(lib.origin).toBe("library");
    expect(insightView(store).enrich(lib).insight?.suggestedTitle).toBe("Library caption");
    // The library pool is built once for every workspace: nothing workspace-specific may be in it.
    similarItems("lib-red", 10, store);
    const titles = JSON.stringify(similarItems("lib-red", 10, store));
    expect(titles).not.toContain("Workspace secret");
  });
});

describe("2 and 8: the single board delete refuses what it cannot undo and checks the preview", () => {
  it("answers 413 to preview and delete for a tree over the undo limit, writing nothing", async () => {
    const big = store.createBoard({ title: "Big" });
    const itemId = store.listItems()[0]?.id ?? "lib-red";
    db().prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at)
      SELECT ?, ?, 's_big_' || i, ?, ?, 'p' || i, printf('b%06d', i), NULL, '2026-01-01T00:00:00.000Z' FROM n`)
      .run(AGENT_CHANGE_ROWS_MAX + 1, store.scope.workspaceId, store.scope.userId, big.id, itemId);
    const pre = await call(boardOne.DELETE, `boards/${big.id}?preview=1`, "DELETE", undefined, { id: big.id });
    const del = await call(boardOne.DELETE, `boards/${big.id}?digest=${"0".repeat(64)}`, "DELETE", undefined, { id: big.id });
    expect([pre.status, pre.body.code, del.status, del.body.code, del.body.impact.removedSaves]).toEqual([413, "too_large", 413, "too_large", AGENT_CHANGE_ROWS_MAX + 1]);
    expect([store.getBoard(big.id)?.id, store.listSaves(big.id).length]).toEqual([big.id, AGENT_CHANGE_ROWS_MAX + 1]);
    db().prepare("DELETE FROM saves WHERE board_id = ?").run(big.id);
  }, 30_000);

  it("deletes with the preview digest and answers 409 with the new impact when a save was added since", async () => {
    const b = store.createBoard({ title: "One" });
    const pre = await call(boardOne.DELETE, `boards/${b.id}?preview=1`, "DELETE", undefined, { id: b.id });
    store.addSaves(b.id, ["lib-red"]);
    const stale = await call(boardOne.DELETE, `boards/${b.id}?digest=${pre.body.impact.digest}`, "DELETE", undefined, { id: b.id });
    expect([stale.status, stale.body.code, stale.body.impact.removedSaves, store.getBoard(b.id)?.id]).toEqual([409, "changed", 1, b.id]);
    const ok = await call(boardOne.DELETE, `boards/${b.id}?digest=${stale.body.impact.digest}`, "DELETE", undefined, { id: b.id });
    expect([ok.status, typeof ok.body.undoId, store.getBoard(b.id)]).toEqual([200, "string", null]);
  });
});


describe("4: a save an older release put on a smart board reads as a pin", () => {
  it("is shown, counted and filed, keeps its part; an exclude hides it without deleting the row", () => {
    const smart = data.createSmartBoard(store, { title: "Strays" }, JSON.stringify({ q: "matches-nothing-at-all" }));
    const plain = store.createBoard({ title: "Carrier" });
    const own = store.putItem(data.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Stray own" })));
    store.addSaves(plain.id, [own.id], "palette");
    db().prepare("UPDATE saves SET board_id=? WHERE workspace_id=? AND board_id=?").run(smart.id, store.scope.workspaceId, plain.id);
    const ids = () => listItems({ board: smart.id, limit: 50 }, store).items.map((x) => x.id);
    expect(ids()).toEqual([own.id]);
    expect([findBoard(smart.id, store)?.itemCount, userBoards(store).find((b) => b.id === smart.id)?.itemCount]).toEqual([1, 1]);
    expect(data.listUnfiledItemIds(store)).not.toContain(own.id);
    expect(store.listSaves(smart.id).map((x) => [x.itemId, x.part])).toEqual([[own.id, "palette"]]);
    data.setSmartPick(store, smart.id, own.id, "exclude");
    expect([ids(), store.listSaves(smart.id).length]).toEqual([[], 1]);
  });
});

describe("7: creating an item into a smart board", () => {
  it("answers 409 and leaves no item behind", async () => {
    const smart = data.createSmartBoard(store, { title: "Smart target" }, JSON.stringify({ q: "x" }));
    const before = store.listItems().length;
    const res = await call(itemsRoute.POST, "items", "POST", { ...CREATE_INPUTS.link, title: "Into smart", boardId: smart.id });
    expect([res.status, res.body.code, store.listItems().length]).toEqual([409, expect.any(String), before]);
  });
});

describe("13: an owner edit and its field marks commit together", () => {
  it("a failed mark write leaves the item as it was, so a cleared field is never refilled", async () => {
    const own = store.putItem(data.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "Marked", tags: ["keep"] })));
    const spy = vi.spyOn(data.Store.prototype, "markItemFields").mockImplementation(() => { throw new Error("database is locked"); });
    try {
      const res = await call(itemOne.PATCH, `items/${own.id}`, "PATCH", { tags: [] }, { id: own.id });
      expect(res.status).toBe(500);
    } finally { spy.mockRestore(); }
    expect(store.getItem(own.id)?.tags).toEqual(["keep"]);
    const ok = await call(itemOne.PATCH, `items/${own.id}`, "PATCH", { tags: [] }, { id: own.id });
    expect([ok.status, store.getItem(own.id)?.tags]).toEqual([200, []]);
  });
});

describe("10: a semantic rule's vector is queued off the listing and retried with backoff", () => {
  it("a listing starts no request itself; after the model was down it recovers on the next attempt", async () => {
    let down = true;
    const fake = fakeOllama({ down: () => down });
    setOllamaTransport(fake.transport);
    clearQueryVectors();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const smart = data.createSmartBoard(store, { title: "Dusk" }, JSON.stringify({ semantic: "evening sky" }));
      const list = () => listItems({ board: smart.id, limit: 50 }, store);
      list();
      expect(fake.calls.length).toBe(0); // nothing started inside the synchronous listing
      await vi.advanceTimersByTimeAsync(10);
      const failed = fake.calls.length;
      expect(failed).toBe(1);
      expect(data.readSmartBoard(store, smart.id)?.vector).toBeNull();
      list(); list(); // reads while it waits do not start more requests
      await vi.advanceTimersByTimeAsync(10);
      expect(fake.calls.length).toBe(failed);
      down = false;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(data.readSmartBoard(store, smart.id)?.vector).not.toBeNull();
    } finally {
      vi.useRealTimers();
      setOllamaTransport(null);
    }
  });
});

describe("16: facets count the candidates the ranked listing keeps", () => {
  it("nearColor and an image query narrow facets exactly as they narrow GET /api/items", async () => {
    store.putItem(data.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title: "No palette" })));
    const all = await call(facetsRoute.GET, "facets");
    const near = await call(facetsRoute.GET, "facets?nearColor=c0392b");
    const listed = await call(itemsRoute.GET, "items?nearColor=c0392b&limit=200");
    expect(near.status).toBe(200);
    expect(near.body.total).toBe(listed.body.pageInfo.total);
    expect(near.body.total).toBeLessThan(all.body.total);
    const image = { width: 4, height: 3, palette: [{ hex: "c0392b", weight: 1 }], descriptor: [0.1], dhash: "0".repeat(16), embedding: null } as never;
    const byImage = facets({}, store, { image }), page = listItems({ limit: 200 }, store, { image });
    expect([byImage.total, byImage.total < all.body.total]).toEqual([page.total, true]);
    const both = await call(facetsRoute.GET, "facets?nearColor=c0392b&imageQueryId=x");
    expect(both.status).toBe(400);
  });
});

describe("17: paging that holds still", () => {
  const own = (title: string) => store.putItem(data.buildUserItem(CreateItemInputSchema.parse({ ...CREATE_INPUTS.link, title })));
  it("the inbox continues after the last entry shown, however many were dismissed meanwhile", () => {
    for (const t of ["In 1", "In 2", "In 3", "In 4"]) own(t);
    const order = inboxPage(store, { limit: 200 })!.entries.map((e) => e.item.id);
    const first = inboxPage(store, { limit: 2 })!;
    expect(first.entries.map((e) => e.item.id)).toEqual(order.slice(0, 2));
    data.dismissInboxItems(store, order.slice(0, 2));
    const second = inboxPage(store, { limit: 2, cursor: first.pageInfo.nextCursor! })!;
    expect(second.entries.map((e) => e.item.id)).toEqual(order.slice(2, 4));
    expect(inboxPage(store, { cursor: "2" })).toBeNull();
    data.restoreInboxItems(store, order.slice(0, 2));
  });
  it("ranked results page over the order the first page ranked, and an unknown cursor answers 410", async () => {
    for (const t of ["Red 1", "Red 2", "Red 3"]) insight(store.scope.workspaceId, own(t).id, t);
    const order = listItems({ nearColor: "c0392b", limit: 200 }, store).items.map((s) => s.id);
    expect(order.length).toBeGreaterThanOrEqual(3);
    const p1 = await call(itemsRoute.GET, "items?nearColor=c0392b&limit=1");
    // A newer, equally close item arrives between pages: it ranks first now, and must not shift page two.
    insight(store.scope.workspaceId, own("Red new").id, "Red new");
    const p2 = await call(itemsRoute.GET, `items?nearColor=c0392b&limit=1&cursor=${p1.body.pageInfo.nextCursor}`);
    expect([p1.body.items[0].id, p2.body.items[0].id, p2.body.pageInfo.total]).toEqual([order[0], order[1], order.length]);
    expect(p1.body.pageInfo.nextCursor).toMatch(/^r1\./);
    const gone = await call(itemsRoute.GET, "items?nearColor=c0392b&limit=1&cursor=r1.0123456789abcdef.1");
    const other = await call(itemsRoute.GET, `items?nearColor=f0f0f0&limit=1&cursor=${p1.body.pageInfo.nextCursor}`);
    expect([gone.status, gone.body.code, other.status]).toEqual([410, "cursor_expired", 410]);
  });
});

describe("nit: smart boards are not save targets", () => {
  it("GET /api/boards says writable: false for a smart board and true for an ordinary one", async () => {
    const smart = data.createSmartBoard(store, { title: "Not a target" }, JSON.stringify({ q: "x" })), plain = store.createBoard({ title: "A target" });
    const boards = (await call(boardsRoute.GET, "boards")).body.boards as { id: string; writable: boolean }[];
    expect([boards.find((b) => b.id === smart.id)?.writable, boards.find((b) => b.id === plain.id)?.writable]).toEqual([false, true]);
  });
});
