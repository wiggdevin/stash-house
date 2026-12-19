// @vitest-environment node
// Canvas node removals in agent receipts: recording on the live run, exact restore on a reloaded document, typed
// conflict refusal, atomic rollback with the store half, repeat undo and preview. The sync server is replaced by an
// in-memory peer that reloads each document from its encoded state on every open, the way a fresh peer would.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ReceiptStore, getStore } from "@stash/data";
import { createCanvasDoc, groupNodes, placeItem, removeNodesAutonomously, type NodeRemovalInverse } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { parseAgentChange, type AgentReceipt, type StashItem } from "@stash/schema";
import { agentGlobals, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const { docs, peer } = vi.hoisted(() => ({
  docs: new Map<string, Uint8Array>(),
  peer: { mode: "ok" as "ok" | "no-grant" | "down" | "lost-ack", opens: 0, afterWrite: null as null | (() => void) },
}));
vi.mock("@/agent-server/canvas-peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/canvas-peer")>();
  const { createCanvasDoc: fresh } = await import("@stash/doc");
  const Yjs = await import("yjs");
  const grant = (canvasId: string) => {
    if (peer.mode === "no-grant") throw new real.CanvasPeerError("canvas grant refused");
    return { documentName: `test:${canvasId}`, token: "test-token" };
  };
  return {
    ...real,
    openCanvasPeerGrant: grant,
    runCanvasPeerGrant: (_runId: string, canvasId: string) => grant(canvasId),
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T): Promise<T> => {
      peer.opens++;
      if (peer.mode === "down") throw new real.CanvasPeerError("the sync server did not answer");
      const doc = fresh(), state = docs.get(name);
      if (state) Yjs.applyUpdate(doc, state);
      try {
        const out = fn(doc);
        if (peer.mode === "lost-ack") throw new real.CanvasPeerError("canvas connection closed before acknowledgement");
        docs.set(name, Yjs.encodeStateAsUpdate(doc));
        peer.afterWrite?.();
        return out;
      } finally { doc.destroy(); }
    },
  };
});

const dir = tempStore("undo-canvas");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-canvas-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const undoRoute = await import("@/app/api/agent/undo/route");
const store = () => getStore(fixtureScope());
const AGENT = "agent:test" as const;
const CANVAS = "cv_undo_canvas";
const DOC = `test:${CANVAS}`;
let runSeq = 0;
const nextRunId = () => `r_${(++runSeq).toString(16).padStart(32, "0")}`;

const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const runHeader = (runId: string) => ({ "x-stash-agent-run": runId });

function liveRunFor(runId: string, opts: { scope?: string; workspaceId?: string; userId?: string } = {}): LiveRun {
  const base = fixtureScope();
  const run: LiveRun = {
    runId, scope: opts.scope ?? `canvas:${CANVAS}`, agentName: "test-agent", conversationId: "c_" + "2".repeat(32),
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

const loadDoc = (name = DOC): Y.Doc => { const d = createCanvasDoc(), s = docs.get(name); if (s) Y.applyUpdate(d, s); return d; };
function editDoc<T>(fn: (doc: Y.Doc) => T, name = DOC): T {
  const d = loadDoc(name);
  try { const out = fn(d); docs.set(name, Y.encodeStateAsUpdate(d)); return out; } finally { d.destroy(); }
}
const nodes = (name = DOC) => { const d = loadDoc(name); try { return { artboards: d.getMap("artboards").toJSON(), sections: d.getMap("sections").toJSON() }; } finally { d.destroy(); } };
const stateOf = (name = DOC) => Buffer.from(docs.get(name) ?? new Uint8Array()).toString("base64");

function putImage(id: string): StashItem {
  return store().putItem({ ...FIXTURES.image, id, title: `Undo canvas ${id}` } as StashItem);
}
function removeAsAgent(ids: string[]): NodeRemovalInverse {
  return editDoc((d) => {
    const out = removeNodesAutonomously(d, ids, AGENT, { ownerAutonomy: true });
    expect(out.refused).toEqual([]);
    return out.inverse;
  });
}
async function record(runId: string, inverse: unknown, opts: { canvasId?: string; label?: string; headers?: Record<string, string> } = {}) {
  const res = await undoRoute.POST(req("/api/agent/undo", { record: { action: "remove_nodes", canvasId: opts.canvasId ?? CANVAS, inverse, ...(opts.label ? { label: opts.label } : {}) } }, opts.headers ?? runHeader(runId)));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function undo(body: Record<string, unknown>, query = "") {
  const res = await undoRoute.POST(req(`/api/agent/undo${query}`, body));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
/** Places three image nodes, two of them grouped, and returns their ids. */
function seed(): { a: string; b: string; c: string; group: string } {
  for (const id of ["fx-undo-a", "fx-undo-b", "fx-undo-c"]) putImage(id);
  return editDoc((d) => {
    const a = placeItem(d, { itemId: "fx-undo-a", itemKind: "image", x: 0, y: 0 }, "local-user");
    const b = placeItem(d, { itemId: "fx-undo-b", itemKind: "image", x: 500, y: 0 }, "local-user");
    const c = placeItem(d, { itemId: "fx-undo-c", itemKind: "image", x: 1000, y: 0 }, "local-user");
    const group = groupNodes(d, [a, b], "Pair", "local-user");
    return { a, b, c, group };
  });
}

beforeEach(() => {
  agentGlobals().runs.clear();
  docs.clear();
  peer.mode = "ok"; peer.opens = 0; peer.afterWrite = null;
});

describe("recording a canvas removal on the live run", () => {
  it("records a typed remove_nodes change only for the run's own workspace, user and canvas", async () => {
    const { c } = seed();
    const inverse = removeAsAgent([c]);
    const runId = nextRunId();

    expect((await record(runId, inverse, { headers: {} })).status).toBe(403);
    expect((await record(runId, inverse, { headers: { "x-stash-agent-run": "not-a-run" } })).status).toBe(403);
    expect((await record(runId, inverse)).status).toBe(404);

    liveRunFor(runId, { workspaceId: "ws_other" });
    expect((await record(runId, inverse)).status).toBe(403);
    liveRunFor(runId, { userId: "u_other" });
    expect((await record(runId, inverse)).status).toBe(403);
    liveRunFor(runId, { scope: "library" });
    expect((await record(runId, inverse)).status).toBe(403);
    liveRunFor(runId, { scope: "canvas:cv_elsewhere" });
    expect((await record(runId, inverse)).status).toBe(403);

    const run = liveRunFor(runId);
    expect((await record(runId, { ...inverse, kind: "something-else" })).status).toBe(400);
    expect((await record(runId, { ...inverse, removed: [], cascaded: [], nodes: [], unparented: [], containers: [] })).status).toBe(400);
    expect(run.changes ?? []).toEqual([]);

    const ok = await record(runId, inverse, { label: "Removed the third image" });
    expect(ok).toEqual({ status: 200, body: { ok: true, recorded: true, runId, canvasId: CANVAS, pending: 1 } });
    const stored = JSON.parse(JSON.stringify(run.changes![0]));
    expect(parseAgentChange(stored)).toMatchObject({ version: 2, change: { v: 2, kind: "canvas", action: "remove_nodes", canvasId: CANVAS, nodeIds: [c], inverse } });
    expect(run.changeLabels).toEqual(["Removed the third image"]);
  });

  it("refuses a body over 1 MiB and a run that is at its change limit", async () => {
    const { c } = seed();
    const inverse = removeAsAgent([c]);
    const runId = nextRunId(), run = liveRunFor(runId);
    const big = await undoRoute.POST(new Request(`${BASE}/api/agent/undo`, {
      method: "POST", headers: { "content-type": "application/json", "content-length": String(1024 * 1024 + 1), ...runHeader(runId) }, body: "{}",
    }));
    expect(big.status).toBe(413);
    run.changes = Array.from({ length: 500 }, (_, i) => ({ action: "noop", i }));
    const full = await record(runId, inverse);
    expect(full.status).toBe(409);
    expect(full.body.recorded).toBe(false);
    expect(run.changes).toHaveLength(500);
  });
});

describe("undoing a canvas removal", () => {
  it("restores exactly on a reloaded document, then refuses a repeat without writing", async () => {
    const ids = seed();
    const before = nodes();
    const runId = nextRunId(), run = liveRunFor(runId);
    // The agent removes a single node, then the group (its other member is let go), in two calls of one run.
    expect((await record(runId, removeAsAgent([ids.a]))).status).toBe(200);
    expect((await record(runId, removeAsAgent([ids.group]))).status).toBe(200);
    const receipt = flush(run);
    expect(Object.keys(nodes().artboards).sort()).toEqual([ids.b, ids.c].sort());
    expect(nodes().sections).toEqual({});

    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ preview: true, ok: true, undoable: true, conflicts: [], canvas: { canvasId: CANVAS } });
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).toBeNull();
    expect(Object.keys(nodes().artboards).sort()).toEqual([ids.b, ids.c].sort());

    const first = await undo({ receiptId: receipt.id });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, undone: true });
    expect(first.body.canvas.restored.sort()).toEqual([ids.a, ids.group].sort());
    expect(first.body.canvas.reparented).toEqual([ids.b]);
    expect(nodes()).toEqual(before);
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).not.toBeNull();

    const state = stateOf(), opens = peer.opens;
    const again = await undo({ receiptId: receipt.id });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ ok: false, undone: false, alreadyUndone: true });
    expect(stateOf()).toBe(state);
    expect(peer.opens).toBe(opens);
  });

  it("refuses typed conflicts without writing the canvas or marking the receipt", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([ids.a]))).status).toBe(200);
    const receipt = flush(run);
    // The person deletes the group the node sat in after the run ended.
    editDoc((d) => void removeNodesAutonomously(d, [ids.group], "local-user", { ownerAutonomy: true }));
    const state = stateOf();

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ ok: false, undone: false, restored: [] });
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "canvas_node", id: ids.a, code: "dependency_missing" })]);
    expect(res.body.conflicts[0].message).toMatch(/^parent-missing: /);
    expect(stateOf()).toBe(state);
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).toBeNull();

    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false });
    expect(preview.body.conflicts[0]).toMatchObject({ code: "dependency_missing" });
  });

  it("refuses a restore the sync gate would reject (the node's item is gone)", async () => {
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    expect(store().deleteItem("fx-undo-c")).not.toBeNull();
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts[0]).toMatchObject({ entity: "canvas_node", code: "unsupported" });
    expect(res.body.conflicts[0].message).toMatch(/^rejected: /);
    expect(stateOf()).toBe(state);
  });

  it("rolls back the whole receipt when its store half fails, and writes nothing to the canvas", async () => {
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    run.changes!.push({ action: "create_board", boardId: "b_never_existed" });
    const receipt = flush(run);
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ ok: false, undone: false, errors: ["could not undo create_board"] });
    expect(stateOf()).toBe(state);
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).toBeNull();
  });

  it("keeps the receipt undoable when the store changes between the canvas write and the commit; a retry finishes", async () => {
    const { c } = seed();
    const board = store().createBoard({ title: "Made by the run" });
    const runId = nextRunId(), run = liveRunFor(runId);
    run.changes = [{ action: "create_board", boardId: board.id }];
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    // Someone deletes the board after the dry run passed and the canvas confirmed.
    peer.afterWrite = () => { peer.afterWrite = null; store().deleteBoard(board.id); };
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ ok: false, undone: false, canvasRestoreSent: true, canvas: { restored: [c] } });
    expect(Object.keys(nodes().artboards)).toContain(c);
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).toBeNull();

    store().createBoard({ id: board.id, title: board.title });
    const retry = await undo({ receiptId: receipt.id });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ ok: true, undone: true, canvas: { restored: [], alreadyRestored: 1 } });
    expect(store().getBoard(board.id)).toBeNull();
  });

  it("does not apply the store half twice when another undo of the same receipt finishes during the canvas write", async () => {
    const { c } = seed();
    const board = store().createBoard({ title: "Made by the run" });
    const runId = nextRunId(), run = liveRunFor(runId);
    run.changes = [{ action: "create_board", boardId: board.id }];
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    // A second undo of this receipt commits while this one waits for the canvas acknowledgement.
    peer.afterWrite = () => { peer.afterWrite = null; new ReceiptStore(store()).markUndone(receipt.id); };
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, undone: false, alreadyUndone: true, canvas: { restored: [c] } });
    expect(store().getBoard(board.id)).not.toBeNull();
  });

  it("refuses the canvas half whole when no canvas grant exists or the sync server is down", async () => {
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    const state = stateOf();

    peer.mode = "no-grant";
    const noGrant = await undo({ receiptId: receipt.id });
    expect(noGrant.status).toBe(409);
    expect(noGrant.body.conflicts[0]).toMatchObject({ entity: "change", code: "unsupported" });
    expect(noGrant.body.conflicts[0].message).toMatch(/^canvas-grant-unavailable: /);

    peer.mode = "down";
    const down = await undo({ receiptId: receipt.id });
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ ok: false, undone: false, canvasRestoreSent: false });

    peer.mode = "lost-ack";
    const lost = await undo({ receiptId: receipt.id });
    expect(lost.status).toBe(503);
    expect(lost.body).toMatchObject({ ok: false, undone: false, canvasRestoreSent: true });

    expect(stateOf()).toBe(state);
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).toBeNull();
    peer.mode = "ok";
    expect((await undo({ receiptId: receipt.id })).status).toBe(200);
    expect(Object.keys(nodes().artboards)).toContain(c);
  });

  it("refuses a corrupt stored canvas change as unsupported", async () => {
    seed();
    const receipt = new ReceiptStore(store()).record({
      runId: nextRunId(), scope: `canvas:${CANVAS}`, summary: "corrupt",
      changes: [{ v: 2, kind: "canvas", action: "remove_nodes", canvasId: CANVAS, nodeIds: ["x"], inverse: { kind: "canvas-node-removal", version: 1 } }],
    });
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts[0]).toMatchObject({ entity: "canvas_node", code: "unsupported" });
    expect(new ReceiptStore(store()).get(receipt.id)?.undoneAt).toBeNull();
  });
});
