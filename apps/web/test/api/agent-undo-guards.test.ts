// @vitest-environment node
// Astra's review of #5 853672e, items 2 and 4: an undo of the board, pick, component and canvas writes either takes
// back exactly what the run did, or refuses with a typed conflict and writes nothing. It never deletes or overwrites
// what a person did since (a later sub-board, save, pick, edit or rename), never keeps a field the run added, and
// never puts a deleted canvas back under a new id. Records too old to say what the run left are refused.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ComponentStore, PickStore, ReceiptStore, getStore, readBoardRow, readBoardSaveRows } from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
import type { AgentReceipt, StashItem } from "@stash/schema";
import { agentGlobals, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const dir = tempStore("undo-guards");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-guards-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const [undoRoute, boardsRoute, boardByIdRoute, reorderRoute, duplicateRoute, picksRoute, componentsRoute, componentByIdRoute, canvasesRoute, canvasByIdRoute] = await Promise.all([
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

  it("create_board, older record: refuses a later sub-board or save instead of deleting it", async () => {
    const made = board("Older run board"), child = board("Person's sub-board", made);
    const receipt = legacyReceipt([{ action: "create_board", boardId: made }]);
    refused(await undo(receipt), receipt, { entity: "board", id: made, code: "dependents_added" });
    expect(boardIds()).toEqual(expect.arrayContaining([made, child]));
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
    expect(order()).toEqual([a, b, c]);
    const receipt = await asRun(async (r) => {
      expect((await reorderRoute.POST(req("/api/boards/reorder", "POST", { boardIds: [c, a, b], parentId: parent }, r))).status).toBe(200);
    });
    expect(receipt.changes[0]).toMatchObject({ v: 2, action: "reorder_boards" });
    expect(order()).toEqual([c, a, b]);
    store().reorderBoards([a, c, b], parent);
    refused(await undo(receipt), receipt, { entity: "board", code: "changed" });
    expect(order()).toEqual([a, c, b]);

    store().reorderBoards([c, a, b], parent);
    expect((await undo(receipt)).status).toBe(200);
    expect(order()).toEqual([a, b, c]);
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

  it("update_component: refuses once a person edited it again, and restores the run's before-state otherwise", async () => {
    const base = components().create({ title: uniq("Base"), runtime: "html", code: "<p>a</p>", defaultProps: { tone: "warm" } });
    const receipt = await asRun(async (r) => {
      expect((await componentByIdRoute.PATCH(req(`/api/components/${base.id}`, "PATCH", { code: "<p>run</p>" }, r), idCtx(base.id))).status).toBe(200);
    });
    components().update(base.id, { code: "<p>person</p>" });
    refused(await undo(receipt), receipt, { code: "changed" });
    expect(components().get(base.id)?.code).toBe("<p>person</p>");

    components().update(base.id, { code: "<p>run</p>" });
    expect((await undo(receipt)).status).toBe(200);
    expect(components().get(base.id)).toMatchObject({ code: "<p>a</p>", defaultProps: { tone: "warm" } });
  });

  it("update_component that added default props absent before: refused (the store cannot remove them yet), never left in place", async () => {
    const base = components().create({ title: uniq("No props"), runtime: "html", code: "<p>a</p>" });
    const receipt = await asRun(async (r) => {
      expect((await componentByIdRoute.PATCH(req(`/api/components/${base.id}`, "PATCH", { code: "<p>b</p>", defaultProps: { size: 2 } }, r), idCtx(base.id))).status).toBe(200);
    });
    const after = components().get(base.id);
    refused(await undo(receipt), receipt, { entity: "change", id: `component:${base.id}`, code: "unsupported" });
    expect(components().get(base.id)).toEqual(after);
  });

  it("older component records: guarded by version (a create is at 1 until edited, an edit leaves before + 1)", async () => {
    const made = components().create({ title: uniq("Older create"), runtime: "html", code: "<p>x</p>" });
    components().update(made.id, { code: "<p>person</p>" });
    const olderCreate = legacyReceipt([{ action: "create_component", artifactId: made.id }]);
    refused(await undo(olderCreate), olderCreate, { code: "changed" });
    expect(components().get(made.id)).not.toBeNull();

    const before = components().get(made.id)!;
    components().update(made.id, { code: "<p>run</p>" });
    components().update(made.id, { code: "<p>person again</p>" });
    const olderEdit = legacyReceipt([{ action: "update_component", artifactId: made.id, before }]);
    refused(await undo(olderEdit), olderEdit, { code: "changed" });
    expect(components().get(made.id)?.code).toBe("<p>person again</p>");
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

  it("delete_canvas of a canvas that is gone for good: refused, and no canvas is registered in its place", async () => {
    const before = canvasIds();
    const receipt = legacyReceipt([{ action: "delete_canvas", canvasId: "cv_guard_never_there", title: "Lost" }]);
    refused(await undo(receipt), receipt, { entity: "change", id: "canvas:cv_guard_never_there", code: "missing" });
    expect(canvasIds()).toEqual(before);
  });

  it("create_canvas: is recorded, refuses once renamed or picked onto, and otherwise moves the canvas to the trash under its own id", async () => {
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
    const res = await undo(receipt);
    expect(res.status).toBe(200);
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

describe("change envelopes (lane 1's version fix)", () => {
  it("a store change of another version is refused as unsupported, never undone as a legacy record", async () => {
    const id = board("Versioned");
    const receipt = legacyReceipt([{ v: 3, kind: "store", action: "create_board", boardId: id }]);
    refused(await undo(receipt), receipt, { entity: "change", code: "unsupported" });
    expect(boardIds()).toContain(id);
  });
});
