// @vitest-environment node
// Lane 8, scenario 1: one agent run merges two boards, moves five saves, deletes a canvas node and edits the toolbar;
// the server then crashes mid-run and restarts; the recovered receipt undoes everything exactly (ids, order keys,
// parts, memberships, canvas nodes, toolbar row) or, when a person changed something since, refuses the whole undo
// with typed conflicts and writes nothing. Real runner, real MCP server (driven by a scripted fake CLI), real route
// handlers, real sync server; no model, no network, no reference library.
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { FIXTURES } from "@stash/schema/fixtures";
import type { ChatEvent, StashItem } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { post, tempStore } from "../server/helpers";
import { crashAndRestart } from "../../agent-server/run-restart-helpers";
import {
  agentIdentity, apiPortProblems, apiRouter, atHold, bounded, chatStream, hangingCli, hookBudget, idRoute, killRecorded, notGone, plainRoute, recordedProcesses,
  recordOf, runGuard, running, scriptProcesses, scriptedCli, scriptResults, SERVER_STOP_MS, SETTLE_JOBS_MS, sleep, startSyncHttpOwnPort, stashMcpBin, stopBudget,
  syntheticLibrary, toolJson, waitFor, writeScript,
  type ProcessIdentity, type ProcessRecord, type RouteEntry, type Script, type ScriptFiles, type TrackedRun,
} from "./harness";

// This file's data folder and synthetic library: made by its beforeAll (so a run that filters out every test here makes
// neither) and removed by its afterAll, or at once when setup fails part way.
let dir = "", lib = "";
// runChat refuses the claude-cli runner without USER (cloud shells leave it empty); the fake CLI ignores it.
process.env.USER ||= "lane8";

const { getIdentityStore, getStore, ReceiptStore, ChromeStore, readBoardRow, readBoardSaveRows, readItemMembershipRows, readItemRow, readItemSaveRows } = await import("@stash/data");
const { createSection, placeItem, root, setLocked, setParent, LOCAL } = await import("@stash/doc");
const { withFixtureDoc, FIXTURE_PORTS } = await import("../../../../sync/test/fixture");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { RESTART_MESSAGE, receiptIdFor, recoverInterruptedRuns } = await import("@/agent-server/recovery");
const chat = await import("@/app/api/agent/chat/route");
const undoRoute = await import("@/app/api/agent/undo/route");
const savesRoute = await import("@/app/api/saves/route");
const chromeRoute = await import("@/app/api/chrome/route");
const undoRecords: { run: string | null; record: Record<string, unknown> }[] = [];
const routes: RouteEntry[] = [
  idRoute(/^\/api\/boards\/([^/]+)\/merge$/, await import("@/app/api/boards/[id]/merge/route")),
  plainRoute(/^\/api\/saves\/batch$/, await import("@/app/api/saves/batch/route")),
  idRoute(/^\/api\/saves\/([^/]+)$/, await import("@/app/api/saves/[id]/route")),
  plainRoute(/^\/api\/saves$/, savesRoute),
  plainRoute(/^\/api\/chrome$/, chromeRoute),
  // Lane 6's remove_nodes posts its undo record here (lane 4's route); each record is kept to compare with the receipt.
  plainRoute(/^\/api\/agent\/undo$/, {
    POST: async (req: Request) => {
      const body = (await req.clone().json().catch(() => null)) as { record?: Record<string, unknown> } | null;
      if (body?.record) undoRecords.push({ run: req.headers.get("x-stash-agent-run"), record: body.record });
      return undoRoute.POST(req);
    },
  }),
  plainRoute(/^\/api\/agent\/client-command$/, await import("@/app/api/agent/client-command/route")),
  plainRoute(/^\/api\/agent\/client-ack$/, await import("@/app/api/agent/client-ack/route")),
  idRoute(/^\/api\/items\/([^/]+)$/, await import("@/app/api/items/[id]/route")),
];
const clientAck = await import("@/app/api/agent/client-ack/route");
const unknownRoutes: string[] = [];
const route = apiRouter(routes, unknownRoutes);

let srv: Awaited<ReturnType<typeof startSyncHttpOwnPort>>;
// The data folder of the current "process": the first one, then each restart's copy.
let dataDir = "";
// Every stack, the first and each restart's, serves its API on a port of its own, off the shared fixture ports, so
// every request the router cannot match is this file's own (other files' WebSocket attempts there arrive as "GET /").
const startStack = async () => {
  srv = await startSyncHttpOwnPort(dataDir, route, { resolveItem: (id: string, scope: never) => getStore(scope).getItem(id) });
  expect(apiPortProblems(srv.origin, FIXTURE_PORTS)).toEqual([]);
};
// Every agent run this file starts, so a failure at any point still ends it and its two child processes. Who those are
// is checked before any signal: this file's own CLI copy, started by this process and carrying the run's id, with the
// start time it recorded; and its MCP server, this checkout's server file, child of that CLI, with its start time.
const AGENT = (run: Parameters<ReturnType<typeof agentIdentity>>[0]) => agentIdentity(dir)(run);
const guard = runGuard(() => agentGlobals().runs.keys(), AGENT);
/** Each recorded process of a script, CLI first, as [role, what it is now]. */
const states = (files: ScriptFiles, id: ProcessIdentity) => recordedProcesses(files, id).map((p) => [p.role, p.state] as const);
/** True once a script recorded processes and every one of them is gone. */
const allGone = (files: ScriptFiles, id: ProcessIdentity) => { const p = recordedProcesses(files, id); return p.length > 0 && p.every((x) => x.state === "gone"); };
const stopServer = async () => { if (srv) await bounded("the sync server to stop", SERVER_STOP_MS, () => srv.stop()); };
const removeFixtures = () => { for (const d of [dir, lib]) if (d) rmSync(d, { recursive: true, force: true }); dir = lib = ""; };
beforeAll(async () => {
  try {
    dir = tempStore("lane8-s1");
    lib = syntheticLibrary("s1");
    dataDir = dir;
    await startStack();
  } catch (e) {
    // Nothing has run yet, so nothing can still use what was made: it all goes before the failure is reported.
    await stopServer().catch(() => undefined);
    removeFixtures();
    throw e;
  }
});
/** Runs every teardown step even when one fails, then fails with all of them. */
async function teardown(steps: (() => Promise<unknown> | unknown)[]) {
  const errors: unknown[] = [];
  for (const step of steps) { try { await step(); } catch (e) { errors.push(e); } }
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, "teardown failed");
}
// After every test, even one that timed out mid-await: agent runs, orphan-test starts and helper processes it began.
const CLEANUP = [() => guard.stop(), stopOrphanStarts, stopDecoys, stopHelpers, () => bounded("this file's agent jobs to settle", SETTLE_JOBS_MS, settleJobs)];
/**
 * The time those steps may take together, each at its own bound: the guard's stop; each orphan start's cleanup (its
 * parent's 3 s, then 5 s for its processes; at most ORPHAN_STARTS_PER_TEST are left by one test); decoys and helpers,
 * 5 s each; agent jobs. Each hook gets this explicitly, so a forced stop is never cut off by the hook timeout.
 */
const ORPHAN_STARTS_PER_TEST = 4, ORPHAN_CLEANUP_MS = 3_000 + 5_000 + 1_000;
const CLEANUP_MS = hookBudget(stopBudget(), ORPHAN_STARTS_PER_TEST * ORPHAN_CLEANUP_MS, 5_000, 5_000, SETTLE_JOBS_MS);
afterEach(() => teardown(CLEANUP), CLEANUP_MS);
afterAll(async () => {
  let failure: unknown;
  try { await teardown(CLEANUP); } catch (e) { failure = e; }
  await stopServer();
  // The fixtures go only once no process this file started can still read or write them.
  const left = [...guard.leftovers(), ...orphanLeftovers(), ...decoyLeftovers()];
  if (left.length) throw new Error(`kept ${dir}: this file's processes ${left.join(", ")} still run`);
  removeFixtures();
  if (failure) throw failure;
}, CLEANUP_MS + SERVER_STOP_MS);

const scope = () => fixtureScope();
const store = () => getStore(scope());
const AGENT_CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };

/** A browser tab: acknowledges toolbar refreshes once applied, the way the mounted bridge does. */
async function browserAck(e: Extract<ChatEvent, { type: "client_command" }>) {
  await clientAck.POST(post("/api/agent/client-ack", { commandId: e.commandId, ok: true, result: { applied: e.command.type } }));
}

interface Fixture {
  p: string; canvasId: string; scopeKey: string;
  A: string; B: string; C: string; itemIds: string[];
  moveSaveIds: string[]; nodes: { n1: string; n2: string; n3: string; section: string };
}

const image = (id: string, title: string): StashItem => ({ ...FIXTURES.image, id, title } as StashItem);
// The toolbar a person set up before the run, and the one tool the run adds.
const ZOOM = { id: "zoom", name: "Zoom", icon: "percent", placement: "rail", order: 0, builtIn: true, action: { kind: "builtin", ref: "zoom" } } as const;
const FIT = { id: "fit", name: "Fit to content", icon: "maximize-2", placement: "rail", order: 1, builtIn: true, action: { kind: "builtin", ref: "fit" } } as const;
const GRID = { id: "lane8-grid", name: "Grid", icon: "grid-3x3", placement: "rail", order: 2, action: { kind: "prompt", prompt: "Arrange the selection in a grid." } } as const;

/** Two user boards to merge, a third to move into, parts and kit memberships, a canvas section and a toolbar row. */
async function seed(p: string): Promise<Fixture> {
  const canvasId = `${p}-canvas`;
  fixtureScope(canvasId);
  const s = store();
  const imgs = Array.from({ length: 8 }, (_, i) => s.putItem(image(`${p}-img${i + 1}`, `Lane 8 ${p} image ${i + 1}`)).id);
  const prompt = s.putItem({ ...FIXTURES.prompt, id: `${p}-prompt`, title: `Lane 8 ${p} prompt` } as StashItem).id;
  const palette = s.putItem({ ...FIXTURES.palette, id: `${p}-palette`, title: `Lane 8 ${p} palette` } as StashItem).id;
  const kit = s.putItem(image(`${p}-kit`, `Lane 8 ${p} kit`)).id;
  const A = s.createBoard({ title: `${p} source A` }).id;
  const B = s.createBoard({ title: `${p} target B` }).id;
  const C = s.createBoard({ title: `${p} archive C` }).id;
  // A: two images, the prompt's text part, the whole palette, and img3, which B also holds (a merge duplicate).
  s.addSaves(A, [imgs[0]!, imgs[1]!]);
  s.addSaves(A, [prompt], "text");
  s.addSaves(A, [palette]);
  s.addSaves(A, [imgs[2]!]);
  // B: img3..img5, img7, img8 and the palette's swatches part. C: img6.
  s.addSaves(B, [imgs[2]!, imgs[3]!, imgs[4]!, imgs[6]!, imgs[7]!]);
  s.addSaves(B, [palette], "swatches");
  s.addSaves(C, [imgs[5]!]);
  s.addMembership({ kitId: kit, itemId: imgs[0]!, part: null, role: "member" });
  s.addMembership({ kitId: kit, itemId: prompt, part: "text", role: "member" });
  const moveSaveIds = s.listSaves(B).filter((x) => x.itemId !== imgs[2]).map((x) => x.id);
  expect(moveSaveIds).toHaveLength(5);

  const nodes = await withFixtureDoc(srv.sync.hocuspocus, canvasId, (d: Y.Doc) => {
    const n1 = placeItem(d, { itemId: imgs[0]!, itemKind: "image", x: 0, y: 0 }, LOCAL);
    const n2 = placeItem(d, { itemId: imgs[1]!, itemKind: "image", x: 600, y: 0 }, LOCAL);
    const n3 = placeItem(d, { itemId: imgs[2]!, itemKind: "image", x: 1400, y: 0 }, LOCAL);
    const section = createSection(d, { left: -400, top: -400, width: 1800, height: 1000, name: "Shelf" }, LOCAL);
    setParent(d, [n1, n2], section, LOCAL);
    return { n1, n2, n3, section };
  });
  // A toolbar a person set up for this canvas before the run.
  const scopeKey = `canvas:${canvasId}`;
  new ChromeStore(s).set({ version: 1, tools: [ZOOM, FIT] }, scopeKey);
  return { p, canvasId, scopeKey, A, B, C, itemIds: [...imgs, prompt, palette, kit], moveSaveIds, nodes };
}

/**
 * Every row the run can touch, exactly as stored, except the `updatedAt` stamps of boards and of the toolbar row:
 * those are bookkeeping that every write (an undo included) moves forward so clients refetch, the same rule
 * @stash/data uses when it checks a row for conflicts. They are returned separately and checked to only move forward.
 */
function storeState(f: Fixture) {
  const s = store();
  const rows = [f.A, f.B, f.C].map((id) => readBoardRow(s, id));
  const chrome = s.prepare("SELECT scope_key, config_json, updated_at FROM chrome_configs WHERE workspace_id = :workspace AND scope_key = ?")
    .all(f.scopeKey) as { scope_key: string; config_json: string; updated_at: string }[];
  return {
    boards: rows.map((b) => (b ? { ...b, updatedAt: "<stamp>" } : null)),
    boardOrder: s.listBoards().map((b) => b.id),
    saves: Object.fromEntries([f.A, f.B, f.C].map((id) => [id, readBoardSaveRows(s, id)])),
    items: f.itemIds.map((id) => readItemRow(s, id)),
    memberships: f.itemIds.flatMap((id) => readItemMembershipRows(s, id)),
    chrome: chrome.map((r) => {
      const { updatedAt: _stamp, ...config } = JSON.parse(r.config_json) as Record<string, unknown>;
      return { scopeKey: r.scope_key, config };
    }),
    stamps: { boards: rows.map((b) => b?.updatedAt ?? null), chrome: chrome.map((r) => r.updated_at) },
  };
}
type StoreState = ReturnType<typeof storeState>;
const content = ({ stamps: _s, ...rest }: StoreState) => rest;
/** Bookkeeping stamps never move backwards: each is null in both, or later-or-equal now. */
function stampsForward(was: StoreState["stamps"], now: StoreState["stamps"]) {
  for (const [a, b] of [...was.boards.map((x, i) => [x, now.boards[i]] as const), ...was.chrome.map((x, i) => [x, now.chrome[i]] as const)]) {
    if (a === null || b === null || b === undefined) { expect(b ?? null).toBe(a); continue; }
    expect(Date.parse(b)).toBeGreaterThanOrEqual(Date.parse(a));
  }
}
const canvasState = (f: Fixture) => withFixtureDoc(srv.sync.hocuspocus, f.canvasId, (d: Y.Doc) => ({
  artboards: root(d, "artboards").toJSON(), sections: root(d, "sections").toJSON(),
}));
async function state(f: Fixture) { return { store: storeState(f), canvas: await canvasState(f) }; }
/** The canvas document's state vector: each writer (Yjs client id) that wrote to it, with the clock it reached. */
const stateVector = (f: Fixture) => withFixtureDoc(srv.sync.hocuspocus, f.canvasId, (d: Y.Doc) => Y.decodeStateVector(Y.encodeStateVector(d)));

/**
 * Starts one autonomous agent run on the fixture's canvas. The guard makes the request itself, so it knows the run
 * before the request exists and when the request settles, and it learns the stream and id as they arrive: whatever
 * fails after this point, teardown can still end the run, and it keeps the run tracked until the run is over.
 */
async function startRun(f: Fixture, name: string, script: Script) {
  const { message, files } = writeScript(dir, name, script);
  process.env.STASH_CLAUDE_BIN = scriptedCli(dir);
  const { run: tracked, started } = guard.track(files, () =>
    chat.POST(post(`${srv.origin}/api/agent/chat`, { scope: { type: "canvas", canvasId: f.canvasId }, context: AGENT_CTX, message, autonomous: true })));
  const res = await started;
  expect(res.status).toBe(200);
  const stream = (tracked.stream = chatStream(res, browserAck));
  const start = await stream.first("start");
  tracked.runId = start.runId;
  return { runId: start.runId, conversationId: start.conversationId, stream, files };
}

/** Runs the four writes in one agent run and stops at the hold, with the run still live. */
async function runAgent(f: Fixture, opts: { afterHold?: () => void } = {}) {
  const run = await startRun(f, f.p, {
    calls: [
      ["merge_boards", { targetId: f.B, sourceIds: [f.A], deleteSources: true }],
      ["manage_saves", { action: "move", boardId: f.B, destinationId: f.C, saveIds: f.moveSaveIds }],
      ["remove_nodes", { nodeIds: [f.nodes.n2] }],
      ["manage_chrome", { action: "upsert_tool", canvasId: f.canvasId, tool: GRID }],
    ],
    answer: "Merged, moved, removed and added a tool.",
  });
  const { files } = run;
  await waitFor("the scripted tool calls", () => atHold(files), 60_000);
  // Both of the run's own processes are recorded and proven to be this run's while it waits at the hold.
  expect(states(files, AGENT(run))).toEqual([["cli", "ours"], ["mcp", "ours"]]);
  opts.afterHold?.();
  const results = scriptResults(files);
  expect(results.map((r) => [r.name, r.isError])).toEqual([["merge_boards", false], ["manage_saves", false], ["remove_nodes", false], ["manage_chrome", false]]);
  expect(toolJson(results[2]!.text)).toMatchObject({ removed: [f.nodes.n2], undoRecorded: true });
  return run;
}

/**
 * The web server dies with the run still live, then the host comes back: lane 3's crashAndRestart moves the server to
 * a consistent copy of its database and journals (the dead run can never finish into it), and the sync service
 * restarts on the same canvas documents. Recovery then runs the way the server's boot does.
 */
async function crashRestartRecover(run: Awaited<ReturnType<typeof runAgent>>) {
  const journal = join(dirname(process.env.STASH_DB!), "agent-run-journal", `${run.runId}.jsonl`);
  expect(existsSync(journal)).toBe(true);
  const canvasDb = join(dataDir, "canvas.db");
  const restarted = crashAndRestart(dir);
  await srv.stop();
  for (const ext of ["", "-wal", "-shm"]) if (existsSync(canvasDb + ext)) copyFileSync(canvasDb + ext, join(restarted.dir, `canvas.db${ext}`));
  dataDir = restarted.dir;
  await startStack();
  expect(agentGlobals().runs.size).toBe(0);
  const report = recoverInterruptedRuns();
  expect(report).toMatchObject({ recovered: [run.runId], failed: [] });
  // Telemetry counts the run as ended by the restart, not as an error (review of 6fa1183, W1).
  expect(getIdentityStore().db.prepare("SELECT state, reason FROM telemetry_runs WHERE id=?").get(run.runId)).toEqual({ state: "killed", reason: "server_restart" });
  // The orphaned CLI and its MCP server were stopped, so they cannot write outside the receipt.
  await waitFor("the orphaned agent to stop", () => allGone(run.files, AGENT(run)), 10_000);
  // The crashed process's run ends once its agent is gone. Whatever it does on the way out stays in the old database.
  await waitFor("the crashed run's stream to end", () => run.stream.ended || undefined, 15_000);
  // Recovery is idempotent: a second boot finds nothing to do and writes no second receipt.
  expect(recoverInterruptedRuns()).toMatchObject({ recovered: [], failed: [] });
  const receipts = new ReceiptStore(store()).listByRun(run.runId);
  expect(receipts.map((r) => r.id)).toEqual([receiptIdFor(run.runId)]);
  // The stored reply says what happened and carries the receipt, without the browser having been there.
  const reply = agentStore(scope()).listMessages(run.conversationId).filter((m) => m.role === "assistant").at(-1)!;
  expect(reply.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "receipt", receiptId: receipts[0]!.id, undoable: true, changeCount: 4 }),
    expect.objectContaining({ type: "error", message: RESTART_MESSAGE }),
  ]));
  return receipts[0]!;
}

type FullState = Awaited<ReturnType<typeof state>>;
const slots = (rows: readonly { itemId: string; part: string | null }[]) => rows.map((r) => [r.itemId, r.part]);
const pick = ({ itemId, part, note, savedAt }: { itemId: string; part: string | null; note: string | null; savedAt: string }) => ({ itemId, part, note, savedAt });
const savesStillStored = (ids: readonly string[]) =>
  ids.filter((id) => store().prepare("SELECT 1 FROM saves WHERE workspace_id=:workspace AND id=?").get(id) !== undefined);

/** Exactly what the run did, checked before any crash or undo, so the undo is proven against a known forward state. */
function expectForwardState(f: Fixture, before: FullState, after: FullState) {
  const id = (n: string) => `${f.p}-${n}`, was = before.store.saves, now = after.store.saves;
  // Merge: A is gone, with every save it held. B keeps its own img3 row first and untouched, then gains A's other four
  // saves as new rows in A's order. A's img3 duplicated B's (same item, no part) and was not added a second time.
  expect(after.store.boards).toEqual([null, before.store.boards[1], before.store.boards[2]]);
  expect(after.store.boardOrder).toEqual(before.store.boardOrder.filter((b) => b !== f.A));
  expect(after.store.boardOrder.filter((b) => [f.A, f.B, f.C].includes(b))).toEqual([f.B, f.C]);
  expect(now[f.A]).toEqual([]);
  expect(savesStillStored(was[f.A]!.map((r) => r.id))).toEqual([]);
  expect(slots(now[f.B]!)).toEqual([[id("img3"), null], [id("img1"), null], [id("img2"), null], [id("prompt"), "text"], [id("palette"), null]]);
  expect(now[f.B]![0]).toEqual(was[f.B]![0]);
  const merged = now[f.B]!.slice(1), aIds = new Set(was[f.A]!.map((r) => r.id));
  expect(merged.filter((r) => aIds.has(r.id) || r.boardId !== f.B)).toEqual([]);
  expect(merged.map((r) => r.note)).toEqual(was[f.A]!.filter((r) => r.itemId !== id("img3")).map((r) => r.note));
  // Move, not copy: the five selected saves left B (their rows exist nowhere now) and C holds one new row for each,
  // after its own img6 and in B's order, keeping each save's note and saved-at time. Swatches stay a part, not the item.
  expect(slots(now[f.C]!)).toEqual([[id("img6"), null], [id("img4"), null], [id("img5"), null], [id("img7"), null], [id("img8"), null], [id("palette"), "swatches"]]);
  expect(now[f.C]![0]).toEqual(was[f.C]![0]);
  const moved = now[f.C]!.slice(1);
  expect(moved.map(pick)).toEqual(was[f.B]!.filter((r) => f.moveSaveIds.includes(r.id)).map(pick));
  expect(moved.filter((r) => f.moveSaveIds.includes(r.id))).toEqual([]);
  expect(savesStillStored(f.moveSaveIds)).toEqual([]);
  for (const n of ["img4", "img5", "img7", "img8"]) expect(readItemSaveRows(store(), id(n)).map((r) => [r.boardId, r.part]), n).toEqual([[f.C, null]]);
  // Duplicates: no board holds an (item, part) twice; img3 is saved once in all, the palette once whole (on B) and
  // once as its swatches part (on C); each board's order keys are distinct.
  for (const b of [f.B, f.C]) {
    expect(new Set(now[b]!.map((r) => `${r.itemId}\u0000${r.part ?? ""}`)).size).toBe(now[b]!.length);
    expect(new Set(now[b]!.map((r) => r.order)).size).toBe(now[b]!.length);
  }
  expect(readItemSaveRows(store(), id("img3")).map((r) => [r.boardId, r.part])).toEqual([[f.B, null]]);
  expect(readItemSaveRows(store(), id("palette")).map((r) => [r.boardId, r.part]).sort()).toEqual([[f.B, null], [f.C, "swatches"]].sort());
  // Items and kit memberships are not the run's business: unchanged.
  expect(after.store.items).toEqual(before.store.items);
  expect(after.store.memberships).toEqual(before.store.memberships);
  // The toolbar holds the person's two tools as they were, then exactly the new Grid tool.
  expect(after.store.chrome).toEqual([{ scopeKey: f.scopeKey, config: { version: 1, tools: [ZOOM, FIT, GRID] } }]);
  // Only n2 left the canvas: n1 (still in the section), n3 and the section are exactly as they were.
  const { [f.nodes.n2]: removed, ...kept } = before.canvas.artboards as Record<string, unknown>;
  expect(removed).toMatchObject({ id: f.nodes.n2, parentId: f.nodes.section });
  expect(after.canvas.artboards).toEqual(kept);
  expect(after.canvas.sections).toEqual(before.canvas.sections);
  expect(after.canvas.artboards[f.nodes.n1]).toMatchObject({ parentId: f.nodes.section });
}

const undo = async (body: Record<string, unknown>, query = "") => {
  const res = await undoRoute.POST(post(`/api/agent/undo${query}`, body));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

describe("lane 8 S1: merge, move, delete a node, edit the toolbar, crash, restart, undo", () => {
  it("serves its API on a port of its own, so the unknown-route guard counts only this file's requests", () => {
    expect(apiPortProblems(srv.origin, FIXTURE_PORTS)).toEqual([]);
  });
  it("records all four writes on the run, recovers one receipt after a crash, and undoes it exactly once", { timeout: 120_000 }, async () => {
    const f = await seed("s1a");
    const before = await state(f), svBefore = await stateVector(f);
    const run = await runAgent(f);
    const after = await state(f), svAfter = await stateVector(f);
    expectForwardState(f, before, after);

    const receipt = await crashRestartRecover(run);
    // Nothing was lost or applied twice across the crash: the restarted server sees exactly the run's writes.
    expect(await state(f)).toEqual(after);
    expect(receipt.changes.map((c) => [c.kind ?? "legacy", c.action])).toEqual([
      ["store", "merge_boards"], ["store", "move_saves"], ["canvas", "remove_nodes"], ["legacy", "update_chrome"],
    ]);
    // The node removal took the real receipt path: lane 6's remove_nodes posted its inverse to lane 4's undo route
    // under this run, once, and the receipt recovered after the crash holds exactly that inverse.
    const records = undoRecords.filter((r) => r.run === run.runId);
    expect(records).toEqual([{ run: run.runId, record: expect.objectContaining({
      action: "remove_nodes", canvasId: f.canvasId, inverse: expect.objectContaining({ removed: [f.nodes.n2], cascaded: [] }),
    }) }]);
    // The record carries the clocks of the agent's own removal write (lane 6 writes it under a writer id used for
    // nothing else), so undo can see the canvas holds it. Proven on the canvas itself: that writer had written nothing
    // there before the run, and after it the canvas reached exactly the recorded clock under it.
    const record = records[0]!.record as { clocks?: Record<string, number>; inverse: { containers: unknown[] } };
    const clocks = Object.entries(record.clocks ?? {});
    expect(clocks).toEqual([[expect.stringMatching(/^\d+$/), expect.any(Number)]]);
    const [key, clock] = clocks[0]!, writer = Number(key);
    expect([String(writer), svBefore.has(writer), svAfter.get(writer)]).toEqual([key, false, clock]);
    expect(clock).toBeGreaterThan(0);
    // And the section n2 sat in, with the space its members took before the removal (reachBefore: n1 and n2, each
    // 256 x 320 around its point), which they take again once n2 is back, and the space n1 alone took after it (reach).
    expect(record.inverse.containers).toEqual([expect.objectContaining({
      id: f.nodes.section, map: "sections",
      reachBefore: { x0: -128, y0: -160, x1: 728, y1: 160 }, reach: { x0: -128, y0: -160, x1: 128, y1: 160 },
    })]);
    expect(receipt.changes[2]).toMatchObject({ kind: "canvas", action: "remove_nodes", canvasId: f.canvasId, nodeIds: [f.nodes.n2] });
    expect((receipt.changes[2] as unknown as { inverse: unknown }).inverse).toEqual(record.inverse);
    expect((receipt.changes[2] as unknown as { clocks: unknown }).clocks).toEqual(record.clocks);

    const preview = await undo({ runId: run.runId }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: true, conflicts: [] });
    expect(await state(f)).toEqual(after);

    const done = await undo({ runId: run.runId });
    expect(done.status).toBe(200);
    // The canvas holds the removal's clocks, so n2 is restored and nothing is reported as never applied.
    expect(done.body).toMatchObject({ ok: true, undone: true, canvas: { canvasId: f.canvasId, restored: [f.nodes.n2], notApplied: [] } });
    const restored = await state(f);
    expect({ ...restored, store: content(restored.store) }).toEqual({ ...before, store: content(before.store) });
    stampsForward(before.store.stamps, restored.store.stamps);

    // A repeat undo, by receipt or by run, changes nothing.
    const again = await undo({ receiptId: receipt.id });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ undone: false, alreadyUndone: true });
    expect((await undo({ runId: run.runId })).status).toBe(404);
    expect(await state(f)).toEqual(restored);
    expect(unknownRoutes).toEqual([]);
  });

  it("refuses the whole undo while a person's later edits conflict, writing nothing anywhere", { timeout: 120_000 }, async () => {
    const f = await seed("s1b");
    const before = await state(f);
    const run = await runAgent(f);
    expectForwardState(f, before, await state(f));
    const receipt = await crashRestartRecover(run);

    // 1. Canvas only: a person locks the section n2 sat in. The data half must not run either.
    await withFixtureDoc(srv.sync.hocuspocus, f.canvasId, (d: Y.Doc) => setLocked(d, [f.nodes.section], true, LOCAL));
    const locked = await state(f);
    const r1 = await undo({ receiptId: receipt!.id });
    expect(r1.status).toBe(409);
    expect(r1.body).toMatchObject({ ok: false, undone: false });
    expect(r1.body.conflicts).toEqual([expect.objectContaining({ entity: "canvas_node", id: f.nodes.n2, code: "changed", message: expect.stringMatching(/^parent-locked:/) })]);
    expect(await state(f)).toEqual(locked);
    expect(new ReceiptStore(store()).get(receipt!.id)!.undoneAt).toBeNull();

    // Unlocking clears the conflict: the dry run says the receipt is undoable again, still without writing.
    await withFixtureDoc(srv.sync.hocuspocus, f.canvasId, (d: Y.Doc) => setLocked(d, [f.nodes.section], false, LOCAL));
    const unlocked = await state(f);
    expect((await undo({ receiptId: receipt!.id }, "?preview=1")).body).toMatchObject({ preview: true, undoable: true });
    expect(await state(f)).toEqual(unlocked);

    // 2. Store and toolbar: a person removes one moved save from C and edits the toolbar themselves.
    const cMoved = store().listSaves(f.C).filter((s) => s.itemId !== `${f.p}-img6`);
    expect(cMoved).toHaveLength(5);
    const del = await savesRoute.DELETE(new Request(`${srv.origin}/api/saves`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ saveIds: [cMoved[0]!.id] }) }));
    expect(del.status).toBe(200);
    const put = await chromeRoute.PUT(new Request(`${srv.origin}/api/chrome`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: f.scopeKey, config: { version: 1, tools: [ZOOM] } }) }));
    expect(put.status).toBe(200);
    const edited = await state(f);
    const r2 = await undo({ receiptId: receipt!.id });
    expect(r2.status).toBe(409);
    const conflicts = r2.body.conflicts as { entity: string; id: string; code: string }[];
    expect(conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ entity: "save", id: cMoved[0]!.id, code: "missing" }),
    ]));
    expect(conflicts.some((c) => c.id.includes(f.scopeKey) && c.code === "changed")).toBe(true);
    // Nothing moved back, no board came back, n2 stayed off the canvas, the person's toolbar stayed.
    expect(await state(f)).toEqual(edited);
    expect(new ReceiptStore(store()).get(receipt!.id)!.undoneAt).toBeNull();
  });

  it("ends only this file's own agent processes when a test fails early, and a held CLI never outlives its run", { timeout: 90_000 }, async () => {
    // A process this file started that is not an agent run: no cleanup below may touch it.
    const bystander = helper(idle());
    try {
      // 1. An assertion fails while the run waits at its hold, with its CLI and MCP server live and its writes recorded.
      const f = await seed("s1c");
      await expect(runAgent(f, { afterHold: () => { throw new Error("simulated early failure"); } })).rejects.toThrow("simulated early failure");
      expect(guard.live).toHaveLength(1);
      const failed = guard.live[0] as TrackedRun;
      expect(states(failed.files, AGENT(failed))).toEqual([["cli", "ours"], ["mcp", "ours"]]);
      expect(agentGlobals().runs.has(failed.runId!)).toBe(true);
      expect(failed.stream!.ended).toBe(false);
      // The teardown every test here gets ends that run inside its grace period (stop() throws when it had to force
      // anything), and only then may fixtures go: they are all still there.
      await guard.stop(10_000);
      expect(states(failed.files, AGENT(failed))).toEqual([["cli", "gone"], ["mcp", "gone"]]);
      expect(agentGlobals().runs.has(failed.runId!)).toBe(false);
      expect(failed.stream!.ended).toBe(true);
      expect([guard.live, guard.leftovers()]).toEqual([[], []]);
      expect(existsSync(failed.files.script)).toBe(true);
      expect(intact(bystander)).toBe(true);

      // 2. A hold nobody releases ends by itself: the CLI reports an error, stops its MCP server and exits.
      const lone = await startRun(f, "s1c-unreleased", { calls: [], holdMs: 1_000 });
      await waitFor("the CLI to give up on its hold", () => existsSync(`${lone.files.hold}.timeout`), 15_000);
      await waitFor("the unreleased run's stream to end", () => lone.stream.ended || undefined, 15_000);
      expect(states(lone.files, AGENT(lone)).map(([role]) => role)).toEqual(["cli", "mcp"]);
      await waitFor("the unreleased run's processes to exit", () => allGone(lone.files, AGENT(lone)), 5_000);
      expect(agentGlobals().runs.has(lone.runId)).toBe(false);
      expect(lone.stream.events.at(-1)).toMatchObject({ type: "error" });
      expect(intact(bystander)).toBe(true);
    } finally {
      bystander.kill("SIGKILL");
    }
  });

  it("never leaves an orphan test's parent or a partly started CLI behind: orphaned, early exit, stuck start", { timeout: 90_000 }, async () => {
    await orphanScenario(async (start, bystander) => {
      // 1. A CLI whose parent dies (a crashed server) notices it was re-parented, stops its MCP server and exits, while
      //    it still waits on that server. The stand-in server never answers, so only the CLI's parent check can end it.
      const orphan = start("s1d-orphan");
      expect(await orphan.exited).toEqual({ code: ORPHANED, signal: null });
      expect(states(orphan.files, orphan.identity).map(([role]) => role)).toEqual(["cli", "mcp"]);
      await waitFor("the orphaned CLI and its server to exit", () => allGone(orphan.files, orphan.identity), 5_000);

      // 2. Early exit: the CLI records itself, cannot start its MCP server and exits before recording a second process.
      //    The parent sees its child exit and ends at once, instead of polling for a record that will never come.
      const early = start("s1d-early-exit", { serverCommand: join(dir, "lane8-no-such-server") });
      expect(await early.exited).toEqual({ code: CHILD_EXITED, signal: null });
      expect(states(early.files, early.identity)).toEqual([["cli", "gone"]]);
      expect(existsSync(early.files.script)).toBe(true);

      // 3. Stuck start, ended by teardown: a stand-in CLI records itself and hangs, and the parent's deadline is far
      //    away. The cleanup a failing test runs asks the parent to stop; it stops the process group it started.
      const stuck = start("s1d-stuck", { cli: hangingCli(dir), deadlineMs: 60_000 });
      await waitFor("the stuck CLI's record", () => scriptProcesses(stuck.files).cli, 15_000);
      expect(states(stuck.files, stuck.identity)).toEqual([["cli", "ours"]]);
      expect(stuck.parent.exitCode).toBeNull();
      await stuck.cleanup();
      expect([stuck.parent.exitCode, stuck.parent.signalCode]).toEqual([STOPPED, null]);
      expect(states(stuck.files, stuck.identity)).toEqual([["cli", "gone"]]);

      // 4. Stuck start, ended by the parent's own deadline: nothing polls forever, even with no teardown at all.
      const late = start("s1d-deadline", { cli: hangingCli(dir), deadlineMs: 3_000 });
      expect(await late.exited).toEqual({ code: STOPPED, signal: null });
      expect(states(late.files, late.identity).map(([role]) => role)).toEqual(["cli"]);
      await waitFor("the stuck CLI to be stopped by its parent", () => allGone(late.files, late.identity), 5_000);

      // The teardown of every start finds nothing left, and never touched the bystander.
      for (const o of [orphan, early, stuck, late]) await o.cleanup();
      expect(intact(bystander)).toBe(true);
    });
  });

  it("its idle helpers end by themselves: at their bound, and as soon as their parent is gone", { timeout: 30_000 }, async () => {
    // 1. The bound: a helper given 300 ms stays alive until then and exits by itself soon after, code 0, and nothing
    //    signals it. Its timer starts only once it runs, after the spawn call, so it cannot end before 300 ms from there.
    const bounded = helper(idle(300));
    expectLifetime(await lifetimeOf(bounded), { code: 0, signal: null, atLeastMs: 300 });
    // 2. The parent: a stand-in for a worker that dies (this test's own child) starts a helper with a 60 s bound, gives
    //    it its own output, says the helper's pid and exits at once. That output closes only once the helper has exited
    //    too, so its close proves the helper ended by itself, long before its bound, with no signal from anyone.
    const worker = spawn(process.execPath, ["-e", DYING_WORKER, IDLE_PROGRAM, "60000"], { stdio: ["ignore", "pipe", "ignore"] });
    let said = "";
    worker.stdout!.on("data", (d: Buffer) => { said += d.toString("utf8"); });
    const closed = new Promise<number>((r) => worker.once("close", () => r(Date.now())));
    const exited = new Promise<number>((r) => worker.once("exit", () => r(Date.now())));
    const [workerGone, helperGone] = await Promise.all([exited, Promise.race([closed, sleep(10_000).then(() => Number.NaN)])]);
    expect(Number(said.trim())).toBeGreaterThan(0);
    expect(helperGone - workerGone).toBeLessThan(5_000);
    // 3. The stand-in CLI of the stuck-start case hangs only up to its bound (its script's holdMs), then exits by itself.
    const { message, files } = writeScript(dir, "s1f-hang-bound", { calls: [], holdMs: 300 });
    const hung = helper([hangingCli(dir)], message);
    expectLifetime(await lifetimeOf(hung), { code: 0, signal: null, atLeastMs: 300 });
    expect(recordedProcesses(files, AGENT({ files })).map((p) => [p.role, p.state])).toEqual([["cli", "gone"]]);
  });

  it("a scripted CLI whose parent dies while it starts up exits at once, and no stage of it outlives its lifetime", { timeout: 30_000 }, async () => {
    // 1. The parent dies before the CLI's module runs: a preload holds the CLI for 400 ms while its parent hands it the
    //    script, writes its pid and exits. By then the CLI belongs to another process, which must not pass for its
    //    parent. Its stand-in server never answers (and ends itself after 3.2 s), so only the parent check can end it.
    const late = writeScript(dir, "s1g-late-parent", { calls: [], holdMs: 100 });
    const lateToken = `lane8-late-mcp:${late.files.script}`;
    const launcher = spawn(process.execPath, ["-e", LATE_PARENT, scriptedCli(dir), neverAnswers(lateToken, 3_200), late.message, PRELOAD_400_MS],
      { stdio: ["ignore", "pipe", "ignore"] });
    own(launcher);
    let said = "";
    launcher.stdout!.on("data", (d: Buffer) => { said += d.toString("utf8"); });
    const closed = new Promise<number>((r) => launcher.stdout!.once("close", () => r(Date.now())));
    const parentGone = await new Promise<number>((r) => launcher.once("exit", () => r(Date.now())));
    // The pipe closes once the CLI, which holds its other end, has exited too.
    const cliGone = await Promise.race([closed, sleep(10_000).then(() => Number.NaN)]);
    const latePid = Number(said.trim());
    expect(latePid).toBeGreaterThan(0);
    expect(cliGone - parentGone).toBeLessThan(2_500);
    // The OS closes a process's files before it finishes ending it, so the pid may still answer for a moment here.
    await waitFor("the late CLI to be gone", () => !running(latePid), 1_000);
    // It stopped at its first check, before it read the script: it recorded nothing and started no server.
    expect(existsSync(late.files.pids)).toBe(false);

    // 2. The lifetime: with its parent (this process) alive and a server that never answers its initialize, the CLI
    //    lives until the end of the lifetime it is given, counted from its own start, then stops its server and exits.
    const slow = writeScript(dir, "s1g-lifetime", { calls: [] });
    const slowToken = `lane8-lifetime-mcp:${slow.files.script}`;
    const cli = helper([scriptedCli(dir), "--mcp-config", neverAnswers(slowToken, 10_000)], slow.message, { LANE8_LIFETIME_MS: "1500" });
    const identity: ProcessIdentity = { cli: { file: scriptedCli(dir), marker: slowToken, parent: process.pid }, mcp: { file: slowToken, parent: "cli" } };
    decoys.push({ files: slow.files, identity });
    expectLifetime(await lifetimeOf(cli), { code: 7, signal: null, atLeastMs: 1_500 });
    expect(recordedProcesses(slow.files, identity).map((p) => p.role)).toEqual(["cli", "mcp"]);
    await waitFor("the CLI's never-answering server to be stopped with it", () => allGone(slow.files, identity), 5_000);
  });

  it("signals a recorded process only while it is proven the same one: a reused pid with matching names is never touched", { timeout: 60_000 }, async () => {
    // Every process here is this test's own: helpers, and a decoy run whose CLI (this file's CLI file, started by this
    // process, carrying a run id) and stand-in server (its arguments hold this checkout's MCP server file, its parent is
    // that CLI) match an agent run of this file by every name. No other process on the machine is read or signalled.
    const bystander = helper([...idle(), scriptedCli(dir), stashMcpBin()]);
    // The process a record was first taken from: it ran, was recorded, and exited before the decoy run started.
    const previous = helper(idle());
    const earlier = recordOf(previous.pid!);
    expect(earlier.start).not.toBeNull();
    previous.kill("SIGKILL");
    await waitFor("the earlier process to exit", () => !alive(previous));
    // Start times have a resolution (a clock tick on Linux, one second on macOS): let it pass, so later ones differ.
    await sleep(process.platform === "linux" ? 50 : 1_100);
    const decoy = decoyRun("s1e-decoy", DECOY_RUN);
    // It records both processes, gets through start-up and waits at its hold, where nothing below releases it.
    await waitFor("the decoy run to wait at its hold", () => decoy.held(), 15_000);
    const { cli, mcp } = scriptProcesses(decoy.files) as Required<ReturnType<typeof scriptProcesses>>;
    const id = AGENT({ runId: DECOY_RUN });
    expect(states(decoy.files, id)).toEqual([["cli", "ours"], ["mcp", "ours"]]);
    expect(cli.run).toBe(DECOY_RUN);
    expect([cli.start, mcp.start]).not.toContain(earlier.start);
    /** A records file as a CLI could have written it. */
    const records = (name: string, recorded: { cli: ProcessRecord; mcp: ProcessRecord }) => {
      const { files } = writeScript(dir, name, { calls: [] });
      writeFileSync(files.pids, JSON.stringify(recorded));
      return files;
    };

    // 1. Reused pids: the records name the decoy's pids with the start time of the process first recorded. What runs at
    //    those pids now matches every file, run id and parent, yet it is a new process: gone, so never signalled.
    const reused = records("s1e-reused", { cli: { pid: cli.pid, start: earlier.start, run: DECOY_RUN }, mcp: { pid: mcp.pid, start: earlier.start } });
    expect(states(reused, id)).toEqual([["cli", "gone"], ["mcp", "gone"]]);
    expect(killRecorded(reused, id)).toEqual({ killed: [], unproven: [] });
    const g1 = runGuard(() => [], AGENT);
    // The decoy run started before any guard knew it: its start has settled already.
    g1.track(reused, () => undefined).run.runId = DECOY_RUN;
    await g1.stop(300);
    expect(g1.leftovers()).toEqual([]);

    // 2. No start time recorded (it could not be read): never signalled and never counted as gone, so teardown fails.
    const blind = records("s1e-blind", { cli: { pid: cli.pid, start: null, run: DECOY_RUN }, mcp: { pid: mcp.pid, start: null } });
    expect(states(blind, id)).toEqual([["cli", "unknown"], ["mcp", "unknown"]]);
    expect(killRecorded(blind, id)).toEqual({ killed: [], unproven: [mcp.pid, cli.pid] });
    const g2 = runGuard(() => [], AGENT);
    g2.track(blind, () => undefined).run.runId = DECOY_RUN;
    await expect(g2.stop(300)).rejects.toThrow(`did not signal ${mcp.pid}, ${cli.pid}: identity not proven`);
    expect(g2.leftovers()).toEqual([cli.pid, mcp.pid]);

    // 3. The right start times, but another run's id, no run id at all, or a server whose parent is not the recorded
    //    CLI: not proven, so not signalled. Before a run's start event, the run id its CLI recorded stands in.
    expect(states(decoy.files, AGENT({ runId: "lane8-another-run" }))).toEqual([["cli", "unknown"], ["mcp", "unknown"]]);
    expect(states(records("s1e-no-run", { cli: { ...cli, run: null }, mcp }), AGENT({}))).toEqual([["cli", "unknown"], ["mcp", "unknown"]]);
    expect(states(records("s1e-stranger", { cli, mcp: recordOf(bystander.pid!) }), id)).toEqual([["cli", "ours"], ["mcp", "unknown"]]);
    expect(states(decoy.files, AGENT({ files: decoy.files }))).toEqual([["cli", "ours"], ["mcp", "ours"]]);
    // All along, the decoy run and the bystander ran untouched.
    expect(states(decoy.files, id)).toEqual([["cli", "ours"], ["mcp", "ours"]]);
    expect(intact(decoy.child)).toBe(true);
    expect(intact(bystander)).toBe(true);

    // 4. The true records: forced teardown signals exactly these two, the server first, and still fails the run. The
    //    CLI waits at its hold on its own timers, so it is still there, proven, when its turn comes after the server's.
    const g3 = runGuard(() => [], AGENT);
    g3.track(decoy.files, () => undefined).run.runId = DECOY_RUN;
    const forced = await g3.stop(300).then(() => "", (e: Error) => e.message);
    expect(forced).toContain(`sent SIGKILL to its own ${mcp.pid}, ${cli.pid}`);
    expect(forced).not.toContain("not proven");
    expect(states(decoy.files, id)).toEqual([["cli", "gone"], ["mcp", "gone"]]);
    expect(await waitFor("the decoy CLI to exit", () => decoy.child.signalCode ?? undefined)).toBe("SIGKILL");
    expect(g3.leftovers()).toEqual([]);
    expect(intact(bystander)).toBe(true);
  });
});

/**
 * Starts a CLI detached, the way the runner does, naming itself as the CLI's parent, then exits with ORPHANED once the CLI has recorded its MCP server
 * (the CLI is then an orphan), with CHILD_EXITED as soon as the CLI exits, or with STOPPED at its deadline or on
 * SIGTERM, after it has stopped the CLI's process group itself. So it never outlives a start that went wrong. It signals
 * that group only through its own handle on the CLI, while that CLI has not exited: the group's id cannot be reused then.
 */
const ORPHANED = 0, CHILD_EXITED = 3, STOPPED = 4;
const ORPHAN_PARENT = [
  'const { spawn } = require("node:child_process"), { readFileSync } = require("node:fs");',
  "const [cli, config, message, pidsFile, deadlineMs] = process.argv.slice(1);",
  'const env = { ...process.env, LANE8_PARENT_PID: String(process.pid) };',
  'const c = spawn(process.execPath, [cli, "--mcp-config", config], { detached: true, stdio: ["pipe", "ignore", "ignore"], env });',
  'c.stdin.on("error", () => {}); c.stdin.end(message); c.unref();',
  `c.on("error", () => process.exit(${CHILD_EXITED})); c.on("exit", () => process.exit(${CHILD_EXITED}));`,
  `const stop = () => { if (c.exitCode === null && c.signalCode === null) { try { process.kill(-c.pid, "SIGKILL"); } catch {} } process.exit(${STOPPED}); };`,
  'process.on("SIGTERM", stop); setTimeout(stop, Number(deadlineMs));',
  `setInterval(() => { try { if (JSON.parse(readFileSync(pidsFile, "utf8")).mcp) process.exit(${ORPHANED}); } catch {} }, 20);`,
].join("\n");
/**
 * A parent that dies while its CLI is still starting: it starts the CLI detached, naming itself as the CLI's parent,
 * behind a preload; hands it the script and its own stdout (so that pipe closes only once the CLI has exited too);
 * writes the CLI's pid once the script is flushed; and exits at once, before the CLI's module has run.
 */
const LATE_PARENT = [
  'const { spawn } = require("node:child_process");',
  "const [cli, config, message, preload] = process.argv.slice(1);",
  "const env = { ...process.env, LANE8_PARENT_PID: String(process.pid) };",
  'const c = spawn(process.execPath, ["--import", preload, cli, "--mcp-config", config], { detached: true, stdio: ["pipe", "inherit", "ignore"], env });',
  'c.stdin.on("error", () => {}); c.stdin.end(message, () => process.stdout.write(c.pid + "\\n", () => process.exit(0)));',
].join("\n");
/** A preload that blocks the process for 400 ms before its main module runs (start-up that takes a while). */
const PRELOAD_400_MS = `data:text/javascript,${encodeURIComponent("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);")}`;
/** An --mcp-config whose stand-in server reads and never answers, carries `token` and ends itself after `ms`. */
const neverAnswers = (token: string, ms: number) =>
  JSON.stringify({ mcpServers: { stash: { command: process.execPath, args: ["-e", `process.stdin.resume(); setTimeout(() => process.exit(0), ${ms});`, token], env: {} } } });
interface OrphanStart {
  parent: ChildProcess; files: ScriptFiles;
  /** Who its CLI and server must be before its cleanup may signal them. */
  identity: ProcessIdentity;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Stops whatever of this start still runs, proving each process its own first, and fails if anything is left. */
  cleanup(): Promise<void>;
}
function startOrphan(name: string, opts: { cli?: string; serverCommand?: string; deadlineMs?: number } = {}): OrphanStart {
  const { message, files } = writeScript(dir, name, { calls: [] });
  // A text only this start carries: the stand-in server's own argument, and so part of the CLI's --mcp-config argument.
  const token = `lane8-orphan-mcp:${files.script}`, cli = opts.cli ?? scriptedCli(dir);
  const server = opts.serverCommand ? { command: opts.serverCommand, args: [token] } : { command: process.execPath, args: ["-e", "process.stdin.resume()", token] };
  const config = JSON.stringify({ mcpServers: { stash: { ...server, env: {} } } });
  // Its CLI runs the given file and carries the token (its parent is not checked: that is the orphan parent only until
  // it exits); its server runs the token and is the child of that proven CLI.
  const identity: ProcessIdentity = { cli: { file: cli, marker: token }, mcp: { file: token, parent: "cli" } };
  const parent = spawn(process.execPath, ["-e", ORPHAN_PARENT, cli, config, message, files.pids, String(opts.deadlineMs ?? 15_000)], { stdio: "ignore" });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => parent.once("exit", (code, signal) => r({ code, signal })));
  const live = () => parent.exitCode === null && parent.signalCode === null;
  const start: OrphanStart = {
    parent, files, identity, exited,
    async cleanup() {
      // The parent is this test's own child, held by its handle: asked first, so it stops the CLI group it started.
      if (live()) parent.kill("SIGTERM");
      try { await waitFor("the orphan test's parent to exit", () => !live(), 3_000); } catch { if (live()) parent.kill("SIGKILL"); }
      // Then whatever its CLI recorded, one process or two, each only while it is proven to be this start's own.
      const { unproven } = killRecorded(files, identity);
      try {
        await waitFor(`${name}: its parent and recorded processes to be gone`, () => !live() && notGone(files, identity).length === 0, 5_000);
      } catch (e) {
        throw unproven.length ? new Error(`${name}: did not signal ${unproven.join(", ")}: identity not proven`, { cause: e }) : e;
      }
    },
  };
  orphanStarts.add(start);
  return start;
}
/** Every orphan-test start of this file, so teardown reaches them even when a test timed out while awaiting one. */
const orphanStarts = new Set<OrphanStart>();
async function stopOrphanStarts() {
  const errors: unknown[] = [];
  for (const o of orphanStarts) { try { await o.cleanup(); orphanStarts.delete(o); } catch (e) { errors.push(e); } }
  if (errors.length) throw errors[0];
}
/** Parents of orphan-test starts whose handle is live, and their recorded processes not proven gone. */
const orphanLeftovers = () => [...orphanStarts].flatMap((o) => [...(alive(o.parent) ? [o.parent.pid!] : []), ...notGone(o.files, o.identity)]);

/** The run id of the reuse test's decoy run: no route ever sees it; only its CLI's arguments carry it. */
const DECOY_RUN = "lane8-decoy-run";
/** Records of the decoy runs this file started, so teardown ends them and fixtures stay while any is not proven gone. */
const decoys: { files: ScriptFiles; identity: ProcessIdentity }[] = [];
/** A stand-in MCP server: it answers each request (the CLI's initialize and tools/list) with no tools, nothing else. */
const STAND_IN_SERVER = 'require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => { let m; try { m = JSON.parse(l); } catch { return; } ' +
  'if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [] } }) + "\\n"); });';
/**
 * A decoy agent run this file starts itself: this file's scripted CLI as this process's child, with `runId` in its
 * --mcp-config and a stand-in server whose arguments hold this checkout's MCP server file. The CLI gets through start-up
 * and then waits at a hold that no teardown knows, so it behaves like a run that ignores its release: it stays alive on
 * its own timers, whatever happens to its server, until a signal (or its 50 s hold bound) ends it.
 */
function decoyRun(name: string, runId: string) {
  const { message, files } = writeScript(dir, name, { calls: [], holdMs: 50_000 });
  const hold = join(dirname(files.hold), `${name}.private-hold`);
  writeFileSync(files.script, JSON.stringify({ ...JSON.parse(readFileSync(files.script, "utf8")), hold }));
  const server = { type: "stdio", command: process.execPath, args: ["-e", STAND_IN_SERVER, stashMcpBin()], env: { STASH_AGENT_RUN: runId } };
  const child = helper([scriptedCli(dir), "--mcp-config", JSON.stringify({ mcpServers: { stash: server } })], message);
  decoys.push({ files, identity: AGENT({ runId }) });
  return { files, child, held: () => existsSync(`${hold}.at`) };
}
const decoyLeftovers = () => decoys.flatMap((d) => notGone(d.files, d.identity));
async function stopDecoys() {
  for (const d of decoys) killRecorded(d.files, d.identity);
  await waitFor("this file's decoy runs to be gone", () => decoyLeftovers().length === 0, 5_000);
}

/** The longest an idle helper may live: longer than any test here that uses one (the longest timeout is 120 s). */
const HELPER_LIFETIME_MS = 150_000;
/**
 * The program of an idle helper (a bystander, or the reuse test's earlier process), run as `node -e IDLE_PROGRAM <ms>
 * <parent pid> [...]`. It does nothing, and it ends itself at the latest after <ms>, or as soon as its parent is not the
 * process that started it (checked at once and then every 100 ms: the parent may be gone before the helper runs). So it
 * needs no teardown to end: a worker that dies, or a teardown that never runs, leaves none behind.
 */
const IDLE_PROGRAM = [
  "const [ms, parent] = process.argv.slice(1, 3).map(Number), orphaned = () => process.ppid !== parent;",
  "if (orphaned()) process.exit(0);",
  "setTimeout(() => process.exit(0), ms);",
  "setInterval(() => { if (orphaned()) process.exit(0); }, 100);",
].join("\n");
/** The arguments of an idle helper this process starts: it lives at most `ms`, and only while this process does. */
const idle = (ms = HELPER_LIFETIME_MS): string[] => ["-e", IDLE_PROGRAM, String(ms), String(process.pid)];
/** A worker that dies: it starts the idle program with the bound it is given, hands it its output, says its pid and exits. */
const DYING_WORKER = 'const c = require("node:child_process").spawn(process.execPath, ["-e", process.argv[1], process.argv[2], String(process.pid)], ' +
  '{ stdio: ["ignore", "inherit", "ignore"] }); process.stdout.write(c.pid + "\\n", () => process.exit(0));';
/** A plain helper process this file starts and owns by its handle (given `input` on stdin); teardown stops any left. */
const helpers = new Set<ChildProcess>();
function helper(args: string[], input?: string, env?: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"], ...(env ? { env: { ...process.env, ...env } } : {}) });
  if (input !== undefined) { child.stdin!.on("error", () => {}); child.stdin!.end(input); }
  return own(child);
}
/** Makes `child` one of this file's helpers: teardown stops it if it still runs. */
function own(child: ChildProcess): ChildProcess {
  helpers.add(child);
  child.once("exit", () => helpers.delete(child));
  return child;
}
/** How a child of this process ended, and how long after this call (made right after its spawn) it did. */
function lifetimeOf(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null; ms: number }> {
  const from = Date.now();
  return new Promise((r) => child.once("exit", (code, signal) => r({ code, signal, ms: Date.now() - from })));
}
/** How late past its own deadline a process may exit and still count as ending by itself (a slow runner's start-up). */
const EXIT_TOLERANCE_MS = 4_000;
/** It ended as expected, not before `atLeastMs` (it stayed alive until its deadline) and not long after it. */
function expectLifetime(got: { code: number | null; signal: NodeJS.Signals | null; ms: number }, want: { code: number; signal: null; atLeastMs: number }) {
  expect([got.code, got.signal]).toEqual([want.code, want.signal]);
  expect(got.ms).toBeGreaterThanOrEqual(want.atLeastMs);
  expect(got.ms).toBeLessThan(want.atLeastMs + EXIT_TOLERANCE_MS);
}
/** A child of this process has not exited, by its own handle. */
const alive = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;
/** A child of this process still runs untouched: its handle has seen no exit and its pid (still its own) runs. */
const intact = (c: ChildProcess) => alive(c) && running(c.pid!);
async function stopHelpers() {
  for (const child of helpers) child.kill("SIGKILL");
  await waitFor("this file's helper processes to exit", () => helpers.size === 0, 5_000);
}

/**
 * Runs `body` with a bystander process the test owns and the orphan starts it makes. Whatever `body` does or throws,
 * every start is cleaned up before this returns, and it fails if a cleanup failed or the bystander was touched.
 */
async function orphanScenario(body: (start: typeof startOrphan, bystander: ChildProcess) => Promise<void>) {
  const bystander = helper(idle());
  const started: OrphanStart[] = [];
  let failure: unknown = null;
  try {
    await body((name, opts) => { const o = startOrphan(name, opts); started.push(o); return o; }, bystander);
  } catch (e) { failure = e; }
  const problems: unknown[] = [];
  for (const o of started) { try { await o.cleanup(); } catch (e) { problems.push(e); } }
  const untouched = intact(bystander);
  bystander.kill("SIGKILL");
  if (failure && problems.length) throw new AggregateError([failure, ...problems], "the orphan test failed and so did its cleanup");
  if (failure) throw failure;
  if (problems.length) throw problems[0];
  if (!untouched) throw new Error("an orphan cleanup stopped the bystander process");
}
