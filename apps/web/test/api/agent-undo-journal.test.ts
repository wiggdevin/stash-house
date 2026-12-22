// @vitest-environment node
// An agent run's write commits only together with its change on the run's receipt and journal. When the run cannot
// take the change (500 changes held, a journal that did not open or failed, a write that fails on the journal), the
// merge, save, batch and toolbar routes refuse before anything commits, and a commit that fails after the change was
// recorded takes the change back. Requests without a run header are unaffected (agent-undo-store.test.ts).
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChromeStore, ComponentStore, PickStore, ReceiptStore, getStore, readBoardRow, readBoardSaveRows, readItemRow } from "@stash/data";
import { CREATE_INPUTS, FIXTURES } from "@stash/schema/fixtures";
import type { CanvasChromeConfig, StashItem } from "@stash/schema";
import { agentGlobals, MAX_RUN_CHANGES, type LiveRun } from "@/agent-server/state";
import { openRunJournal } from "@/agent-server/recovery/journal";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";
import { breakJournal, canBreakJournal } from "../agent-server/run-restart-helpers";

const dir = tempStore("undo-journal");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-journal-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const [mergeRoute, savesRoute, saveByIdRoute, batchRoute, chromeRoute, undoRoute] = await Promise.all([
  import("@/app/api/boards/[id]/merge/route"),
  import("@/app/api/saves/route"),
  import("@/app/api/saves/[id]/route"),
  import("@/app/api/saves/batch/route"),
  import("@/app/api/chrome/route"),
  import("@/app/api/agent/undo/route"),
]);
const [boardsRoute, boardByIdRoute, reorderRoute, itemsRoute, itemByIdRoute, componentsRoute, componentByIdRoute, picksRoute, canvasRoute, videoRoute, v2c] = await Promise.all([
  import("@/app/api/boards/route"),
  import("@/app/api/boards/[id]/route"),
  import("@/app/api/boards/reorder/route"),
  import("@/app/api/items/route"),
  import("@/app/api/items/[id]/route"),
  import("@/app/api/components/route"),
  import("@/app/api/components/[id]/route"),
  import("@/app/api/picks/route"),
  import("@/app/api/canvases/[canvasId]/route"),
  import("@/app/api/agent/video-to-component/route"),
  import("@/agent-server/video-to-component"),
]);

const store = () => getStore(fixtureScope());
let seq = 0;
const uniq = (p: string) => `${p}-${++seq}`;
const newRunId = () => `r_${randomBytes(16).toString("hex")}`;
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
const req = (path: string, method: string, body: unknown, runId: string | undefined) =>
  new Request(`${BASE}${path}`, { method, headers: { "content-type": "application/json", ...(runId ? { "x-stash-agent-run": runId } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const board = (title: string) => store().createBoard({ title: uniq(title) }).id;
const items = (n: number, prefix = uniq("jr")) =>
  Array.from({ length: n }, (_, i) => store().putItem({ ...FIXTURES.image, id: `${prefix}-${i}`, title: `Journal ${prefix} ${i}` } as StashItem).id);
const tool = (name: string): CanvasChromeConfig => ({
  version: 1, tools: [{ id: "t1", name, icon: "sparkles", placement: "rail", order: 0, action: { kind: "prompt", prompt: "hi" } }],
} as CanvasChromeConfig);

const made: LiveRun[] = [];
/** A live run as the routes see it: no journal (memory only), a journal that could not open (null), or a real one. */
function liveRun(journal: "none" | "null" | "real" = "none", scope = "library"): LiveRun {
  const runId = newRunId(), storeScope = fixtureScope();
  const run: LiveRun = {
    runId, scope, agentName: "test-agent", conversationId: `c_${"5".repeat(32)}`, storeScope,
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {},
  };
  if (journal === "null") run.journal = null;
  if (journal === "real") run.journal = openRunJournal(join(dirname(process.env.STASH_DB!), "agent-run-journal"), {
    runId, boot: randomBytes(16).toString("hex"), pid: process.pid, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 60_000,
    workspaceId: storeScope.workspaceId, userId: storeScope.userId, scope, conversationId: run.conversationId, userMessageId: `m_${"6".repeat(32)}`,
  });
  agentGlobals().runs.set(runId, run);
  made.push(run);
  return run;
}
beforeEach(() => agentGlobals().runs.clear());
afterEach(() => {
  vi.restoreAllMocks();
  for (const run of made.splice(0)) { try { run.journal?.discard(); } catch { /* already closed */ } }
});

/** Every agent write of this lane, set up fresh, with a reader for everything it would change. */
function writes() {
  const [a, b, c, d] = items(4);
  const target = board("Target"), source = board("Source"), other = board("Other"), scope = `canvas:${uniq("chrome")}`;
  store().addSaves(target, [a!]);
  store().addSaves(source, [b!, c!, d!]);
  new ChromeStore(store()).set(tool("Before"), scope);
  const saves = () => readBoardSaveRows(store(), source);
  const [s1, s2, s3] = saves();
  const state = () => JSON.stringify({
    boards: [target, source, other].map((id) => readBoardRow(store(), id)),
    saves: [target, source, other].map((id) => readBoardSaveRows(store(), id)),
    items: [a, b, c, d].map((id) => readItemRow(store(), id!)),
    chrome: new ChromeStore(store()).get(scope),
    picks: new PickStore(store()).list(`cv-${scope}`),
  });
  const calls: Array<[string, (runId: string) => Promise<Response>]> = [
    ["merge", (r) => mergeRoute.POST(req(`/api/boards/${target}/merge`, "POST", { sourceIds: [source] }, r), idCtx(target))],
    ["add saves", (r) => savesRoute.POST(req("/api/saves", "POST", { boardId: other, itemIds: [a!] }, r))],
    ["remove saves", (r) => savesRoute.DELETE(req("/api/saves", "DELETE", { saveIds: [s1!.id] }, r))],
    ["reorder", (r) => saveByIdRoute.PATCH(req(`/api/saves/${s3!.id}`, "PATCH", { before: null, after: s1!.id }, r), idCtx(s3!.id))],
    ["batch remove", (r) => batchRoute.POST(req("/api/saves/batch", "POST", { action: "remove", boardId: source, saveIds: [s2!.id] }, r))],
    ["batch move", (r) => batchRoute.POST(req("/api/saves/batch", "POST", { action: "move", boardId: source, saveIds: [s1!.id, s2!.id], destinationId: other }, r))],
    ["batch copy", (r) => batchRoute.POST(req("/api/saves/batch", "POST", { action: "copy", boardId: source, saveIds: [s1!.id], destinationId: other }, r))],
    ["batch delete", async (r) => {
      const preview = await json(await batchRoute.POST(new Request(`${BASE}/api/saves/batch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "previewDelete", boardId: source, saveIds: [s3!.id] }) })));
      return batchRoute.POST(req("/api/saves/batch", "POST", { action: "delete", boardId: source, saveIds: [s3!.id], confirmation: preview.body.confirmation }, r));
    }],
    ["toolbar set", (r) => chromeRoute.PUT(req("/api/chrome", "PUT", { scope, config: tool("Agent") }, r))],
    ["toolbar reset", (r) => chromeRoute.DELETE(req(`/api/chrome?scope=${encodeURIComponent(scope)}`, "DELETE", undefined, r))],
  ];
  return { state, calls };
}

/**
 * The agent writes that recorded their (legacy) change after committing until this round: boards, items,
 * components, picks, canvases and video-to-component. Each now records inside its write.
 */
function otherWrites() {
  const [x, y, z] = items(3);
  const b1 = board("One"), b2 = board("Two"), canvasId = `cv-${uniq("journal").replace(/\W/g, "")}`;
  store().addSaves(b2, [y!]);
  store().registerCanvas(canvasId, "Journal canvas");
  const picks = new PickStore(store());
  picks.add(canvasId, { itemId: x!, part: null });
  picks.add(canvasId, { itemId: y!, part: null });
  // z stays picked and in the library, so the reorder and the removal below change a row (deleting y removes its pick).
  picks.add(canvasId, { itemId: z!, part: null });
  const components = new ComponentStore(store());
  const comp = components.create({ title: uniq("Component"), runtime: "html", code: "<div>a</div>" });
  const count = (table: string) => (store().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id=:workspace`).get() as { n: number }).n;
  const state = () => JSON.stringify({
    boards: store().listBoards(),
    saves: [b1, b2].map((id) => readBoardSaveRows(store(), id)),
    items: [x, y, z].map((id) => readItemRow(store(), id!)), itemCount: count("items"),
    components: components.list(200),
    picks: picks.list(canvasId),
    canvases: store().listCanvasSummaries(),
    trash: new ReceiptStore(store()).listTrash(undefined, 200),
  });
  const video = vi.spyOn(v2c, "videoToComponent").mockImplementation(async (_scope, _input, commit = (w) => w()) => ({
    artifact: commit(() => new ComponentStore(store()).create({ title: "From video", runtime: "html", code: "<div>v</div>" })),
    interactionModel: null, keyframes: 0, observed: null, coverage: null, warnings: [],
  }) as never);
  const calls: Array<[string, (runId: string) => Promise<Response>]> = [
    ["create board", (r) => boardsRoute.POST(req("/api/boards", "POST", { title: uniq("Made") }, r))],
    ["update board", (r) => boardByIdRoute.PATCH(req(`/api/boards/${b1}`, "PATCH", { title: uniq("Renamed") }, r), idCtx(b1))],
    ["reorder boards", (r) => reorderRoute.POST(req("/api/boards/reorder", "POST", { boardIds: [b2, b1] }, r))],
    ["delete board", async (r) => {
      // Outside a run the delete must carry the digest of its preview; a run is recorded and undoable without one.
      const shown = r ? null : await (await boardByIdRoute.DELETE(req(`/api/boards/${b2}?preview=1`, "DELETE", undefined, undefined as never), idCtx(b2))).json();
      return boardByIdRoute.DELETE(req(`/api/boards/${b2}${shown ? `?digest=${shown.impact.digest}` : ""}`, "DELETE", undefined, r), idCtx(b2));
    }],
    ["create item", (r) => itemsRoute.POST(req("/api/items", "POST", { ...CREATE_INPUTS.link, title: uniq("Made item"), boardId: b1 }, r))],
    ["update item", (r) => itemByIdRoute.PATCH(req(`/api/items/${x}`, "PATCH", { title: uniq("Retitled") }, r), idCtx(x!))],
    ["delete item", (r) => itemByIdRoute.DELETE(req(`/api/items/${y}`, "DELETE", undefined, r), idCtx(y!))],
    ["create component", (r) => componentsRoute.POST(req("/api/components", "POST", { title: uniq("New component"), code: "<p>c</p>" }, r))],
    ["update component", (r) => componentByIdRoute.PATCH(req(`/api/components/${comp.id}`, "PATCH", { title: uniq("Retitled component") }, r), idCtx(comp.id))],
    ["delete component", (r) => componentByIdRoute.DELETE(req(`/api/components/${comp.id}`, "DELETE", undefined, r), idCtx(comp.id))],
    ["add pick", (r) => picksRoute.POST(req("/api/picks", "POST", { canvasId, itemId: x, role: "component" }, r))],
    ["reorder picks", (r) => picksRoute.PATCH(req("/api/picks", "PATCH", { canvasId, items: [{ itemId: z }, { itemId: x }] }, r))],
    ["pick role", (r) => picksRoute.PATCH(req("/api/picks", "PATCH", { canvasId, itemId: x, role: "background" }, r))],
    ["remove pick", (r) => picksRoute.DELETE(req("/api/picks", "DELETE", { canvasId, itemId: z }, r))],
    ["rename canvas", (r) => canvasRoute.PATCH(req(`/api/canvases/${canvasId}`, "PATCH", { title: uniq("Renamed canvas") }, r), { params: Promise.resolve({ canvasId }) })],
    ["delete canvas", (r) => canvasRoute.DELETE(req(`/api/canvases/${canvasId}`, "DELETE", undefined, r), { params: Promise.resolve({ canvasId }) })],
    ["video to component", (r) => videoRoute.POST(req("/api/agent/video-to-component", "POST", { itemId: x }, r))],
  ];
  return { state, calls, video };
}

describe("an agent write commits only with its recorded change", () => {
  it(`refuses change ${MAX_RUN_CHANGES + 1} on every route with 409 and commits nothing`, async () => {
    const { state, calls } = writes();
    const run = liveRun();
    run.changes = Array.from({ length: MAX_RUN_CHANGES }, (_, i) => ({ action: "noop", i }));
    const before = state();
    for (const [name, call] of calls) {
      const res = await json(await call(run.runId));
      expect([name, res.status, res.body.reason, res.body.changed]).toEqual([name, 409, "full", false]);
    }
    expect(state()).toBe(before);
    expect(run.changes).toHaveLength(MAX_RUN_CHANGES);
  });

  it("refuses with 503 when the run's journal could not be opened, and commits nothing", async () => {
    const { state, calls } = writes();
    const run = liveRun("null");
    const before = state();
    for (const [name, call] of calls) {
      const res = await json(await call(run.runId));
      expect([name, res.status, res.body.reason]).toEqual([name, 503, "journal-unavailable"]);
    }
    expect(state()).toBe(before);
    expect(run.changes ?? []).toEqual([]);
  });

  it("still records each write when the run can take it (499 held, then the 500th)", async () => {
    const { calls } = writes();
    const run = liveRun();
    run.changes = Array.from({ length: MAX_RUN_CHANGES - 1 }, (_, i) => ({ action: "noop", i }));
    const add = calls.find(([n]) => n === "add saves")![1], remove = calls.find(([n]) => n === "remove saves")![1];
    expect((await add(run.runId)).status).toBe(201);
    expect(run.changes).toHaveLength(MAX_RUN_CHANGES);
    expect(run.changes!.at(-1)).toMatchObject({ v: 2, kind: "store", action: "add_saves" });
    expect(await json(await remove(run.runId))).toMatchObject({ status: 409, body: { reason: "full" } });
  });

  it.skipIf(!canBreakJournal)("rolls the write back when the journal fails on its line, then refuses later writes", async () => {
    const { state, calls } = writes();
    const run = liveRun("real");
    const before = state();
    breakJournal(run.journal!.path);
    const merge = calls.find(([n]) => n === "merge")![1], toolbar = calls.find(([n]) => n === "toolbar set")![1];
    // The run looked fine before the write, so the merge ran; its journal line failed, so the merge rolled back.
    expect(await json(await merge(run.runId))).toMatchObject({ status: 503, body: { reason: "journal-unavailable", changed: false } });
    expect(state()).toBe(before);
    expect(run.changes ?? []).toEqual([]);
    expect(await json(await toolbar(run.runId))).toMatchObject({ status: 503, body: { reason: "journal-unavailable" } });
    expect(state()).toBe(before);
  });

  it("takes the recorded change back when the commit fails after it was recorded", async () => {
    const { state, calls } = writes();
    const run = liveRun("real");
    const before = state(), s = store(), real = s.transaction.bind(s);
    // The outer transaction of the next write fails as it commits (disk full), after its change was recorded.
    vi.spyOn(s, "transaction").mockImplementationOnce(((fn: () => unknown) => real(() => { fn(); throw new Error("SQLITE_FULL: database or disk is full"); })) as typeof s.transaction);
    const res = await calls.find(([n]) => n === "batch move")![1](run.runId);
    expect(res.status).toBe(500);
    expect(state()).toBe(before);
    expect(run.changes ?? []).toEqual([]);
    expect(run.changeLabels ?? []).toEqual([]);
  });

  it("refuses the board, item, component, pick, canvas and video writes too, whole, when the run is full or has no journal", async () => {
    for (const journal of ["full", "null"] as const) {
      const { state, calls, video } = otherWrites();
      const run = liveRun(journal === "null" ? "null" : "none");
      if (journal === "full") run.changes = Array.from({ length: MAX_RUN_CHANGES }, (_, i) => ({ action: "noop", i }));
      const before = state();
      for (const [name, call] of calls) {
        const res = await json(await call(run.runId));
        expect([journal, name, res.status, res.body.reason, res.body.changed]).toEqual(
          journal === "full" ? [journal, name, 409, "full", false] : [journal, name, 503, "journal-unavailable", false]);
      }
      expect(state()).toBe(before);
      expect(run.changes ?? []).toHaveLength(journal === "full" ? MAX_RUN_CHANGES : 0);
      // The video route refuses before the frame work starts.
      expect(video).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it("records each of those writes inside its commit when the run can take it, and leaves plain requests alone", async () => {
    const { calls } = otherWrites();
    const run = liveRun("real");
    const actions: string[] = [];
    for (const [name, call] of calls) {
      const n = run.changes?.length ?? 0;
      const res = await call(run.runId);
      // Each write records exactly one change of its own.
      expect([name, res.status < 300, run.changes!.length]).toEqual([name, true, n + 1]);
      actions.push(String((run.changes!.at(-1) as { action?: unknown }).action));
    }
    expect(actions).toEqual([
      "create_board", "update_board", "reorder_boards", "delete_board", "create_item", "update_item", "delete_item",
      "create_component", "update_component", "delete_component", "update_picks", "update_picks", "update_picks", "update_picks",
      "rename_canvas", "delete_canvas", "create_component",
    ]);
    expect(run.changes).toHaveLength(calls.length);
    // The same writes without a run header record nothing and are not refused.
    const plain = otherWrites();
    for (const [name, call] of plain.calls) {
      const res = await call(undefined as never);
      expect([name, res.status < 300]).toEqual([name, true]);
    }
  });

  it("records nothing for a board or pick write that changed no row, and still answers it", async () => {
    const { calls } = otherWrites();
    const run = liveRun("real");
    const reorderPicks = calls.find(([n]) => n === "reorder picks")![1];
    expect((await reorderPicks(run.runId)).status).toBe(200);
    expect(run.changes).toHaveLength(1);
    // The same order again changes nothing, so there is nothing for an undo to take back.
    expect((await reorderPicks(run.runId)).status).toBe(200);
    expect(run.changes).toHaveLength(1);
  });

  it("rolls a board delete back with its recorded change when the commit fails", async () => {
    const { state, calls } = otherWrites();
    const run = liveRun("real");
    const before = state(), s = store(), real = s.transaction.bind(s);
    vi.spyOn(s, "transaction").mockImplementationOnce(((fn: () => unknown) => real(() => { fn(); throw new Error("SQLITE_FULL: database or disk is full"); })) as typeof s.transaction);
    const res = await calls.find(([n]) => n === "delete board")![1](run.runId);
    expect(res.status).toBe(500);
    expect(state()).toBe(before);
    expect(run.changes ?? []).toEqual([]);
  });

  it("refuses to record a canvas removal for a run whose journal is unusable", async () => {
    const run = liveRun("null", "canvas:cv_journal");
    const res = await json(await undoRoute.POST(req("/api/agent/undo", "POST", {
      record: { action: "remove_nodes", canvasId: "cv_journal", inverse: { kind: "canvas-node-removal", version: 1, removed: ["n1"], cascaded: [], nodes: [], unparented: [], containers: [] } },
    }, run.runId)));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.recorded).toBe(false);
    expect(run.changes ?? []).toEqual([]);
  });
});
