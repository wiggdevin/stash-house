// @vitest-environment node
// Astra's review of #5 853672e, items 2 and 4: an undo of the board, pick, component and canvas writes either takes
// back exactly what the run did, or refuses with a typed conflict and writes nothing. It never deletes or overwrites
// what a person did since (a later sub-board, save, pick, edit or rename), never keeps a field the run added, and
// never puts a deleted canvas back under a new id. Records too old to say what the run left are refused.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CANVAS_UPDATES_READ_MAX_BYTES, ChromeStore, ComponentStore, PickStore, ReceiptStore, getStore, readBoardRow, readBoardSaveRows } from "@stash/data";
import { DatabaseSync } from "node:sqlite";
import { canvasDocName, createCanvasDoc, placeItem } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import type { AgentReceipt, StashItem } from "@stash/schema";
import { agentGlobals, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

// The sync server, as an in-memory peer: each canvas document is held as bytes, and a connection can be made to fail.
const { docs, peer } = vi.hoisted(() => ({ docs: new Map<string, Uint8Array>(), peer: { down: false, opens: 0 } }));
vi.mock("@/agent-server/canvas-peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/canvas-peer")>();
  const { createCanvasDoc: fresh } = await import("@stash/doc");
  const Yjs = await import("yjs");
  const grant = (canvasId: string) => ({ documentName: `test:${canvasId}`, token: "test-token" });
  return {
    ...real,
    openCanvasPeerGrant: grant,
    runCanvasPeerGrant: (_runId: string, canvasId: string) => grant(canvasId),
    sessionCanvasPeerGrant: (_scope: unknown, canvasId: string) => grant(canvasId),
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T): Promise<T> => {
      peer.opens++;
      if (peer.down) throw new real.CanvasPeerError("the sync server did not answer");
      const doc = fresh(), state = docs.get(name);
      if (state) Yjs.applyUpdate(doc, state);
      try { return fn(doc); } finally { doc.destroy(); }
    },
  };
});

const dir = tempStore("undo-guards");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-guards-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const [undoRoute, boardsRoute, boardByIdRoute, reorderRoute, duplicateRoute, picksRoute, componentsRoute, componentByIdRoute, canvasesRoute, canvasByIdRoute, canvasRestoreRoute] = await Promise.all([
  import("@/app/api/agent/undo/route"),
  import("@/app/api/boards/route"),
  import("@/app/api/boards/[id]/route"),
  import("@/app/api/boards/reorder/route"),
  import("@/app/api/boards/[id]/duplicate/route"),
  import("@/app/api/picks/route"),
  import("@/app/api/components/route"),
  import("@/app/api/components/[id]/route"),
  import("@/app/api/canvases/route"),
  import("@/app/api/canvases/[canvasId]/route"),
  import("@/app/api/canvases/[canvasId]/restore/route"),
]);

const store = () => getStore(fixtureScope());
const receipts = () => new ReceiptStore(store());
const components = () => new ComponentStore(store());
let seq = 0;
const nextRunId = () => `r_${(0x7000 + ++seq).toString(16).padStart(32, "0")}`;
const uniq = (p: string) => `${p}-${++seq}`;
const req = (path: string, method: string, body: unknown, runId?: string) => new Request(`${BASE}${path}`, {
  method, headers: { "content-type": "application/json", ...(runId ? { "x-stash-agent-run": runId } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const canvasCtx = (canvasId: string) => ({ params: Promise.resolve({ canvasId }) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });

/** One agent run: `write` makes its requests with the run header, and the run's changes become one receipt. */
async function asRun(write: (runId: string) => Promise<unknown>): Promise<AgentReceipt> {
  const runId = nextRunId(), base = fixtureScope();
  const run: LiveRun = {
    runId, scope: "library", agentName: "test-agent", conversationId: "c_" + "7".repeat(32), storeScope: base,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {},
  };
  agentGlobals().runs.set(runId, run);
  try { await write(runId); } finally { agentGlobals().runs.delete(runId); }
  const { changes, labels } = takeRunChanges(run);
  expect(changes.length).toBeGreaterThan(0);
  return receipts().record({ runId, scope: run.scope, summary: labels.join(", ") || "changes", changes });
}
/** A receipt of hand-written (legacy) records, as an older server stored them. */
const legacyReceipt = (changes: Record<string, unknown>[]) => receipts().record({ runId: nextRunId(), scope: "library", summary: "Older run", changes });
const undo = async (receipt: AgentReceipt) => json(await undoRoute.POST(req("/api/agent/undo", "POST", { receiptId: receipt.id })));
/** The undo was refused with this conflict, and the receipt is still whole. */
function refused(res: { status: number; body: Record<string, any> }, receipt: AgentReceipt, conflict: Record<string, unknown>) {
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ outcome: "refused", undone: false });
  expect(res.body.conflicts).toContainEqual(expect.objectContaining(conflict));
  expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
}
const board = (title: string, parentId?: string) => store().createBoard({ title: uniq(title), ...(parentId ? { parentId } : {}) }).id;
function item(): string {
  const id = uniq("guard-item");
  return store().putItem({ ...FIXTURES.image, id, title: `Guard ${id}` } as StashItem).id;
}
const boardIds = () => store().listBoards().map((b) => b.id);
const canvasIds = () => store().listCanvasSummaries().map((c) => c.id).sort();

describe("board writes (item 2)", () => {
  it("create_board: refuses once a person added a sub-board or a save to the run's board, and deletes it when untouched", async () => {
    let made = "";
    const receipt = await asRun(async (r) => {
      const res = await json(await boardsRoute.POST(req("/api/boards", "POST", { title: uniq("Run board") }, r)));
      expect(res.status).toBe(201);
      made = res.body.board.id;
    });
    expect(receipt.changes[0]).toMatchObject({ v: 2, kind: "store", action: "create_board" });
    const child = board("Person's sub-board", made);
    refused(await undo(receipt), receipt, { entity: "board", code: "dependents_added" });
    expect([readBoardRow(store(), made) !== null, readBoardRow(store(), child) !== null]).toEqual([true, true]);

    store().deleteBoard(child);
    const [save] = store().addSaves(made, [item()]);
    refused(await undo(receipt), receipt, { code: "dependents_added" });
    expect(readBoardSaveRows(store(), made).map((s) => s.id)).toEqual([save!.id]);

    store().removeSaves([save!.id]);
    expect((await undo(receipt)).status).toBe(200);
    expect(boardIds()).not.toContain(made);
  });

  it("create_board, older record: refused whole as unsupported, renamed or not, and a typed sibling is not undone either (Devin 00:03)", async () => {
    // A typed change of the run sits beside the older record, as in a receipt replayed after a crash.
    let mine = "";
    const typed = await asRun(async (r) => {
      mine = (await json(await boardsRoute.POST(req("/api/boards", "POST", { title: uniq("Run board") }, r)))).body.board.id;
    });
    const confirmed = board("Older run board");
    const receipt = () => receipts().record({ runId: nextRunId(), scope: "library", summary: "Replayed", changes: [...typed.changes, { action: "create_board", boardId: confirmed }] });
    const first = receipt();
    store().updateBoard(confirmed, { title: "Renamed by owner" });
    refused(await undo(first), first, { entity: "change", id: `create_board:${confirmed}`, code: "unsupported" });
    expect([readBoardRow(store(), confirmed)?.title, readBoardRow(store(), mine) !== null]).toEqual(["Renamed by owner", true]);
    // Put back as it was, it still cannot be checked, so it is still refused.
    store().updateBoard(confirmed, { title: "Older run board" });
    const second = receipt();
    refused(await undo(second), second, { code: "unsupported" });
    expect(boardIds()).toEqual(expect.arrayContaining([mine, confirmed]));
    // A sub-board under it is refused the same way.
    const child = board("Person's sub-board", confirmed);
    const third = legacyReceipt([{ action: "create_board", boardId: confirmed }]);
    refused(await undo(third), third, { code: "unsupported" });
    expect(boardIds()).toEqual(expect.arrayContaining([confirmed, child]));
  });

  it("older save records are refused as unsupported: removing or re-adding them could lose a later move or id", async () => {
    const b = board("Older saves"), x = item(), y = item();
    const [save, other] = store().addSaves(b, [x, y]);
    store().moveSave(save!.id, other!.id, null);
    const rows = () => readBoardSaveRows(store(), b);
    const before = rows();
    for (const change of [
      { action: "add_saves", saveIds: [save!.id] }, { action: "add_saves", boardId: b, itemIds: [x] },
      { action: "remove_saves", saves: [{ boardId: b, itemId: item(), part: null }] },
    ]) {
      const receipt = legacyReceipt([change]);
      refused(await undo(receipt), receipt, { entity: "change", code: "unsupported" });
    }
    expect(rows()).toEqual(before);
  });

  it("update_board: refuses once a person edited the board again, and puts the run's edit back exactly otherwise", async () => {
    const id = board("Before");
    const before = readBoardRow(store(), id)!;
    const receipt = await asRun(async (r) => {
      expect((await boardByIdRoute.PATCH(req(`/api/boards/${id}`, "PATCH", { title: "Run title", description: "run" }, r), idCtx(id))).status).toBe(200);
    });
    expect(receipt.changes[0]).toMatchObject({ v: 2, action: "update_board" });
    store().updateBoard(id, { title: "Person title" });
    refused(await undo(receipt), receipt, { entity: "board", id, code: "changed" });
    expect(readBoardRow(store(), id)?.title).toBe("Person title");

    store().updateBoard(id, { title: "Run title" });
    expect((await undo(receipt)).status).toBe(200);
    expect({ ...readBoardRow(store(), id), updatedAt: "" }).toEqual({ ...before, updatedAt: "" });
  });

  it("reorder_boards: refuses once a person moved a board again, and restores the run's order otherwise", async () => {
    const parent = board("Reorder parent"), [a, b, c] = [board("A", parent), board("B", parent), board("C", parent)];
    const order = () => store().listBoards().filter((x) => x.parentId === parent).map((x) => x.id);
    const reorder = (ids: string[]) => asRun(async (r) => {
      expect((await reorderRoute.POST(req("/api/boards/reorder", "POST", { boardIds: ids, parentId: parent }, r))).status).toBe(200);
    });
    expect(order()).toEqual([a, b, c]);
    const receipt = await reorder([c, a, b]);
    expect(receipt.changes[0]).toMatchObject({ v: 2, action: "reorder_boards" });
    expect(order()).toEqual([c, a, b]);
    store().reorderBoards([a, c, b], parent);
    refused(await undo(receipt), receipt, { entity: "board", code: "changed" });
    expect(order()).toEqual([a, c, b]);

    // A person moving the boards back to the run's order is still a later order change: since #11 d48518e an undo
    // compares the order change that placed each row it moved (placedBy), never only where the row sits, so the run's
    // reorder stays refused rather than undoing over the person's move.
    store().reorderBoards([c, a, b], parent);
    refused(await undo(receipt), receipt, { entity: "board", code: "changed" });
    expect(order()).toEqual([c, a, b]);

    // With no later move, the run's reorder is undone and its order from before comes back.
    const second = await reorder([b, c, a]);
    expect(order()).toEqual([b, c, a]);
    expect((await undo(second)).status).toBe(200);
    expect(order()).toEqual([c, a, b]);
  });

  it("older update_board and reorder_boards records are refused as unsupported, with nothing written", async () => {
    const id = board("Older edit");
    const title = readBoardRow(store(), id)!.title;
    for (const change of [{ action: "update_board", boardId: id, before: { title: "Way back" } }, { action: "reorder_boards", before: [id] }]) {
      const receipt = legacyReceipt([change]);
      refused(await undo(receipt), receipt, { entity: "change", code: "unsupported" });
    }
    expect(readBoardRow(store(), id)?.title).toBe(title);
  });

  it("duplicate_board: is recorded, refuses once a person saved to the copy, and otherwise removes exactly the copy and its saves", async () => {
    const source = board("Duplicate source"), [x, y] = [item(), item()];
    store().addSaves(source, [x, y]);
    let copy = "";
    const receipt = await asRun(async (r) => {
      const res = await json(await duplicateRoute.POST(req(`/api/boards/${source}/duplicate`, "POST", {}, r), idCtx(source)));
      expect(res.status).toBe(201);
      copy = res.body.board.id;
    });
    expect(receipt.changes).toEqual([expect.objectContaining({ v: 2, kind: "store", action: "duplicate_board" })]);
    expect(readBoardSaveRows(store(), copy)).toHaveLength(2);
    const [later] = store().addSaves(copy, [item()]);
    refused(await undo(receipt), receipt, { code: "dependents_added" });
    expect(readBoardSaveRows(store(), copy)).toHaveLength(3);

    store().removeSaves([later!.id]);
    expect((await undo(receipt)).status).toBe(200);
    expect(boardIds()).not.toContain(copy);
    expect(readBoardSaveRows(store(), source).map((s) => s.itemId)).toEqual([x, y]);
  });
});

describe("picks (item 2)", () => {
  it("undoing the run's pick removes only that pick: a pick a person added later stays", async () => {
    const canvasId = uniq("cv_guard_picks").replace(/\W/g, "_"), [mine, theirs] = [item(), item()];
    const receipt = await asRun(async (r) => {
      expect((await picksRoute.POST(req("/api/picks", "POST", { canvasId, itemId: mine }, r))).status).toBe(200);
    });
    expect(receipt.changes[0]).toMatchObject({ v: 2, kind: "store", action: "update_picks" });
    new PickStore(store()).add(canvasId, { itemId: theirs, part: null });
    expect((await undo(receipt)).status).toBe(200);
    expect(new PickStore(store()).list(canvasId).map((p) => p.itemId)).toEqual([theirs]);
  });

  it("refuses once a person changed the run's pick, and an older record is refused as unsupported", async () => {
    const canvasId = uniq("cv_guard_role").replace(/\W/g, "_"), x = item();
    const receipt = await asRun(async (r) => {
      expect((await picksRoute.POST(req("/api/picks", "POST", { canvasId, itemId: x, role: "background" }, r))).status).toBe(200);
    });
    new PickStore(store()).setRole(canvasId, x, "component");
    refused(await undo(receipt), receipt, { entity: "pick", code: "changed" });
    expect(new PickStore(store()).list(canvasId).map((p) => [p.itemId, p.role])).toEqual([[x, "component"]]);

    const older = legacyReceipt([{ action: "update_picks", canvasId, before: [] }]);
    refused(await undo(older), older, { entity: "change", code: "unsupported" });
    expect(new PickStore(store()).list(canvasId)).toHaveLength(1);
  });
});

describe("components (item 2)", () => {
  async function created() {
    let id = "";
    const receipt = await asRun(async (r) => {
      const res = await json(await componentsRoute.POST(req("/api/components", "POST", { title: uniq("Run component"), code: "<div>run</div>" }, r)));
      expect(res.status).toBe(201);
      id = res.body.artifact.id;
    });
    return { id, receipt };
  }

  it("create_component: refuses once a person edited the code, and deletes it when untouched", async () => {
    const { id, receipt } = await created();
    components().update(id, { code: "<div>person</div>" });
    refused(await undo(receipt), receipt, { entity: "change", id: `component:${id}`, code: "changed" });
    expect(components().get(id)?.code).toBe("<div>person</div>");

    const other = await created();
    expect((await undo(other.receipt)).status).toBe(200);
    expect(components().get(other.id)).toBeNull();
  });

  it("update_component: refuses once a person edited it again, even back to the run's code, and otherwise puts the before-state back exactly", async () => {
    const base = components().create({ title: uniq("Base"), runtime: "html", code: "<p>a</p>", defaultProps: { tone: "warm" } });
    const edit = () => asRun(async (r) => {
      expect((await componentByIdRoute.PATCH(req(`/api/components/${base.id}`, "PATCH", { code: "<p>run</p>" }, r), idCtx(base.id))).status).toBe(200);
    });
    const receipt = await edit();
    components().update(base.id, { code: "<p>person</p>" });
    refused(await undo(receipt), receipt, { code: "changed" });
    expect(components().get(base.id)?.code).toBe("<p>person</p>");
    // The person put the run's code back: still an edit since the run (the version moved on), so still refused.
    components().update(base.id, { code: "<p>run</p>" });
    refused(await undo(receipt), receipt, { entity: "change", id: `component:${base.id}`, code: "changed" });

    const before = components().get(base.id)!;
    const untouched = await edit();
    expect((await undo(untouched)).status).toBe(200);
    expect(components().get(base.id)).toEqual(before);
  });

  it("update_component that added default props absent before: undo takes them away again, version and stamps exact (Astra 853672e item 2)", async () => {
    const base = components().create({ title: uniq("No props"), runtime: "html", code: "<p>a</p>" });
    const before = components().get(base.id)!;
    const receipt = await asRun(async (r) => {
      expect((await componentByIdRoute.PATCH(req(`/api/components/${base.id}`, "PATCH", { code: "<p>b</p>", defaultProps: { size: 2 } }, r), idCtx(base.id))).status).toBe(200);
    });
    expect(components().get(base.id)?.defaultProps).toEqual({ size: 2 });
    expect((await undo(receipt)).status).toBe(200);
    const now = components().get(base.id)!;
    expect(now).toEqual(before);
    expect(now.defaultProps).toBeUndefined();
  });

  it("older component records, without the state the run left, are refused as unsupported, untouched or not (Astra 256c1be item 1)", async () => {
    const made = components().create({ title: uniq("Older create"), runtime: "html", code: "<p>x</p>" });
    const olderCreate = legacyReceipt([{ action: "create_component", artifactId: made.id }]);
    refused(await undo(olderCreate), olderCreate, { entity: "change", id: `create_component:${made.id}`, code: "unsupported" });
    expect(components().get(made.id)).toEqual(made);

    const before = components().get(made.id)!;
    components().update(made.id, { code: "<p>run</p>" });
    const olderEdit = legacyReceipt([{ action: "update_component", artifactId: made.id, before }]);
    refused(await undo(olderEdit), olderEdit, { entity: "change", id: `update_component:${made.id}`, code: "unsupported" });
    expect(components().get(made.id)?.code).toBe("<p>run</p>");
  });

  it("a damaged component record that names another component anywhere is refused whole, and no component is written (Astra 1538ed1)", async () => {
    const target = components().create({ title: uniq("Run edited"), runtime: "html", code: "<p>a</p>" });
    const other = components().create({ title: uniq("Unrelated"), runtime: "html", code: "<p>other</p>" });
    const otherBefore = components().get(other.id)!, targetBefore = components().get(target.id)!;
    components().update(target.id, { code: "<p>run</p>" });
    const after = components().get(target.id)!;
    // A person edits the unrelated component since: its older state in a damaged record must never be written back.
    components().update(other.id, { code: "<p>person</p>" });
    const otherNow = components().get(other.id)!;
    const cases = [
      { action: "update_component", artifactId: target.id, before: otherBefore, after },
      { action: "update_component", artifactId: target.id, before: { ...otherBefore, id: target.id }, after: otherNow },
      { action: "create_component", artifactId: target.id, after: otherNow },
    ];
    for (const change of cases) {
      const damaged = legacyReceipt([change]);
      refused(await undo(damaged), damaged, { entity: "change", id: `${change.action}:${target.id}`, code: "unsupported" });
      expect([components().get(other.id), components().get(target.id)]).toEqual([otherNow, after]);
    }
    // The same edit recorded whole still undoes exactly.
    const whole = legacyReceipt([{ action: "update_component", artifactId: target.id, before: targetBefore, after }]);
    expect((await undo(whole)).status).toBe(200);
    expect(components().get(target.id)).toEqual(targetBefore);
    expect(components().get(other.id)).toEqual(otherNow);
  });

  it("a component put back from the trash keeps its version and stamps, so the run's records still check it exactly (Astra 256c1be item 1)", async () => {
    const base = components().create({ title: uniq("Trash round trip"), runtime: "html", code: "<p>a</p>" });
    const before = components().get(base.id)!;
    const receipt = await asRun(async (r) => {
      expect((await componentByIdRoute.PATCH(req(`/api/components/${base.id}`, "PATCH", { code: "<p>run</p>" }, r), idCtx(base.id))).status).toBe(200);
    });
    const left = components().get(base.id)!;
    expect(left.version).toBe(before.version + 1);
    // A person edits it twice, deletes it, and puts it back from the trash: the edit is still there, version and all.
    components().update(base.id, { code: "<p>person</p>" });
    const edited = components().get(base.id)!;
    const del = await json(await componentByIdRoute.DELETE(req(`/api/components/${base.id}`, "DELETE", undefined), idCtx(base.id)));
    expect(del.status).toBe(200);
    expect((await undoRoute.POST(req("/api/agent/undo", "POST", { trashId: del.body.trashId }))).status).toBe(200);
    expect(components().get(base.id)).toEqual(edited);
    refused(await undo(receipt), receipt, { entity: "change", id: `component:${base.id}`, code: "changed" });
    expect(components().get(base.id)).toEqual(edited);

    // Deleted and restored untouched, the run's edit still undoes exactly.
    const untouched = components().create({ title: uniq("Untouched round trip"), runtime: "html", code: "<p>a</p>" });
    const plain = components().get(untouched.id)!;
    const run = await asRun(async (r) => {
      expect((await componentByIdRoute.PATCH(req(`/api/components/${untouched.id}`, "PATCH", { code: "<p>run</p>" }, r), idCtx(untouched.id))).status).toBe(200);
    });
    const gone = await json(await componentByIdRoute.DELETE(req(`/api/components/${untouched.id}`, "DELETE", undefined), idCtx(untouched.id)));
    expect((await undoRoute.POST(req("/api/agent/undo", "POST", { trashId: gone.body.trashId }))).status).toBe(200);
    expect((await undo(run)).status).toBe(200);
    expect(components().get(untouched.id)).toEqual(plain);
  });

  it("a component trash restore never overwrites one that exists again and differs", async () => {
    const base = components().create({ title: uniq("Occupied"), runtime: "html", code: "<p>a</p>" });
    const trash = receipts().trashEntity("component", base.id, { ...base, code: "<p>deleted</p>" });
    const res = await json(await undoRoute.POST(req("/api/agent/undo", "POST", { trashId: trash.id })));
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "change", id: `component:${base.id}`, code: "occupied" }));
    expect([components().get(base.id)?.code, receipts().getTrash(trash.id)?.restoredAt]).toEqual(["<p>a</p>", null]);
  });
});

describe("canvases (items 2 and 4)", () => {
  const newCanvas = (title: string) => {
    const id = uniq("cv_guard").replace(/\W/g, "_");
    store().registerCanvas(id, title);
    return id;
  };

  it("rename_canvas: refuses once a person renamed it again, and an older record without the stored title is unsupported", async () => {
    const id = newCanvas("Original");
    const receipt = await asRun(async (r) => {
      expect((await canvasByIdRoute.PATCH(req(`/api/canvases/${id}`, "PATCH", { title: "Run name" }, r), canvasCtx(id))).status).toBe(200);
    });
    expect(receipt.changes[0]).toMatchObject({ action: "rename_canvas", previousTitle: "Original", title: "Run name" });
    store().renameCanvas(id, "Person name");
    refused(await undo(receipt), receipt, { entity: "change", id: `canvas:${id}`, code: "changed" });
    const older = legacyReceipt([{ action: "rename_canvas", canvasId: id, previousTitle: "Original" }]);
    refused(await undo(older), older, { code: "unsupported" });
    expect(store().listCanvasSummaries().find((c) => c.id === id)?.title).toBe("Person name");

    store().renameCanvas(id, "Run name");
    expect((await undo(receipt)).status).toBe(200);
    expect(store().listCanvasSummaries().find((c) => c.id === id)?.title).toBe("Original");
  });

  it("delete_canvas: undo puts the same canvas back under its own id and title, and registers no other", async () => {
    const id = newCanvas("Keep me"), createdAt = store().listCanvasSummaries().find((c) => c.id === id)!.createdAt;
    const receipt = await asRun(async (r) => {
      expect((await canvasByIdRoute.DELETE(req(`/api/canvases/${id}`, "DELETE", undefined, r), canvasCtx(id))).status).toBe(200);
    });
    const without = canvasIds();
    expect(without).not.toContain(id);
    expect((await undo(receipt)).status).toBe(200);
    expect(canvasIds()).toEqual([...without, id].sort());
    expect(store().listCanvasSummaries().find((c) => c.id === id)).toMatchObject({ id, title: "Keep me", createdAt });
  });

  it("delete_canvas: once a person restored the canvas, undoing the run leaves it as they have it, live or deleted again", async () => {
    const restore = (id: string, runId?: string) => canvasRestoreRoute.POST(req(`/api/canvases/${id}/restore`, "POST", undefined, runId), canvasCtx(id));
    for (const again of [false, true]) {
      const id = newCanvas("Theirs");
      const receipt = await asRun(async (r) => {
        expect((await canvasByIdRoute.DELETE(req(`/api/canvases/${id}`, "DELETE", undefined, r), canvasCtx(id))).status).toBe(200);
        // A restore has no undo on the run's receipt, so a run is refused and the canvas stays deleted.
        expect((await json(await restore(id, r))).body).toMatchObject({ code: "run_not_supported", changed: false });
        expect(canvasIds()).not.toContain(id);
      });
      expect((await restore(id)).status).toBe(200);
      if (again) expect((await canvasByIdRoute.DELETE(req(`/api/canvases/${id}`, "DELETE", undefined), canvasCtx(id))).status).toBe(200);
      expect((await undo(receipt)).status).toBe(200);
      expect(canvasIds().includes(id)).toBe(!again);
    }
  });

  it("delete_canvas of a canvas that is gone for good: refused, and no canvas is registered in its place", async () => {
    const before = canvasIds();
    const receipt = legacyReceipt([{ action: "delete_canvas", canvasId: "cv_guard_never_there", title: "Lost" }]);
    refused(await undo(receipt), receipt, { entity: "change", id: "canvas:cv_guard_never_there", code: "missing" });
    expect(canvasIds()).toEqual(before);
  });

  it("create_canvas: is recorded, refuses once renamed, picked onto or drawn on, and otherwise moves the empty canvas to the trash under its own id", async () => {
    const id = uniq("cv_guard_made").replace(/\W/g, "_");
    const receipt = await asRun(async (r) => {
      expect((await canvasesRoute.POST(req("/api/canvases", "POST", { id, title: "Run canvas" }, r))).status).toBe(201);
    });
    expect(receipt.changes).toEqual([{ action: "create_canvas", canvasId: id, title: "Run canvas" }]);

    store().renameCanvas(id, "Person canvas");
    refused(await undo(receipt), receipt, { entity: "change", id: `canvas:${id}`, code: "changed" });
    store().renameCanvas(id, "Run canvas");
    const x = item();
    new PickStore(store()).add(id, { itemId: x, part: null });
    refused(await undo(receipt), receipt, { code: "dependents_added" });
    expect(canvasIds()).toContain(id);
    new PickStore(store()).remove(id, x);

    // A node on the canvas (the run's or a person's, the store cannot tell): refused, and the canvas stays live.
    const drawn = createCanvasDoc();
    placeItem(drawn, { itemId: x, itemKind: "image", x: 0, y: 0 }, "local-user");
    docs.set(`test:${id}`, Y.encodeStateAsUpdate(drawn));
    drawn.destroy();
    refused(await undo(receipt), receipt, { entity: "change", id: `canvas:${id}`, code: "dependents_added" });
    expect(canvasIds()).toContain(id);
    docs.delete(`test:${id}`);

    // The canvas cannot be read: nothing is undone or written, and it can be tried again.
    peer.down = true;
    try {
      const res = await undo(receipt);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ outcome: "unavailable", undone: false, retryable: true, canvasRestoreSent: false });
      expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
      expect(canvasIds()).toContain(id);
    } finally { peer.down = false; }

    const opens = peer.opens;
    const res = await undo(receipt);
    expect(res.status).toBe(200);
    expect(peer.opens).toBe(opens + 1);
    expect(canvasIds()).not.toContain(id);
    // In the trash, so the same canvas (id, title, document) can be put back.
    const trashId = res.body.restored[0].trashId as string;
    expect(receipts().getTrash(trashId)).toMatchObject({ entityType: "canvas", entityId: id });
    expect((await undoRoute.POST(req("/api/agent/undo", "POST", { trashId }))).status).toBe(200);
    expect(store().listCanvasSummaries().find((c) => c.id === id)).toMatchObject({ id, title: "Run canvas" });
  });

  it("an agent registering a canvas id that is taken records nothing and is not refused", async () => {
    const id = newCanvas("Taken");
    const runId = nextRunId(), run: LiveRun = {
      runId, scope: "library", agentName: "test-agent", conversationId: "c_" + "7".repeat(32), storeScope: fixtureScope(),
      allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {},
    };
    agentGlobals().runs.set(runId, run);
    try {
      expect((await canvasesRoute.POST(req("/api/canvases", "POST", { id, title: "Other title" }, runId))).status).toBe(201);
      expect(run.changes ?? []).toEqual([]);
    } finally { agentGlobals().runs.delete(runId); }
    expect(store().listCanvasSummaries().find((c) => c.id === id)?.title).toBe("Taken");
  });
});

describe("trash restores never overwrite (Devin 00:03)", () => {
  const restore = async (trashId: string) => json(await undoRoute.POST(req("/api/agent/undo", "POST", { trashId })));
  const restoredAt = (trashId: string) => receipts().getTrash(trashId)?.restoredAt ?? null;

  it("an item that exists again and differs is refused as occupied and kept; the same item is left as it is", async () => {
    const id = item(), deleted = store().getItem(id)!;
    const trash = receipts().trashEntity("item", id, { item: { ...deleted, title: "Deleted title" } });
    const res = await restore(trash.id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "item", id, code: "occupied" }));
    expect([store().getItem(id)?.title, restoredAt(trash.id)]).toEqual([deleted.title, null]);

    const same = receipts().trashEntity("item", id, { item: store().getItem(id) });
    expect((await restore(same.id)).status).toBe(200);
    expect(store().getItem(id)?.title).toBe(deleted.title);
  });

  it("with a receipt, an occupied trash entry refuses the whole undo with its typed conflict, not a bare failure (Astra 256c1be item 5)", async () => {
    const id = item(), deleted = store().getItem(id)!;
    const trash = receipts().trashEntity("item", id, { item: { ...deleted, title: "Deleted title" } });
    let made = "";
    const receipt = await asRun(async (r) => {
      made = (await json(await boardsRoute.POST(req("/api/boards", "POST", { title: uniq("Run board") }, r)))).body.board.id;
    });
    const res = await json(await undoRoute.POST(req("/api/agent/undo", "POST", { receiptId: receipt.id, trashId: trash.id })));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "item", id, code: "occupied" }));
    expect([store().getItem(id)?.title, restoredAt(trash.id), receipts().get(receipt.id)?.undoneAt, boardIds().includes(made)]).toEqual([deleted.title, null, null, true]);
  });

  it("a board that exists again keeps its saves as they are now: the deleted saves are not added back", async () => {
    const b = board("Back already"), x = item();
    const trash = receipts().trashEntity("board", b, { board: { id: b, title: "Old title" }, saves: [{ boardId: b, itemId: x, part: null }] });
    expect((await restore(trash.id)).status).toBe(200);
    expect([readBoardRow(store(), b)?.title, readBoardSaveRows(store(), b)]).toEqual([expect.stringContaining("Back already"), []]);
  });

  it("a toolbar set since is refused as changed and kept; a pick made again with another role is refused and kept", async () => {
    const config = (name: string) => ({ version: 1, tools: [{ id: "t1", name, icon: "sparkles", placement: "rail", order: 0, action: { kind: "prompt", prompt: "hi" } }] });
    const scope = uniq("canvas:trash-chrome"), chrome = new ChromeStore(store());
    chrome.set(config("Person's tool") as never, scope);
    const tool = receipts().trashEntity("chrome", scope, { scope, config: config("Deleted tool") });
    const res = await restore(tool.id);
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "chrome", id: scope, code: "changed" }));
    expect([(chrome.get(scope) as { tools: { name: string }[] }).tools[0]!.name, restoredAt(tool.id)]).toEqual(["Person's tool", null]);

    const canvasId = uniq("cv_trash_pick").replace(/\W/g, "_"), x = item();
    store().registerCanvas(canvasId, "Trash picks");
    new PickStore(store()).add(canvasId, { itemId: x, part: null, role: "hero" });
    const pick = receipts().trashEntity("pick", `${canvasId}/${x}`, { canvasId, itemId: x, part: null, role: "detail" });
    const refusedPick = await restore(pick.id);
    expect(refusedPick.status).toBe(409);
    expect(refusedPick.body.conflicts).toContainEqual(expect.objectContaining({ entity: "pick", code: "changed" }));
    expect([new PickStore(store()).list(canvasId).find((p) => p.itemId === x)?.role, restoredAt(pick.id)]).toEqual(["hero", null]);
  });
});

describe("change envelopes (lane 1's version fix)", () => {
  it("a store change of another version is refused as unsupported, never undone as a legacy record", async () => {
    const id = board("Versioned");
    const receipt = legacyReceipt([{ v: 3, kind: "store", action: "create_board", boardId: id }]);
    refused(await undo(receipt), receipt, { entity: "change", code: "unsupported" });
    expect(boardIds()).toContain(id);
  });
});

describe("review of 99d86ba", () => {
  /**
   * Writes into the canvas database as the sync server stores an update it accepted (apps/sync store.ts appendUpdate).
   * A number stores one update of that many zero bytes (SQLite's zeroblob, so the test never holds it in memory).
   */
  function storeOnServer(canvasId: string, update: Uint8Array | number | null) {
    const db = new DatabaseSync(process.env.STASH_CANVAS_DB!), workspaceId = fixtureScope().workspaceId;
    try {
      if (update === null) db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(canvasId);
      else db.prepare(`INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,${typeof update === "number" ? "zeroblob(?)" : "?"},?)`)
        .run(canvasDocName(workspaceId, canvasId), workspaceId, canvasId, update, Date.now());
    } finally { db.close(); }
  }

  it("finding 2: a created canvas's nodes are counted as the sync server stored them, in the undo's own transaction; a canvas that cannot be read so refuses as unavailable", async () => {
    const id = uniq("cv_guard_stored").replace(/\W/g, "_");
    const receipt = await asRun(async (r) => {
      expect((await canvasesRoute.POST(req("/api/canvases", "POST", { id, title: "Run canvas" }, r))).status).toBe(201);
    });
    // The live document the route reads first is empty, but the server has stored a node since: refused, canvas kept.
    const drawn = createCanvasDoc();
    placeItem(drawn, { itemId: item(), itemKind: "image", x: 0, y: 0 }, "local-user");
    storeOnServer(id, Y.encodeStateAsUpdate(drawn));
    drawn.destroy();
    const opens = peer.opens;
    refused(await undo(receipt), receipt, { entity: "change", id: `canvas:${id}`, code: "dependents_added" });
    expect(peer.opens).toBe(opens + 1);
    expect(canvasIds()).toContain(id);
    storeOnServer(id, null);

    // The stored document is incomplete (an update whose earlier one is missing): it cannot tell, so it is unavailable.
    const partial = createCanvasDoc();
    placeItem(partial, { itemId: item(), itemKind: "image", x: 0, y: 0 }, "local-user");
    const first = Y.encodeStateVector(partial);
    placeItem(partial, { itemId: item(), itemKind: "image", x: 10, y: 0 }, "local-user");
    storeOnServer(id, Y.encodeStateAsUpdate(partial, first));
    partial.destroy();
    const incomplete = await undo(receipt);
    expect(incomplete.status).toBe(503);
    expect(incomplete.body.errors[0]).toContain("the stored document is incomplete");
    expect(canvasIds()).toContain(id);
    storeOnServer(id, null);

    // More stored than an undo reads (lane 1's budget): whether the canvas is empty cannot be checked, so its creation
    // is refused for good, and the canvas stays. The sizes are summed before any update is loaded.
    storeOnServer(id, CANVAS_UPDATES_READ_MAX_BYTES + 1);
    const large = await undo(receipt);
    refused(large, receipt, { entity: "change", id: `canvas:${id}`, code: "changed" });
    expect(JSON.stringify(large.body.conflicts)).toContain("holds more stored edits than an undo reads");
    expect(canvasIds()).toContain(id);
    storeOnServer(id, null);

    // The canvas database cannot be read: nothing is undone or written, and it can be tried again.
    const path = process.env.STASH_CANVAS_DB;
    process.env.STASH_CANVAS_DB = join(dir, "missing", "canvas.db");
    try {
      const res = await undo(receipt);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ outcome: "unavailable", undone: false, retryable: true, canvasRestoreSent: false });
      expect(res.body.errors[0]).toContain(`canvas ${id} could not be read as the sync server stored it`);
      expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
      expect(canvasIds()).toContain(id);
    } finally { process.env.STASH_CANVAS_DB = path; }

    const res = await undo(receipt);
    expect(res.status).toBe(200);
    expect(canvasIds()).not.toContain(id);
  });
});
