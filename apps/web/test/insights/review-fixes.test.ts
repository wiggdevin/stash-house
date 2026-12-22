// @vitest-environment node
// Review of feat/vu-insights at 949c02d: each case failed for the stated reason before its fix.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { URL_BASE, useInsightHome } from "./flow-kit";

useInsightHome("review");
const data = await import("@stash/data");
const { insightView } = await import("@/library/server/insights");
const { findSummary, similarItems } = await import("@/library/server/catalog");
const boardOne = await import("@/app/api/boards/[id]/route");
const { AGENT_CHANGE_ROWS_MAX } = await import("@stash/schema");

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
    const del = await call(boardOne.DELETE, `boards/${big.id}`, "DELETE", undefined, { id: big.id });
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

