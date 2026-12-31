// @vitest-environment node
// F7 inbox suggestions, F8 smart boards and F9 board deletion, end to end through the routes with the fake model.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MADE_BOARD_ID, type StashItem } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { fakeOllama, syntheticImage } from "./fake-ollama";
import { saver, URL_BASE, useInsightHome } from "./flow-kit";

// The first test analyses seventeen pictures: about four seconds beside the other files. Past the default five it would be
// cut off with its work still running, and that work then changes the counts in the tests after it.
vi.setConfig({ testTimeout: 60_000 });
useInsightHome("boards");
const data = await import("@stash/data");
const { runInsightsPass } = await import("@/insights-server/worker");
const { setOllamaTransport } = await import("@/insights-server/ollama");
const inbox = await import("@/app/api/inbox/route");
const dismiss = await import("@/app/api/inbox/dismiss/route");
const undismiss = await import("@/app/api/inbox/undismiss/route");
const smartNew = await import("@/app/api/boards/smart/route");
const smartOne = await import("@/app/api/boards/[id]/smart/route");
const picks = await import("@/app/api/boards/[id]/smart/picks/route");
const boardOne = await import("@/app/api/boards/[id]/route");
const boardsAll = await import("@/app/api/boards/route");
const merge = await import("@/app/api/boards/[id]/merge/route");
const duplicate = await import("@/app/api/boards/[id]/duplicate/route");
const saves = await import("@/app/api/saves/route");
const saveOne = await import("@/app/api/saves/[id]/route");
const batch = await import("@/app/api/saves/batch/route");
const deletions = await import("@/app/api/boards/deletions/route");
const undo = await import("@/app/api/boards/deletions/[id]/undo/route");
const items = await import("@/app/api/items/route");
const { AGENT_RUN_HEADER } = await import("@/agent-server/errors");

const fake = fakeOllama();
const db = () => data.getIdentityStore().db;
const pass = async () => { db().exec("UPDATE item_insights SET next_at=0"); return runInsightsPass({ db: db(), transport: fake.transport }); };
type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response> | Response;
const ctx = (p: Record<string, string> = {}) => ({ params: Promise.resolve(p) });
async function call(h: unknown, path: string, method = "GET", body?: unknown, params: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const req = new Request(URL_BASE + path, { method, headers: body === undefined ? headers : { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await (h as Handler)(req, ctx(params));
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
type Entry = { item: { id: string }; suggestions: { boardId: string; title: string; score: number; reasons: string[] }[] };
const inboxPage = async (q = "limit=200") => (await call(inbox.GET, `inbox?${q}`)).body as { entries: Entry[]; pageInfo: { total: number; nextCursor: string | null }; dismissed: number };
const listIds = async (q: string) => { const r = await call(items.GET, `items?${q}`); expect(r.status, q).toBe(200); return r.body as { items: { id: string }[]; pageInfo: { total: number; nextCursor: string | null } }; };
const RED = (n = 0) => syntheticImage(["E8552A", "E0602F", "F04A20", "D85030", "EA5E28", "E24C2C"][n % 6]!, "F2A03C");
const BLUE = (n = 0) => syntheticImage(["2A5BE8", "3060E0", "2450F0", "3A68D8"][n % 4]!, "3C7AF2");
const GREEN = (n = 0) => syntheticImage(["2AE85B", "30E060", "24F050"][n % 3]!, "3CF27A");

let scope: ReturnType<typeof fixtureScope>, save: (title: string, bytes: Uint8Array) => StashItem, store: InstanceType<typeof data.Store>;
let n = 0;
const put = (bytes: Uint8Array) => save(`(${++n}) Pinterest`, bytes);
beforeAll(async () => { scope = fixtureScope(); save = await saver(scope); store = data.getStore(scope); setOllamaTransport(fake.transport); });
afterAll(() => { setOllamaTransport(null); vi.unstubAllEnvs(); });

describe("F7: inbox suggestions", () => {
  it("suggests only boards the item clearly belongs on, with reasons; distractors and thin boards get nothing", async () => {
    const reds = [0, 1, 2].map((i) => put(RED(i))), blues = [0, 1, 2].map((i) => put(BLUE(i)));
    const mixed = [put(RED(3)), put(BLUE(3)), put(GREEN(0))], thin = [put(GREEN(1)), put(GREEN(2))];
    const extra = [0, 1, 2, 3].map((i) => put(i % 2 ? BLUE(i) : GREEN(i))); // a catalogue large enough for the relative cutoff
    const newRed = put(RED(4)), newGreen = put(GREEN(0));
    await pass();
    const sunsets = store.createBoard({ title: "Sunsets" }), bikes = store.createBoard({ title: "Bikes" });
    const mix = store.createBoard({ title: "Mixed" }), ferns = store.createBoard({ title: "Ferns" });
    store.addSaves(sunsets.id, reds.map((s) => s.id)); store.addSaves(bikes.id, blues.map((s) => s.id));
    store.addSaves(mix.id, mixed.map((s) => s.id)); store.addSaves(ferns.id, thin.map((s) => s.id));
    const page = await inboxPage();
    const of = (id: string) => page.entries.find((e) => e.item.id === id)!;
    expect(page.entries[0]!.item.id).toBe(newGreen.id); // newest first
    expect(page.pageInfo.total).toBe(page.entries.length);
    const red = of(newRed.id);
    expect(red.suggestions.map((x) => x.title), JSON.stringify(red)).toEqual(["Sunsets"]);
    expect(red.suggestions[0]!.reasons.length).toBeGreaterThan(0);
    // Green has a 2-picture board (too thin) and a mixed board (too far): no suggestion beats a bad one.
    expect(of(newGreen.id).suggestions, JSON.stringify(of(newGreen.id))).toEqual([]);
    for (const e of extra) expect(of(e.id).suggestions.every((x) => x.title !== "Mixed")).toBe(true);
    // Suggestions file nothing.
    expect(store.listSaves(sunsets.id).length).toBe(3);
  });

  it("dismiss hides, undismiss restores, paging carries a total", async () => {
    const before = await inboxPage();
    const first = before.entries[0]!.item.id;
    expect((await call(dismiss.POST, "inbox/dismiss", "POST", { itemIds: [first] })).body).toEqual({ dismissed: [first] });
    const after = await inboxPage();
    expect([after.entries.some((e) => e.item.id === first), after.dismissed, after.pageInfo.total]).toEqual([false, 1, before.pageInfo.total - 1]);
    const hidden = await inboxPage("dismissed=1");
    expect([hidden.entries.map((e) => e.item.id), hidden.entries[0]!.suggestions]).toEqual([[first], []]);
    expect(store.getItem(first)).not.toBeNull();
    expect((await call(undismiss.POST, "inbox/undismiss", "POST", { itemIds: [first] })).body).toEqual({ restored: [first] });
    const one = await inboxPage("limit=1");
    expect([one.entries.length, one.pageInfo.total, typeof one.pageInfo.nextCursor]).toEqual([1, before.pageInfo.total, "string"]);
    const two = await inboxPage(`limit=1&cursor=${one.pageInfo.nextCursor}`);
    expect(two.entries[0]!.item.id).toBe(before.entries[1]!.item.id);
  });

  it("count=1 gives the nav the same totals as the list, with no entries to suggest for", async () => {
    const full = await inboxPage(), count = await inboxPage("count=1");
    expect(count).toEqual({ entries: [], pageInfo: { nextCursor: null, total: full.pageInfo.total }, dismissed: full.dismissed });
  });
});

describe("F8: smart boards", () => {
  it("fills live after a new insight, counts and covers it, pages it, and keeps pins and excludes over a rule edit", async () => {
    const made = await call(smartNew.POST, "boards/smart", "POST", { title: "Evenings", rule: { semantic: "evening sky by the sea" } });
    expect([made.status, made.body.board.kind, made.body.semantic]).toEqual([201, "smart", "ready"]);
    const id = made.body.board.id as string;
    const before = await listIds(`board=${id}&limit=200`);
    const fresh = put(RED(5));
    expect((await listIds(`board=${id}&limit=200`)).items.map((s) => s.id)).not.toContain(fresh.id); // not analysed yet
    await pass();
    const after = await listIds(`board=${id}&limit=200`);
    expect(after.items.map((s) => s.id)).toContain(fresh.id);
    expect(after.pageInfo.total).toBe(before.pageInfo.total + 1);
    const board = (await call(boardOne.GET, `boards/${id}`, "GET", undefined, { id })).body.board;
    expect([board.kind, board.itemCount]).toEqual(["smart", after.pageInfo.total]);
    const listed = (await call(boardsAll.GET, "boards")).body.boards.find((b: { id: string }) => b.id === id);
    expect([listed.kind, listed.itemCount]).toEqual(["smart", after.pageInfo.total]);
    const card = (await import("@/library/server/catalog")).boardCard(board, store);
    expect(card.coverUrl).toBeTruthy();
    const p1 = await listIds(`board=${id}&limit=2`), p2 = await listIds(`board=${id}&limit=2&cursor=${p1.pageInfo.nextCursor}`);
    expect([p1.items.length, p1.pageInfo.total, p2.items.some((s) => p1.items.some((t) => t.id === s.id))]).toEqual([2, after.pageInfo.total, false]);
    // Pin a blue picture in, keep a red one out; both survive changing the rule.
    const blue = put(BLUE(1)), out = after.items[0]!.id;
    expect((await call(picks.PUT, `boards/${id}/smart/picks`, "PUT", { itemId: blue.id, mode: "pin" }, { id })).status).toBe(200);
    expect((await call(picks.PUT, `boards/${id}/smart/picks`, "PUT", { itemId: out, mode: "exclude" }, { id })).status).toBe(200);
    let ids = (await listIds(`board=${id}&limit=200`)).items.map((s) => s.id);
    expect([ids[0], ids.includes(out)]).toEqual([blue.id, false]);
    const edited = await call(smartOne.PATCH, `boards/${id}/smart`, "PATCH", { rule: { semantic: "golden horizon over water" } }, { id });
    expect([edited.status, edited.body.pins, edited.body.excludes]).toEqual([200, [blue.id], [out]]);
    ids = (await listIds(`board=${id}&limit=200`)).items.map((s) => s.id);
    expect([ids[0], ids.includes(out), ids.includes(fresh.id) || fresh.id === out]).toEqual([blue.id, false, true]);
    expect((await call(picks.PUT, `boards/${id}/smart/picks`, "PUT", { itemId: "u_" + "0".repeat(32), mode: "pin" }, { id })).status).toBe(404);
  });

  it("refuses save-into, reorder, merge and duplicate with a plain message, and runs cannot write smart boards", async () => {
    const id = (await call(smartNew.POST, "boards/smart", "POST", { title: "Bikes smart", rule: { semantic: "bicycle on a city street" } })).body.board.id as string;
    const plain = store.createBoard({ title: "Plain" }), it1 = put(BLUE(2));
    store.addSaves(plain.id, [it1.id]);
    const refusals = [
      await call(saves.POST, "saves", "POST", { boardId: id, itemIds: [it1.id] }),
      await call(batch.POST, "saves/batch", "POST", { action: "copy", boardId: plain.id, saveIds: store.listSaves(plain.id).map((s) => s.id), destinationId: id }),
      await call(merge.POST, `boards/${id}/merge`, "POST", { sourceIds: [plain.id] }, { id }),
      await call(duplicate.POST, `boards/${id}/duplicate`, "POST", {}, { id }),
    ];
    expect(refusals.map((r) => r.status), JSON.stringify(refusals)).toEqual([409, 409, 409, 409]);
    for (const r of refusals) expect(String(r.body.error)).toMatch(/smart board/i);
    db().prepare("INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (?,?,?,?,?,NULL,'a0',NULL,'2026-01-01')").run(scope.workspaceId, scope.userId, "s_stray_web", id, it1.id);
    expect((await call(saveOne.PATCH, "saves/s_stray_web", "PATCH", { before: null, after: null }, { id: "s_stray_web" })).status).toBe(409);
    store.removeSaves(["s_stray_web"]);
    const run = await call(smartNew.POST, "boards/smart", "POST", { title: "x", rule: { q: "x" } }, {}, { [AGENT_RUN_HEADER]: "r_1" });
    expect([run.status, run.body.code]).toEqual([409, "run_not_supported"]);
    expect((await call(smartOne.GET, `boards/${plain.id}/smart`, "GET", undefined, { id: plain.id })).status).toBe(404);
  });

  it("is invisible to another workspace", async () => {
    const id = (await call(smartNew.POST, "boards/smart", "POST", { title: "Mine", rule: { q: "pinterest" } })).body.board.id as string;
    db().prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_other_web', 'Other', 0)").run();
    db().prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('ws_other_web',?,'owner',0,0)").run(scope.userId);
    const other = new data.Store({ workspaceId: "ws_other_web", userId: scope.userId }, db());
    const { userBoards } = await import("@/library/server/catalog");
    expect([data.readSmartBoard(other, id), userBoards(other).length, data.listUnfiledItemIds(other)]).toEqual([null, 0, []]);
  });
});

describe("F9: board deletion from the owner UI", () => {
  it("previews, deletes several, and undo restores the exact ids, order and saves; library boards and Made refuse", async () => {
    const a = store.createBoard({ title: "Del A" }), child = store.createBoard({ title: "Del child", parentId: a.id }), b = store.createBoard({ title: "Del B" });
    const x = put(GREEN(1));
    store.addSaves(a.id, [x.id]); store.addSaves(child.id, [x.id]); store.addSaves(b.id, [x.id]);
    const order = store.listBoards().map((bd) => bd.id), savesBefore = [a, child, b].map((bd) => store.listSaves(bd.id));
    const pre = await call(deletions.POST, "boards/deletions", "POST", { boardIds: [a.id, b.id], preview: true });
    expect(pre.body).toEqual({ preview: true, impact: { boardIds: [a.id, child.id, b.id], subBoards: 1, removedSaves: 3, keptItems: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    // A delete must carry the preview's digest; a save added since answers 409 with the new impact and writes nothing.
    const bare = await call(deletions.POST, "boards/deletions", "POST", { boardIds: [a.id, b.id] });
    expect([bare.status, store.getBoard(a.id)?.id]).toEqual([400, a.id]);
    const late = store.addSaves(b.id, [put(GREEN(2)).id]);
    const stale = await call(deletions.POST, "boards/deletions", "POST", { boardIds: [a.id, b.id], digest: pre.body.impact.digest });
    expect([stale.status, stale.body.code, stale.body.impact.removedSaves, store.getBoard(a.id)?.id]).toEqual([409, "changed", 4, a.id]);
    store.removeSaves([late[0]!.id]);
    const again = await call(deletions.POST, "boards/deletions", "POST", { boardIds: [a.id, b.id], preview: true });
    const del = await call(deletions.POST, "boards/deletions", "POST", { boardIds: [a.id, b.id], digest: again.body.impact.digest });
    expect([del.status, del.body.deleted, del.body.undoId]).toEqual([200, [a.id, child.id, b.id], expect.stringMatching(/^bd_[0-9a-f]{32}$/)]);
    expect((await inboxPage()).entries.some((e) => e.item.id === x.id)).toBe(true);
    const back = await call(undo.POST, `boards/deletions/${del.body.undoId}/undo`, "POST", {}, { id: del.body.undoId });
    expect([back.status, back.body.restored.boardIds]).toEqual([200, [a.id, child.id, b.id]]);
    expect([store.listBoards().map((bd) => bd.id), [a, child, b].map((bd) => store.listSaves(bd.id))]).toEqual([order, savesBefore]);
    expect((await call(undo.POST, `boards/deletions/${del.body.undoId}/undo`, "POST", {}, { id: del.body.undoId })).status).toBe(410);
    const lib = await call(deletions.POST, "boards/deletions", "POST", { boardIds: ["lib"], preview: true });
    const made = await call(deletions.POST, "boards/deletions", "POST", { boardIds: [MADE_BOARD_ID], preview: true });
    expect([lib.status, lib.body.error, made.status, made.body.error]).toEqual([409, "Library boards cannot be deleted.", 409, "Made cannot be deleted."]);
    // The single-board DELETE also answers with an undo.
    const unseen = await call(boardOne.DELETE, `boards/${b.id}`, "DELETE", undefined, { id: b.id });
    expect([unseen.status, store.getBoard(b.id)?.id], "a delete that was never previewed changes nothing").toEqual([400, b.id]);
    const shown = await call(boardOne.DELETE, `boards/${b.id}?preview=1`, "DELETE", undefined, { id: b.id });
    const one = await call(boardOne.DELETE, `boards/${b.id}?digest=${shown.body.impact.digest}`, "DELETE", undefined, { id: b.id });
    expect([one.status, typeof one.body.undoId]).toEqual([200, "string"]);
    // A board made since under the same id wins: undo refuses with the conflict and writes nothing.
    store.createBoard({ id: b.id, title: "Newer" });
    const clash = await call(undo.POST, `boards/deletions/${one.body.undoId}/undo`, "POST", {}, { id: one.body.undoId });
    expect([clash.status, clash.body.code, store.getBoard(b.id)?.title]).toEqual([409, "conflict", "Newer"]);
    expect((await call(undo.POST, "boards/deletions/nope/undo", "POST", {}, { id: "nope" })).status).toBe(400);
  });
});
