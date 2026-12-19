// @vitest-environment node
// Lane 8, scenario 1: one agent run merges two boards, moves five saves, deletes a canvas node and edits the toolbar;
// the server then crashes mid-run and restarts; the recovered receipt undoes everything exactly (ids, order keys,
// parts, memberships, canvas nodes, toolbar row) or, when a person changed something since, refuses the whole undo
// with typed conflicts and writes nothing. Real runner, real MCP server (driven by a scripted fake CLI), real route
// handlers, real sync server; no model, no network, no reference library.
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { FIXTURES } from "@stash/schema/fixtures";
import type { ChatEvent, StashItem } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { alive, post, startSyncHttp, tempStore } from "../server/helpers";
import { crashAndRestart } from "../../agent-server/run-restart-helpers";
import {
  apiRouter, atHold, chatStream, scriptPids, scriptedCli, scriptResults, syntheticLibrary, toolJson, waitFor, writeScript,
  type RouteEntry,
} from "./harness";

const dir = tempStore("lane8-s1");
const lib = syntheticLibrary("s1");
// runChat refuses the claude-cli runner without USER (cloud shells leave it empty); the fake CLI ignores it.
process.env.USER ||= "lane8";

const { getStore, ReceiptStore, ChromeStore, readBoardRow, readBoardSaveRows, readItemMembershipRows, readItemRow } = await import("@stash/data");
const { createSection, placeItem, root, setLocked, setParent, LOCAL } = await import("@stash/doc");
const { withFixtureDoc } = await import("../../../../sync/test/fixture");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { RESTART_MESSAGE, receiptIdFor, recoverInterruptedRuns } = await import("@/agent-server/recovery");
const chat = await import("@/app/api/agent/chat/route");
const undoRoute = await import("@/app/api/agent/undo/route");
const routes: RouteEntry[] = [
  { pattern: /^\/api\/boards\/([^/]+)\/merge$/, params: ["id"], mod: await import("@/app/api/boards/[id]/merge/route") },
  { pattern: /^\/api\/saves\/batch$/, mod: await import("@/app/api/saves/batch/route") },
  { pattern: /^\/api\/saves\/([^/]+)$/, params: ["id"], mod: await import("@/app/api/saves/[id]/route") },
  { pattern: /^\/api\/saves$/, mod: await import("@/app/api/saves/route") },
  { pattern: /^\/api\/chrome$/, mod: await import("@/app/api/chrome/route") },
  { pattern: /^\/api\/agent\/undo$/, mod: undoRoute },
  { pattern: /^\/api\/agent\/client-command$/, mod: await import("@/app/api/agent/client-command/route") },
  { pattern: /^\/api\/agent\/client-ack$/, mod: await import("@/app/api/agent/client-ack/route") },
  { pattern: /^\/api\/items\/([^/]+)$/, params: ["id"], mod: await import("@/app/api/items/[id]/route") },
];
const clientAck = await import("@/app/api/agent/client-ack/route");
const unknownRoutes: string[] = [];
const route = apiRouter(routes, unknownRoutes);

let srv: Awaited<ReturnType<typeof startSyncHttp>>;
// The data folder of the current "process": the first one, then each restart's copy.
let dataDir = dir;
const startStack = async () => {
  srv = await startSyncHttp(dataDir, route, { resolveItem: (id: string, scope: never) => getStore(scope).getItem(id) });
};
beforeAll(startStack, 65_000);
afterEach(async () => {
  await waitFor("agent runs to end", () => agentGlobals().runs.size === 0, 15_000).catch(() => undefined);
  await settleJobs();
});
afterAll(async () => {
  await settleJobs();
  await srv?.stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(lib, { recursive: true, force: true });
});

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
  new ChromeStore(s).set({ version: 1, tools: [
    { id: "zoom", name: "Zoom", icon: "percent", placement: "rail", order: 0, builtIn: true, action: { kind: "builtin", ref: "zoom" } },
    { id: "fit", name: "Fit to content", icon: "maximize-2", placement: "rail", order: 1, builtIn: true, action: { kind: "builtin", ref: "fit" } },
  ] }, scopeKey);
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

/** Runs the four writes in one agent run and stops at the hold, with the run still live. */
async function runAgent(f: Fixture) {
  const { message, files } = writeScript(dir, f.p, {
    calls: [
      ["merge_boards", { targetId: f.B, sourceIds: [f.A], deleteSources: true }],
      ["manage_saves", { action: "move", boardId: f.B, destinationId: f.C, saveIds: f.moveSaveIds }],
      ["remove_nodes", { nodeIds: [f.nodes.n2] }],
      ["manage_chrome", { action: "upsert_tool", canvasId: f.canvasId, tool: {
        id: "lane8-grid", name: "Grid", icon: "grid-3x3", placement: "rail", order: 2, action: { kind: "prompt", prompt: "Arrange the selection in a grid." },
      } }],
    ],
    answer: "Merged, moved, removed and added a tool.",
  });
  process.env.STASH_CLAUDE_BIN = scriptedCli(dir);
  const res = await chat.POST(post(`${srv.origin}/api/agent/chat`, { scope: { type: "canvas", canvasId: f.canvasId }, context: AGENT_CTX, message, autonomous: true }));
  expect(res.status).toBe(200);
  const stream = chatStream(res, browserAck);
  const start = await stream.first("start");
  await waitFor("the scripted tool calls", () => atHold(files), 60_000);
  const results = scriptResults(files);
  expect(results.map((r) => [r.name, r.isError])).toEqual([["merge_boards", false], ["manage_saves", false], ["remove_nodes", false], ["manage_chrome", false]]);
  expect(toolJson(results[2]!.text)).toMatchObject({ removed: [f.nodes.n2], undoRecorded: true });
  return { runId: start.runId, conversationId: start.conversationId, stream, files };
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
  // The orphaned CLI and its MCP server were stopped, so they cannot write outside the receipt.
  await waitFor("the orphaned agent to stop", () => scriptPids(run.files).every((pid) => !alive(pid)), 10_000);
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

const undo = async (body: Record<string, unknown>, query = "") => {
  const res = await undoRoute.POST(post(`/api/agent/undo${query}`, body));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

describe("lane 8 S1: merge, move, delete a node, edit the toolbar, crash, restart, undo", () => {
  it("records all four writes on the run, recovers one receipt after a crash, and undoes it exactly once", { timeout: 120_000 }, async () => {
    const f = await seed("s1a");
    const before = await state(f);
    const run = await runAgent(f);
    const after = await state(f);
    // The run really changed every area: A is gone, five saves left B for C, n2 is off the canvas, a new tool exists.
    expect(after.store.boards[0]).toBeNull();
    expect(after.store.saves[f.C]).toHaveLength(6);
    expect(Object.keys(after.canvas.artboards)).not.toContain(f.nodes.n2);
    expect(after.store.chrome[0]).not.toEqual(before.store.chrome[0]);
    expect(after.store.memberships).toEqual(before.store.memberships);

    const receipt = await crashRestartRecover(run);
    // Nothing was lost or applied twice across the crash: the restarted server sees exactly the run's writes.
    expect(await state(f)).toEqual(after);
    expect(receipt.changes.map((c) => [c.kind ?? "legacy", c.action])).toEqual([
      ["store", "merge_boards"], ["store", "move_saves"], ["canvas", "remove_nodes"], ["legacy", "update_chrome"],
    ]);

    const preview = await undo({ runId: run.runId }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: true, conflicts: [] });
    expect(await state(f)).toEqual(after);

    const done = await undo({ runId: run.runId });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ ok: true, undone: true, canvas: { canvasId: f.canvasId, restored: [f.nodes.n2] } });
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
    const run = await runAgent(f);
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
    const savesRoute = routes.find((r) => r.pattern.source === "^\\/api\\/saves$")!.mod;
    const cMoved = store().listSaves(f.C).filter((s) => s.itemId !== `${f.p}-img6`);
    expect(cMoved).toHaveLength(5);
    const del = await savesRoute.DELETE!(new Request(`${srv.origin}/api/saves`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ saveIds: [cMoved[0]!.id] }) }), { params: Promise.resolve({}) });
    expect(del.status).toBe(200);
    const chromeMod = routes.find((r) => r.pattern.source === "^\\/api\\/chrome$")!.mod;
    const put = await chromeMod.PUT!(new Request(`${srv.origin}/api/chrome`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: f.scopeKey, config: { version: 1, tools: [
      { id: "zoom", name: "Zoom", icon: "percent", placement: "rail", order: 0, builtIn: true, action: { kind: "builtin", ref: "zoom" } },
    ] } }) }), { params: Promise.resolve({}) });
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
});
