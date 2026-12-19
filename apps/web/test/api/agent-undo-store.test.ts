// @vitest-environment node
// Typed store receipts through the real routes: an agent run merges boards, moves saves, reorders, adds, removes,
// copies and deletes; the receipt's undo restores the exact rows (ids, order keys, parts, notes, timestamps,
// authors, memberships, picks, covers), refuses typed conflicts without writing, rolls a whole receipt back
// atomically, and refuses a repeat.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ChromeStore, PickStore, ReceiptStore, getStore, readBoardRow, readBoardSaveRows, readItemMembershipRows, readItemPickRows, readItemRow,
} from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import { parseAgentChange, type AgentReceipt, type BoardRowSnapshot, type CanvasChromeConfig, type StashItem } from "@stash/schema";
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

const [undoRoute, mergeRoute, savesRoute, saveByIdRoute, batchRoute] = await Promise.all([
  import("@/app/api/agent/undo/route"),
  import("@/app/api/boards/[id]/merge/route"),
  import("@/app/api/saves/route"),
  import("@/app/api/saves/[id]/route"),
  import("@/app/api/saves/batch/route"),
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
    // The person reorders the save the agent added, so the older add_saves no longer matches.
    const own = readBoardSaveRows(store(), to);
    const addedId = added.body.saves[0].id as string;
    store().moveSave(addedId, own.at(-1)!.id, null);
    const after = state([from, to]);

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "save", id: addedId, code: "changed" })]);
    expect(state([from, to])).toEqual(after);
    expect(undoneAt(receipt.id)).toBeNull();
  });

  it("records nothing for another actor's run header, and nothing without a run header", async () => {
    const [x, y] = items(2);
    const target = board("Plain");
    const runId = nextRunId(), foreign = liveRunFor(runId, { userId: "u_someone_else" });
    const res = await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: target, itemIds: [x!] }, { "x-stash-agent-run": runId })));
    expect(res.status).toBe(201);
    expect(foreign.changes ?? []).toEqual([]);
    const own = liveRunFor(nextRunId());
    expect((await json(await savesRoute.POST(req("/api/saves", "POST", { boardId: target, itemIds: [y!] })))).status).toBe(201);
    expect(own.changes ?? []).toEqual([]);
    expect(readBoardSaveRows(store(), target)).toHaveLength(2);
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
});

describe("toolbar chrome receipts", () => {
  /** ChromeStore.set stamps updatedAt on every write, so a restore matches on everything else. */
  const tools = (c: CanvasChromeConfig | null) => (c ? { ...c, updatedAt: undefined } : c);
  const tool = (name: string): CanvasChromeConfig => ({
    version: 1, tools: [{ id: "t1", name, icon: "sparkles", placement: "rail", order: 0, action: { kind: "prompt", prompt: "hi" } }],
  } as CanvasChromeConfig);

  it("refuses to overwrite a toolbar edited after the run when the change recorded `after`", async () => {
    const chrome = new ChromeStore(store()), scope = uniq("canvas:chrome");
    const before = chrome.set(tool("Before"), scope), after = chrome.set(tool("Agent"), scope);
    const change = { action: "update_chrome", scope, before, after };
    const edited = new ReceiptStore(store()).record({ runId: nextRunId(), scope: "library", summary: "toolbar", changes: [change] });
    chrome.set(tool("Person"), scope);
    const res = await undo({ receiptId: edited.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "change", id: `chrome:${scope}`, code: "changed" })]);
    expect(chrome.get(scope)?.tools[0]?.name).toBe("Person");
    expect(undoneAt(edited.id)).toBeNull();

    chrome.set(after, scope);
    expect((await undo({ receiptId: edited.id })).status).toBe(200);
    expect(tools(chrome.get(scope))).toEqual(tools(before));
  });

  it("keeps the unguarded restore for older chrome changes without `after`", async () => {
    const chrome = new ChromeStore(store()), scope = uniq("canvas:chrome");
    const before = chrome.set(tool("Before"), scope);
    chrome.set(tool("Agent"), scope);
    const legacy = new ReceiptStore(store()).record({ runId: nextRunId(), scope: "library", summary: "toolbar", changes: [{ action: "update_chrome", scope, before }] });
    chrome.set(tool("Person"), scope);
    expect((await undo({ receiptId: legacy.id })).status).toBe(200);
    expect(tools(chrome.get(scope))).toEqual(tools(before));
  });
});
