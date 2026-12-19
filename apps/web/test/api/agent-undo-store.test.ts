// @vitest-environment node
// Typed store receipts through the real routes: an agent run merges boards, moves saves, reorders, adds, removes,
// copies and deletes; the receipt's undo restores the exact rows (ids, order keys, parts, notes, timestamps,
// authors, memberships, picks, covers), refuses typed conflicts without writing, rolls a whole receipt back
// atomically, and refuses a repeat.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PickStore, ReceiptStore, getStore, readBoardRow, readBoardSaveRows, readItemMembershipRows, readItemPickRows, readItemRow, readItemSaveRows,
  saveUpload, uploadExists,
} from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import { parseAgentChange, type AgentReceipt, type BoardRowSnapshot, type StashItem } from "@stash/schema";
import { agentGlobals, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const dir = tempStore("undo-store");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-store-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const [undoRoute, mergeRoute, savesRoute, saveByIdRoute, batchRoute, itemByIdRoute, boardByIdRoute, itemsRoute] = await Promise.all([
  import("@/app/api/agent/undo/route"),
  import("@/app/api/boards/[id]/merge/route"),
  import("@/app/api/saves/route"),
  import("@/app/api/saves/[id]/route"),
  import("@/app/api/saves/batch/route"),
  import("@/app/api/items/[id]/route"),
  import("@/app/api/boards/[id]/route"),
  import("@/app/api/items/route"),
]);

const store = () => getStore(fixtureScope());
let seq = 0;
const nextRunId = () => `r_${(0x5000 + ++seq).toString(16).padStart(32, "0")}`;
const uniq = (p: string) => `${p}-${++seq}`;
const req = (path: string, method: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });

function liveRunFor(runId: string, opts: { workspaceId?: string; userId?: string } = {}): LiveRun {
  const base = fixtureScope();
  const run: LiveRun = {
    runId, scope: "library", agentName: "test-agent", conversationId: "c_" + "3".repeat(32),
    storeScope: { workspaceId: opts.workspaceId ?? base.workspaceId, userId: opts.userId ?? base.userId },
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {},
  };
  agentGlobals().runs.set(runId, run);
  return run;
}
/** What the runner does at run end: the run's changes become one receipt. */
function flush(run: LiveRun): AgentReceipt {
  const { changes, labels } = takeRunChanges(run);
  agentGlobals().runs.delete(run.runId);
  return new ReceiptStore(store()).record({ runId: run.runId, scope: run.scope, summary: labels.join(", ") || "changes", changes });
}
const undo = async (body: Record<string, unknown>, query = "") => json(await undoRoute.POST(req(`/api/agent/undo${query}`, "POST", body)));
const undoneAt = (id: string) => new ReceiptStore(store()).get(id)?.undoneAt ?? null;

function items(n: number, prefix = uniq("it")): string[] {
  return Array.from({ length: n }, (_, i) => store().putItem({ ...FIXTURES.image, id: `${prefix}-${i}`, title: `Undo ${prefix} ${i}` } as StashItem).id);
}
const board = (title: string) => store().createBoard({ title: uniq(title) }).id;
/** Board rows with updatedAt left out: undo touches the boards it writes to, like any other save change. */
const stamped = (b: BoardRowSnapshot | null) => (b ? { ...b, updatedAt: "touched" } : null);
function state(boardIds: string[], itemIds: string[] = []) {
  const s = store();
  return {
    boards: boardIds.map((id) => stamped(readBoardRow(s, id))),
    saves: boardIds.map((id) => readBoardSaveRows(s, id)),
    items: itemIds.map((id) => readItemRow(s, id)),
    memberships: itemIds.map((id) => readItemMembershipRows(s, id)),
    picks: itemIds.map((id) => readItemPickRows(s, id)),
  };
}

beforeEach(() => agentGlobals().runs.clear());

describe("merge receipts", () => {
  it("merges two boards and undoes the merge exactly, then refuses a repeat", async () => {
    const [a, b, c, d, e, f] = items(6);
    const target = board("Target"), left = board("Left"), right = board("Right");
    store().addSaves(target, [a!, b!]);
    store().addSaves(left, [b!, c!]);              // b is a duplicate of the target's
    store().addSaves(left, [c!], "palette");       // a part save
    store().addSaves(right, [d!, e!, f!]);
    const before = state([target, left, right]);
    const deletedRows = [readBoardRow(store(), left), readBoardRow(store(), right)];

    const runId = nextRunId(), run = liveRunFor(runId), hdr = { "x-stash-agent-run": runId };
    const preview = await json(await mergeRoute.POST(req(`/api/boards/${target}/merge?preview=1`, "POST", { sourceIds: [left, right] }, hdr), idCtx(target)));
    expect(preview).toMatchObject({ status: 200, body: { preview: true, impact: { moved: 5, duplicates: 1, deletedBoards: [left, right] } } });
    expect(run.changes ?? []).toEqual([]);
    expect(state([target, left, right])).toEqual(before);

    const merged = await json(await mergeRoute.POST(req(`/api/boards/${target}/merge`, "POST", { sourceIds: [left, right] }, hdr), idCtx(target)));
    expect(merged).toMatchObject({ status: 200, body: { preview: false, impact: { targetId: target, moved: 5, duplicates: 1, totalAfter: 7 } } });
    expect(readBoardRow(store(), left)).toBeNull();
    expect(readBoardSaveRows(store(), target)).toHaveLength(7);
    expect(run.changes).toHaveLength(1);
    expect(parseAgentChange(run.changes![0]!)).toMatchObject({ version: 2, change: { kind: "store", action: "merge_boards", merge: { targetId: target, sourceIds: [left, right] } } });
    const receipt = flush(run);

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, undone: true });
    expect(state([target, left, right])).toEqual(before);
    // The deleted boards come back byte for byte, timestamps included.
    expect([readBoardRow(store(), left), readBoardRow(store(), right)]).toEqual(deletedRows);
    expect(undoneAt(receipt.id)).not.toBeNull();

    const again = await undo({ receiptId: receipt.id });
    expect(again).toMatchObject({ status: 200, body: { ok: false, undone: false, alreadyUndone: true } });
    expect(state([target, left, right])).toEqual(before);
    const byRun = await undo({ runId });
    expect(byRun.status).toBe(404);
  });

  it("refuses a merge undo after the person removed a copied save, and writes nothing", async () => {
    const [a, b, c] = items(3);
    const target = board("Target"), source = board("Source");
    store().addSaves(target, [a!]);
    store().addSaves(source, [b!, c!]);
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await mergeRoute.POST(req(`/api/boards/${target}/merge`, "POST", { sourceIds: [source] }, { "x-stash-agent-run": runId }), idCtx(target))).status).toBe(200);
    const receipt = flush(run);
    const copied = readBoardSaveRows(store(), target).find((s) => s.itemId === c)!;
    store().removeSaves([copied.id]);
    const after = state([target, source]);

    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false });
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, undone: false, restored: [] });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "save", id: copied.id, code: "missing" }));
    expect(state([target, source])).toEqual(after);
    expect(undoneAt(receipt.id)).toBeNull();
  });
});

describe("save receipts", () => {
  it("moves five saves to another board and undoes the move exactly", async () => {
    const ids = items(7);
    const from = board("From"), to = board("To");
    const saves = store().addSaves(from, ids);
    store().addSaves(to, [ids[2]!]);                // one of the five is already on the destination
    store().moveSave(saves[6]!.id, null, saves[0]!.id); // a non-trivial order on the source
    const before = state([from, to]);
    const moved = readBoardSaveRows(store(), from).slice(1, 6).map((s) => s.id);

    const runId = nextRunId(), run = liveRunFor(runId);
    const res = await json(await batchRoute.POST(req("/api/saves/batch", "POST", { action: "move", boardId: from, saveIds: moved, destinationId: to }, { "x-stash-agent-run": runId })));
    expect(res).toMatchObject({ status: 200, body: { changed: 5, existing: 1 } });
    expect(readBoardSaveRows(store(), from)).toHaveLength(2);
    expect(readBoardSaveRows(store(), to)).toHaveLength(5);
    expect(run.changes!.map((c) => [c.v, c.action])).toEqual([[2, "move_saves"]]);
    const receipt = flush(run);

    expect((await undo({ receiptId: receipt.id })).status).toBe(200);
    expect(state([from, to])).toEqual(before);
  });

  it("undoes add, reorder, remove and copy from one run in reverse, exactly", async () => {
    const ids = items(5);
    const main = board("Main"), other = board("Other");
    store().addSaves(main, ids.slice(0, 3));
    const before = state([main, other]);
    const runId = nextRunId(), run = liveRunFor(runId), hdr = { "x-stash-agent-run": runId };

    const added = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: main, itemIds: ids.slice(3) }, hdr)));
    expect(added.status).toBe(201);
    const rows = readBoardSaveRows(store(), main);
    expect((await saveByIdRoute.PATCH(req(`/api/saves/${rows[4]!.id}`, "PATCH", { before: null, after: rows[0]!.id }, hdr), idCtx(rows[4]!.id))).status).toBe(200);
    expect((await savesRoute.DELETE(req("/api/saves", "DELETE", { saveIds: [rows[1]!.id] }, hdr))).status).toBe(200);
    expect((await batchRoute.POST(req("/api/saves/batch", "POST", { action: "copy", boardId: main, saveIds: [rows[2]!.id, rows[3]!.id], destinationId: other }, hdr))).status).toBe(200);
    expect(run.changes!.map((c) => c.action)).toEqual(["add_saves", "reorder_save", "remove_saves", "copy_saves"]);
    expect(run.changes!.every((c) => c.v === 2)).toBe(true);
    const receipt = flush(run);

    expect((await undo({ receiptId: receipt.id })).status).toBe(200);
    expect(state([main, other])).toEqual(before);
  });

  it("deletes items and restores the items, their saves on every board, memberships, picks and covers exactly", async () => {
    const canvasId = uniq("cv-undo-store");
    fixtureScope(canvasId);
    const [kit, gone, kept] = items(3);
    const a = board("A"), b = board("B");
    store().addSaves(a, [gone!, kept!]);
    store().addSaves(b, [gone!]);
    store().addSaves(b, [gone!], "palette");
    store().addMembership({ kitId: kit!, itemId: gone!, part: null, role: "color" });
    store().updateBoard(b, { cover: gone! });
    new PickStore(store()).add(canvasId, { itemId: gone!, part: null, role: null });
    const before = state([a, b], [kit!, gone!, kept!]);
    const target = readBoardSaveRows(store(), a).find((s) => s.itemId === gone)!;

    const preview = await json(await batchRoute.POST(req("/api/saves/batch", "POST", { action: "previewDelete", boardId: a, saveIds: [target.id] })));
    const runId = nextRunId(), run = liveRunFor(runId);
    const del = await json(await batchRoute.POST(req("/api/saves/batch", "POST", { action: "delete", boardId: a, saveIds: [target.id], confirmation: preview.body.confirmation }, { "x-stash-agent-run": runId })));
    expect(del).toMatchObject({ status: 200, body: { deleted: 1, removedSaves: 3 } });
    expect(readItemRow(store(), gone!)).toBeNull();
    expect(readBoardRow(store(), b)?.cover).toBeNull();
    expect(run.changes!.map((c) => c.action)).toEqual(["delete_items"]);
    const receipt = flush(run);

    expect((await undo({ receiptId: receipt.id })).status).toBe(200);
    expect(state([a, b], [kit!, gone!, kept!])).toEqual(before);
    expect(readBoardRow(store(), b)?.cover).toBe(gone);
  });

  it("rolls a whole receipt back when its older change conflicts, even though the newer one could revert", async () => {
    const ids = items(4);
    const from = board("From"), to = board("To");
    store().addSaves(from, ids);
    const runId = nextRunId(), run = liveRunFor(runId), hdr = { "x-stash-agent-run": runId };
    const added = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: to, itemIds: [ids[0]!] }, hdr)));
    expect(added.status).toBe(201);
    const moving = readBoardSaveRows(store(), from).slice(1, 3).map((s) => s.id);
    expect((await batchRoute.POST(req("/api/saves/batch", "POST", { action: "move", boardId: from, saveIds: moving, destinationId: to }, hdr))).status).toBe(200);
    const receipt = flush(run);
    // The person removes the save the agent added, so the older add_saves no longer matches. (A reorder no longer
    // conflicts: lane 1's 2f28988 lets an add be undone after its save was moved.)
    const addedId = added.body.saves[0].id as string;
    expect(store().removeSaves([addedId])).toBe(1);
    const after = state([from, to]);

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused" });
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "save", id: addedId, code: "missing" })]);
    expect(state([from, to])).toEqual(after);
    expect(undoneAt(receipt.id)).toBeNull();
  });

  it("refuses a write under another actor's run header or a run that is not live, and leaves plain requests alone", async () => {
    const [x, y] = items(2);
    const target = board("Plain");
    const runId = nextRunId(), foreign = liveRunFor(runId, { userId: "u_someone_else" });
    const res = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: target, itemIds: [x!] }, { "x-stash-agent-run": runId })));
    expect(res).toMatchObject({ status: 403, body: { reason: "foreign-run", changed: false } });
    expect(foreign.changes ?? []).toEqual([]);
    const ended = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: target, itemIds: [x!] }, { "x-stash-agent-run": nextRunId() })));
    expect(ended).toMatchObject({ status: 403, body: { reason: "no-run", changed: false } });
    expect(readBoardSaveRows(store(), target)).toHaveLength(0);
    const own = liveRunFor(nextRunId());
    expect((await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: target, itemIds: [y!] })))).status).toBe(201);
    expect(own.changes ?? []).toEqual([]);
    expect(readBoardSaveRows(store(), target).map((s) => s.itemId)).toEqual([y]);
  });

  it("refuses a corrupt typed store change as unsupported, without writing", async () => {
    const receipt = new ReceiptStore(store()).record({
      runId: nextRunId(), scope: "library", summary: "corrupt",
      changes: [{ v: 2, kind: "store", action: "merge_boards", rows: "not rows" }],
    });
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "change", code: "unsupported" })]);
    expect(undoneAt(receipt.id)).toBeNull();
  });

  it("keeps save ids when a run's item delete is undone, so an earlier run's typed add_saves still undoes (review item 5)", async () => {
    const [x] = items(1);
    const target = board("Identity item");
    const first = liveRunFor(nextRunId());
    const added = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: target, itemIds: [x!] }, { "x-stash-agent-run": first.runId })));
    expect(added.status).toBe(201);
    const addReceipt = flush(first);
    const saveRows = readBoardSaveRows(store(), target);
    expect(saveRows).toHaveLength(1);
    const before = state([target], [x!]);

    const second = liveRunFor(nextRunId());
    const del = await json(await itemByIdRoute.DELETE(req(`/api/items/${x}`, "DELETE", undefined, { "x-stash-agent-run": second.runId }), idCtx(x!)));
    expect(del).toMatchObject({ status: 200, body: { deleted: x, removedSaves: 1 } });
    const delReceipt = flush(second);
    expect(delReceipt.changes.map((c) => parseAgentChange(c))).toEqual([expect.objectContaining({ version: 2, change: expect.objectContaining({ kind: "store", action: "delete_item" }) })]);
    expect(store().getItem(x!)).toBeNull();

    expect((await undo({ receiptId: delReceipt.id })).body).toMatchObject({ outcome: "undone", ok: true });
    expect(state([target], [x!])).toEqual(before);
    expect(readBoardSaveRows(store(), target).map((r) => r.id)).toEqual(saveRows.map((r) => r.id));
    const res = await undo({ receiptId: addReceipt.id });
    expect(res).toMatchObject({ status: 200, body: { outcome: "undone", ok: true } });
    expect(readBoardSaveRows(store(), target)).toEqual([]);
  });

  it("keeps save ids when a run's board delete is undone, so an earlier run's typed add_saves still undoes (review item 5)", async () => {
    const [x, y] = items(2);
    const parent = board("Identity board");
    const child = store().createBoard({ title: uniq("Identity child"), parentId: parent }).id;
    const first = liveRunFor(nextRunId());
    expect((await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: parent, itemIds: [x!] }, { "x-stash-agent-run": first.runId })))).status).toBe(201);
    expect((await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: child, itemIds: [y!] }, { "x-stash-agent-run": first.runId })))).status).toBe(201);
    const addReceipt = flush(first);
    const before = state([parent, child], [x!, y!]);

    const second = liveRunFor(nextRunId());
    const del = await json(await boardByIdRoute.DELETE(req(`/api/boards/${parent}`, "DELETE", undefined, { "x-stash-agent-run": second.runId }), idCtx(parent)));
    expect(del).toMatchObject({ status: 200, body: { deleted: parent, boardIds: [parent, child] } });
    const delReceipt = flush(second);
    expect(parseAgentChange(delReceipt.changes[0]!)).toMatchObject({ version: 2, change: { kind: "store", action: "delete_board" } });
    expect(store().getBoard(parent)).toBeNull();
    expect(store().getBoard(child)).toBeNull();

    expect((await undo({ receiptId: delReceipt.id })).body).toMatchObject({ outcome: "undone", ok: true });
    expect(state([parent, child], [x!, y!])).toEqual(before);
    const res = await undo({ receiptId: addReceipt.id });
    expect(res).toMatchObject({ status: 200, body: { outcome: "undone", ok: true } });
    expect(readBoardSaveRows(store(), parent)).toEqual([]);
    expect(readBoardSaveRows(store(), child)).toEqual([]);
  });

  it("refuses a run's board delete too large to record exactly, before writing anything (Astra item 3)", async () => {
    // 20,100 saves across a parent and 200 sub-boards: more rows of one kind than a change can record (20,000). A
    // trash entry would bring the saves back under new ids, so an earlier receipt's typed changes to them would fail.
    const ids = items(100);
    const parent = board("Large board");
    const boards = [parent, ...Array.from({ length: 200 }, (_, i) => store().createBoard({ title: uniq(`Large child ${i}`), parentId: parent }).id)];
    store().transaction(() => { for (const b of boards) store().addSaves(b, ids); });
    const before = boards.map((b) => readBoardSaveRows(store(), b).length).reduce((a, b) => a + b, 0);
    expect(before).toBe(20_100);
    const run = liveRunFor(nextRunId());
    const del = await json(await boardByIdRoute.DELETE(req(`/api/boards/${parent}`, "DELETE", undefined, { "x-stash-agent-run": run.runId }), idCtx(parent)));
    expect(del).toMatchObject({ status: 413, body: { reason: "too-large", changed: false } });
    expect(boards.every((b) => store().getBoard(b) !== null)).toBe(true);
    expect(boards.map((b) => readBoardSaveRows(store(), b).length).reduce((a, b) => a + b, 0)).toBe(before);
    expect(run.changes ?? []).toEqual([]);
    expect(new ReceiptStore(store()).listByRun(run.runId)).toEqual([]);
  }, 120_000);

  describe("an item create undo refuses whole when the item gained dependents", () => {
    const counts = (itemId: string) => ({
      item: store().getItem(itemId) !== null, saves: readItemSaveRows(store(), itemId).map((r) => r.boardId).sort(),
      picks: readItemPickRows(store(), itemId).length,
    });

    it("refuses an agent-created item's undo while a person's save on another board exists, writes nothing, then deletes once it is gone (real routes)", async () => {
      const a = board("Created on"), b = board("Saved later to");
      const run = liveRunFor(nextRunId());
      const made = await json(await itemsRoute.POST(req("/api/items", "POST", { kind: "prompt", title: uniq("Run prompt"), payload: { text: "p" }, boardId: a }, { "x-stash-agent-run": run.runId })));
      expect(made.status).toBe(201);
      const itemId = made.body.item.id as string;
      const receipt = flush(run);
      expect(receipt.changes).toHaveLength(1);
      expect(parseAgentChange(receipt.changes[0]!)).toMatchObject({ version: 2, change: { kind: "store", action: "create_item" } });
      // The person saves the same item to another board afterwards (no run header).
      const later = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: b, itemIds: [itemId] })));
      expect(later.status).toBe(201);
      const before = counts(itemId);
      expect(before.saves).toEqual([a, b].sort());

      const preview = await undo({ receiptId: receipt.id }, "?preview=1");
      expect(preview.body).toMatchObject({ preview: true, undoable: false });
      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused", ok: false, undone: false });
      expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "item", id: itemId, code: "dependents_added" })]);
      expect(counts(itemId)).toEqual(before);
      expect(undoneAt(receipt.id)).toBeNull();

      expect(store().removeSaves([later.body.saves[0].id])).toBe(1);
      const retry = await undo({ receiptId: receipt.id });
      expect(retry).toMatchObject({ status: 200, body: { outcome: "undone", ok: true } });
      expect(store().getItem(itemId)).toBeNull();
      expect(readBoardSaveRows(store(), a)).toEqual([]);
    });

    it("refuses an older record that names no saves whenever the item has any save, a pick or a cover, writing nothing", async () => {
      const a = board("Old created on"), b = board("Old saved later to");
      const oldReceipt = (itemId: string) => new ReceiptStore(store()).record({ runId: nextRunId(), scope: "library", summary: "Saved web asset", changes: [{ action: "create_item", itemId }] });
      const fresh = (title: string) => store().putItem({ ...FIXTURES.image, id: uniq(title), title, createdAt: new Date().toISOString() } as StashItem).id;
      const refusedWhole = async (itemId: string) => {
        const receipt = oldReceipt(itemId), before = counts(itemId), cover = store().listBoards().map((x) => [x.id, x.cover]);
        const preview = await undo({ receiptId: receipt.id }, "?preview=1");
        expect(preview.body, itemId).toMatchObject({ preview: true, undoable: false });
        const res = await undo({ receiptId: receipt.id });
        expect(res.status, itemId).toBe(409);
        expect(res.body, itemId).toMatchObject({ outcome: "refused", conflicts: [expect.objectContaining({ entity: "item", id: itemId, code: "dependents_added" })] });
        expect(counts(itemId), itemId).toEqual(before);
        expect(store().listBoards().map((x) => [x.id, x.cover]), itemId).toEqual(cover);
        expect(undoneAt(receipt.id), itemId).toBeNull();
      };

      // Devin's repro: the run made the item with no board save; a person's sole save follows within the first
      // seconds (Date controlled at +0, +2000, +4999 and +5001 ms). Time proves nothing, so every one refuses.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        for (const after of [0, 2000, 4999, 5001]) {
          vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z"));
          const id = fresh(`sole-${after}`);
          vi.setSystemTime(new Date(Date.parse("2026-12-19T12:00:00.000Z") + after));
          const saved = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: b, itemIds: [id] })));
          expect(saved.status).toBe(201);
          await refusedWhole(id);
        }
      } finally { vi.useRealTimers(); }

      // Even the save written in the same write as the item: the record does not name it.
      const own = fresh("own");
      store().addSaves(a, [own]);
      await refusedWhole(own);

      const picked = fresh("picked");
      new PickStore(store()).add("cv_dependents", { itemId: picked, part: null, role: null });
      await refusedWhole(picked);

      const cover = fresh("cover");
      store().updateBoard(b, { cover });
      await refusedWhole(cover);

      // A legacy record that names its save is checked exactly: its own save undoes, a person's other save refuses.
      const named = fresh("named");
      const [ownSave] = store().addSaves(a, [named]);
      const namedRecord = () => new ReceiptStore(store()).record({ runId: nextRunId(), scope: "library", summary: "Created item", changes: [{ action: "create_item", itemId: named, saveIds: [ownSave!.id] }] });
      const [theirs] = store().addSaves(b, [named]);
      const namedRefused = await undo({ receiptId: namedRecord().id });
      expect(namedRefused.body).toMatchObject({ outcome: "refused", conflicts: [expect.objectContaining({ code: "dependents_added" })] });
      expect(counts(named).saves).toEqual([a, b].sort());
      expect(store().removeSaves([theirs!.id])).toBe(1);
      expect((await undo({ receiptId: namedRecord().id })).body).toMatchObject({ outcome: "undone" });
      expect(store().getItem(named)).toBeNull();

      // Nothing points at it: the undo deletes the item.
      const bare = fresh("bare");
      const res = await undo({ receiptId: oldReceipt(bare).id });
      expect(res).toMatchObject({ status: 200, body: { outcome: "undone", ok: true } });
      expect(store().getItem(bare)).toBeNull();
    });
  });

  describe("item create and edit undo keeps a person's later edits (typed create_item and update_item)", () => {
    const patch = (id: string, body: unknown, headers: Record<string, string> = {}) => itemByIdRoute.PATCH(req(`/api/items/${id}`, "PATCH", body, headers), idCtx(id));
    const refusedChanged = async (receiptId: string, itemId: string) => {
      const preview = await undo({ receiptId }, "?preview=1");
      expect(preview.body).toMatchObject({ preview: true, undoable: false });
      expect(preview.body.conflicts).toEqual([expect.objectContaining({ entity: "item", id: itemId, code: "changed" })]);
      const res = await undo({ receiptId });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused", ok: false, undone: false });
      expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "item", id: itemId, code: "changed" })]);
      expect(undoneAt(receiptId)).toBeNull();
    };

    it("refuses to delete an agent-created item a person renamed since, writing nothing (Devin's probe 1)", async () => {
      const a = board("Probe create");
      const run = liveRunFor(nextRunId());
      const made = await json(await itemsRoute.POST(req("/api/items", "POST", { kind: "prompt", title: uniq("Agent prompt"), payload: { text: "p" }, boardId: a }, { "x-stash-agent-run": run.runId })));
      expect(made.status).toBe(201);
      const itemId = made.body.item.id as string, saveId = made.body.saves[0].id as string;
      const receipt = flush(run);
      expect(parseAgentChange(receipt.changes[0]!)).toMatchObject({ version: 2, change: { action: "create_item" } });

      expect((await patch(itemId, { title: "Renamed by a person" })).status).toBe(200);
      const before = state([a], [itemId]);
      await refusedChanged(receipt.id, itemId);
      expect(state([a], [itemId])).toEqual(before);
      expect(store().getItem(itemId)?.title).toBe("Renamed by a person");
      expect(store().getSave(saveId)).not.toBeNull();
    });

    it("undoes an unchanged agent-created item, and refuses one whose save a person moved to another board", async () => {
      const a = board("Control A"), b = board("Control B");
      const run = liveRunFor(nextRunId());
      const made = await json(await itemsRoute.POST(req("/api/items", "POST", { kind: "prompt", title: uniq("Kept prompt"), payload: { text: "k" }, boardId: a }, { "x-stash-agent-run": run.runId })));
      const receipt = flush(run);
      const run2 = liveRunFor(nextRunId());
      const moved = await json(await itemsRoute.POST(req("/api/items", "POST", { kind: "prompt", title: uniq("Moved prompt"), payload: { text: "m" }, boardId: a }, { "x-stash-agent-run": run2.runId })));
      const receipt2 = flush(run2);
      const movedSave = moved.body.saves[0].id as string;
      expect((await json(await batchRoute.POST(req("/api/saves/batch", "POST", { action: "move", boardId: a, saveIds: [movedSave], destinationId: b })))).status).toBe(200);
      const before = state([a, b], [moved.body.item.id]);
      const res2 = await undo({ receiptId: receipt2.id });
      expect(res2.status).toBe(409);
      expect(res2.body.outcome).toBe("refused");
      expect(state([a, b], [moved.body.item.id])).toEqual(before);

      const res = await undo({ receiptId: receipt.id });
      expect(res).toMatchObject({ status: 200, body: { outcome: "undone", ok: true } });
      expect(store().getItem(made.body.item.id)).toBeNull();
      expect(store().getSave(made.body.saves[0].id)).toBeNull();
    });

    it("refuses to put back the pre-agent title over a person's later edit, writing nothing (Devin's probe 2), and restores it when untouched", async () => {
      const own = await json(await itemsRoute.POST(req("/api/items", "POST", { kind: "prompt", title: "Person's original", payload: { text: "o" } })));
      const itemId = own.body.item.id as string;
      const run = liveRunFor(nextRunId());
      expect((await patch(itemId, { title: "Agent's title" }, { "x-stash-agent-run": run.runId })).status).toBe(200);
      const receipt = flush(run);
      expect(parseAgentChange(receipt.changes[0]!)).toMatchObject({ version: 2, change: { action: "update_item" } });
      expect((await patch(itemId, { title: "Person's later title" })).status).toBe(200);
      const row = readItemRow(store(), itemId);
      await refusedChanged(receipt.id, itemId);
      expect(readItemRow(store(), itemId)).toEqual(row);
      expect(store().getItem(itemId)?.title).toBe("Person's later title");

      // Control: an agent edit nobody touched since is put back exactly.
      const run2 = liveRunFor(nextRunId());
      expect((await patch(itemId, { title: "Agent's second title" }, { "x-stash-agent-run": run2.runId })).status).toBe(200);
      const receipt2 = flush(run2);
      const res = await undo({ receiptId: receipt2.id });
      expect(res).toMatchObject({ status: 200, body: { outcome: "undone", ok: true } });
      expect(store().getItem(itemId)?.title).toBe("Person's later title");
    });

    it("holds an agent-created item's uploads with its change", async () => {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
      const up = saveUpload(png, store());
      const run = liveRunFor(nextRunId());
      const made = await json(await itemsRoute.POST(req("/api/items", "POST", { kind: "image", title: uniq("Agent image"), payload: { media: { root: "store", path: up.path }, width: 10, height: 10 } }, { "x-stash-agent-run": run.runId })));
      expect(made.status).toBe(201);
      const change = (run.changes ?? [])[0] as { mediaHoldId?: string };
      expect(change.mediaHoldId).toMatch(/^mh_[0-9a-f]{32}$/);
      flush(run);
      expect(uploadExists(up.path, store())).toBe(true);
    });
  });
});
