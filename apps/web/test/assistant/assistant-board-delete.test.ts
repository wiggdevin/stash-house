// @vitest-environment node
/**
 * F11: an outside assistant may delete only a board that the same connection created, under the board grant. The
 * delete leaves items alone and is a receipt the app can undo; a board put back by undo is never deletable again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { solidPng } from "../ephemeral/images";
import { tempStore } from "../agent/server/helpers";

tempStore("assistant-board-delete");
const { getStore, createCredential, buildUserItem, saveUpload, ReceiptStore } = await import("@stash/data");
const guard = await import("@/assistant-server/guard");
const ledger = await import("@/assistant-server/ledger");
const [aBoards, aBoard, undoRoute] = await Promise.all([
  import("@/app/api/assistant/boards/route"), import("@/app/api/assistant/boards/[id]/route"), import("@/app/api/agent/undo/route"),
]);

const base = "http://127.0.0.1:5590";
const READ = ["library:read", "boards:read"], BOARDS = [...READ, "boards:create"];
const store = () => getStore(fixtureScope());
const token = (scopes: string[], name = "Test client") => createCredential(store(), { kind: "assistant", name, scopes });
const cli = (path: string, t: string, method = "GET", body?: unknown) => new Request(base + path, {
  method, headers: { authorization: `Bearer ${t}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body),
});
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const del = async (t: string, id: string) => {
  const r = await aBoard.DELETE(cli(`/api/assistant/boards/${encodeURIComponent(id)}`, t, "DELETE"), ctx(encodeURIComponent(id)));
  return { status: r.status, body: await r.json() as Record<string, unknown> };
};
const create = async (t: string, title: string) => {
  const r = await aBoards.POST(cli("/api/assistant/boards", t, "POST", { title }));
  expect(r.status).toBe(201);
  return (await r.json()).board.id as string;
};
function imageItem(title: string) {
  const s = store(), up = saveUpload(solidPng(60, 40, [20, 90, 160]), s);
  const item = buildUserItem({ kind: "image", title, owned: true, payload: { media: { root: "store", path: up.path }, width: 60, height: 40 } });
  s.putItem(item);
  return item.id;
}
const person = (body: unknown) => new Request(`${base}/api/agent/undo`, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });

beforeEach(() => { vi.stubEnv("STASH_AUTH_MODE", "open"); guard.resetAssistantRateForTests(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("assistant board deletes", () => {
  it("deletes its own board with its saves as one undoable receipt; items stay; the board put back by undo cannot be deleted again", async () => {
    const t = token(BOARDS, "Claude Code"), id = await create(t.token, "Scratch moods");
    const a = imageItem("Kept one"), b = imageItem("Kept two");
    store().addSaves(id, [a, b]);
    const items = store().listItems().length;

    const r = await del(t.token, id);
    expect(r).toEqual({ status: 200, body: { deleted: id, removedSaves: 2, receiptId: expect.any(String) } });
    expect(store().getBoard(id)).toBeNull();
    expect([store().listItems().length, !!store().getItem(a), !!store().getItem(b)]).toEqual([items, true, true]);
    expect(ledger.quotaUsed(store(), t.credential.id, "boardDeletes")).toBe(1);

    // The app lists it with the assistant scope and undoes it as the person.
    const receipt = new ReceiptStore(store()).get(String(r.body.receiptId))!;
    expect([receipt.scope, receipt.summary, receipt.undoneAt]).toEqual([guard.ASSISTANT_RECEIPT_SCOPE, 'Claude Code deleted board "Scratch moods"', null]);
    const listed = await (await undoRoute.GET(new Request(`${base}/api/agent/undo?scope=assistant`))).json();
    expect(listed.receipts.map((x: { id: string }) => x.id)).toContain(receipt.id);
    const undone = await undoRoute.POST(person({ receiptId: receipt.id }));
    expect(undone.status, JSON.stringify(await undone.clone().json())).toBe(200);
    const back = store().getBoard(id)!;
    expect([back.title, back.itemCount]).toEqual(["Scratch moods", 2]);

    // Same id, same creation time, but the ledger forgot it on delete: refused.
    const again = await del(t.token, id);
    expect([again.status, again.body.error]).toEqual([403, "forbidden: this connection may delete only boards it created itself"]);
    expect(store().getBoard(id)).not.toBeNull();
  });

  it("refuses every board it did not create: the owner's, another connection's, one re-created with the same id, unknown ids, and nested boards", async () => {
    const mine = token(BOARDS), other = token(BOARDS, "Other client");
    const own = store().createBoard({ title: "Owner board" });
    const theirs = await create(other.token, "Their board");
    const refused = async (id: string, status = 403) => { const r = await del(mine.token, id); expect(r.status, `${id}: ${JSON.stringify(r.body)}`).toBe(status); expect(store().getBoard(id)).not.toBeNull(); };
    await refused(own.id);
    await refused(theirs);

    // A board deleted elsewhere and created again under the same id is a different board.
    const gone = await create(mine.token, "Recycled");
    const createdAt = store().getBoard(gone)!.createdAt!;
    store().deleteBoard(gone);
    vi.useFakeTimers({ now: Date.parse(createdAt) + 5_000, toFake: ["Date"] });
    try { store().createBoard({ id: gone, title: "Recycled" }); } finally { vi.useRealTimers(); }
    expect(store().getBoard(gone)!.createdAt).not.toBe(createdAt);
    await refused(gone);

    // Its own board, but holding a board of the owner's: refused, nothing deleted.
    const parent = await create(mine.token, "Parent");
    store().createBoard({ title: "Owner child", parentId: parent });
    await refused(parent, 409);

    expect((await del(mine.token, "b_unknown")).status).toBe(404);
    expect((await del(mine.token, "x".repeat(201))).status).toBe(404);
    expect(ledger.quotaUsed(store(), mine.credential.id, "boardDeletes")).toBe(0);
  });

  it("needs the board grant, honours the daily quota, and puts the creator back when the delete fails", async () => {
    const t = token(BOARDS), id = await create(t.token, "Mine");
    for (const scopes of [READ, [...READ, "saves:create"], [...READ, "previews:read"]]) {
      const r = await del(token(scopes).token, id);
      expect([r.status, r.body.error]).toEqual([403, expect.stringContaining('tick "create boards"')]);
    }
    // Re-running setup makes a new credential: it cannot delete the old credential's boards.
    const again = token(BOARDS);
    expect((await del(again.token, id)).status).toBe(403);

    expect(ledger.takeQuota(store(), t.credential.id, "boardDeletes", guard.ASSISTANT_LIMITS.boardDeletesPerDay, guard.ASSISTANT_LIMITS.boardDeletesPerDay)).toBe(true);
    const over = await del(t.token, id);
    expect([over.status, over.body.error]).toEqual([429, `limit reached: ${guard.ASSISTANT_LIMITS.boardDeletesPerDay} board deletions a day`]);
    expect(store().getBoard(id)).not.toBeNull();
    ledger.returnQuota(store(), t.credential.id, "boardDeletes", guard.ASSISTANT_LIMITS.boardDeletesPerDay);

    const createdAt = store().getBoard(id)!.createdAt!;
    const spy = vi.spyOn(ReceiptStore.prototype, "record").mockImplementation(() => { throw new Error("disk full"); });
    try { expect((await del(t.token, id)).status).toBe(500); } finally { spy.mockRestore(); }
    expect([!!store().getBoard(id), ledger.assistantBoardCreator(store(), id, createdAt), ledger.quotaUsed(store(), t.credential.id, "boardDeletes")]).toEqual([true, t.credential.id, 0]);
    expect((await del(t.token, id)).status).toBe(200);
  });

  it("a create whose creator record fails leaves no board and no quota charge", async () => {
    const t = token(BOARDS), before = store().listBoards().length;
    const { DatabaseSync } = await import("node:sqlite");
    ledger.quotaUsed(store(), t.credential.id, "boards");
    const db = new DatabaseSync(process.env.STASH_DB!);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("CREATE TRIGGER fail_creator BEFORE INSERT ON assistant_boards BEGIN SELECT RAISE(ABORT, 'creator record failed'); END");
    try {
      const r = await aBoards.POST(cli("/api/assistant/boards", t.token, "POST", { title: "Half made" })).catch(() => ({ status: 500 }));
      expect(r.status).toBe(500);
    } finally { db.exec("DROP TRIGGER fail_creator"); db.close(); }
    expect([store().listBoards().length, ledger.quotaUsed(store(), t.credential.id, "boards")]).toEqual([before, 0]);
  });

  it("never notes a board without its creation time", () => {
    const t = token(BOARDS);
    ledger.recordAssistantBoard(store(), "b_blank", "", t.credential.id);
    expect(ledger.assistantBoardCreator(store(), "b_blank", "")).toBeNull();
  });
});
