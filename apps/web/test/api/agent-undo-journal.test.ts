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
import { ChromeStore, PickStore, getStore, readBoardRow, readBoardSaveRows, readItemRow } from "@stash/data";
import { FIXTURES } from "@stash/schema/fixtures";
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

const store = () => getStore(fixtureScope());
let seq = 0;
const uniq = (p: string) => `${p}-${++seq}`;
const newRunId = () => `r_${randomBytes(16).toString("hex")}`;
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });
const req = (path: string, method: string, body: unknown, runId: string) =>
  new Request(`${BASE}${path}`, { method, headers: { "content-type": "application/json", "x-stash-agent-run": runId }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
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
