// @vitest-environment node
// Canvas node removals in agent receipts: recording on the live run, exact restore on a reloaded document, typed
// conflict refusal, one commit for the store and canvas halves, and an unconfirmed restore that stays resumable: a
// delivered update (lost acknowledgement) is finished with people's later edits kept, an undelivered one is planned
// again on the fresh document (refused when the canvas changed, the exact store half then put back), and a crash
// after the store commit resumes without reverting the store half twice. Also repeat undo, preview and the outcome
// every answer carries. The sync server is replaced by an in-memory peer that reloads each document from its encoded
// state on every open, the way a fresh peer would, and merges only the updates a connection delivered, so a person's
// concurrent edits survive.
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  ComponentStore, PickStore, ReceiptStore, addSavesWithChange, agentChangeMarks, clearAgentChangeMarks, getStore, mergeBoardsWithChange, moveSaveWithChange,
  readBoardRow, readBoardSaveRows, readCanvasPickRows, readSaveRow, removeSavesWithChange, revertAgentChange, updateBoardWithChange, updatePicksWithChange,
} from "@stash/data";
import { addLayer, addText, canvasDocName, captureNodes, createCanvasDoc, nodeEditInverse, setText, type NodeEditInverse, createFrame, groupNodes, moveBy, placeItem, removeNodesAutonomously, restoreRemovedNodes, setBounds, setGroup, type NodeRemovalInverse, type NodeRestoreConflictCode } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { mediaUrl, parseAgentChange, pickRowKey, type AgentReceipt, type StashItem, type StoreAgentChange } from "@stash/schema";
import { agentGlobals, agentStore, recordRunChange, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { openJournalFor, receiptIdFor, receiptSummary, recoverInterruptedRuns } from "@/agent-server/recovery";
import { receiptCanvasGrant } from "@/app/api/agent/undo/canvas";
import * as authConfig from "@/lib/auth/config";
import * as authContext from "@/lib/auth/context";
import { ATTEMPT_LEASE_MS, EARLIER_ATTEMPTS_MAX, holdsUpdate, provesDelivery, releaseAttempt, renewAttempt, UndoPendingSchema } from "@/app/api/agent/undo/pending";
import { breakJournal, canBreakJournal, crashAndRestart } from "../agent-server/run-restart-helpers";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

type PeerStep = "ok" | "down" | "drop" | "lost-ack" | "crash" | "refused";
const { docs, peer } = vi.hoisted(() => ({
  docs: new Map<string, Uint8Array>(),
  peer: {
    grant: true, script: [] as PeerStep[], opens: 0, duringAck: null as null | (() => unknown), beforeOpen: null as null | ((open: number) => unknown),
    /** Runs once, after a connection's callback and before its update reaches the canvas (a delivery held up on its way). */
    beforeDelivery: null as null | (() => unknown),
    /** The exact-writer mode each connection asked for (null: none), in order. */
    modes: [] as (string | null)[],
  },
}));
/**
 * With `apart` set, each store revert starts on a later millisecond than the last, as the second of two reverts does
 * when the first is slow (a merge of 70 saves): the stamps each writes then differ.
 */
const clock = vi.hoisted(() => ({ apart: false }));
vi.mock("@stash/data", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/data")>();
  return {
    ...real,
    revertAgentChange: (...args: Parameters<typeof real.revertAgentChange>) => {
      if (clock.apart) { const t = Date.now(); while (Date.now() <= t) { /* the next millisecond */ } }
      return real.revertAgentChange(...args);
    },
    revertAgentChangeWithPutBack: (...args: Parameters<typeof real.revertAgentChangeWithPutBack>) => {
      if (clock.apart) { const t = Date.now(); while (Date.now() <= t) { /* the next millisecond */ } }
      return real.revertAgentChangeWithPutBack(...args);
    },
  };
});
vi.mock("@/agent-server/canvas-peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/canvas-peer")>();
  const { createCanvasDoc: fresh } = await import("@stash/doc");
  const Yjs = await import("yjs");
  const grant = (canvasId: string) => {
    if (!peer.grant) throw new real.CanvasPeerError("canvas grant refused");
    return { documentName: `test:${canvasId}`, token: "test-token" };
  };
  return {
    ...real,
    openCanvasPeerGrant: grant,
    runCanvasPeerGrant: (_runId: string, canvasId: string) => grant(canvasId),
    sessionCanvasPeerGrant: (_scope: unknown, canvasId: string) => grant(canvasId),
    // One connection: "down" never syncs; "drop" closes before the update leaves; "lost-ack" delivers the update
    // and closes before the server's confirmation arrives; "crash" stops the process after the callback ran and
    // before anything left; "ok" delivers and confirms. beforeOpen runs before each connection syncs (with its
    // number), so tests can edit the canvas between two connections. duringAck runs once, after delivery and before
    // the confirmation, so tests can edit the store or the canvas in that window. "refused" is the sync server's
    // exact-restores check refusing a write (lane 2's server.ts): duringAck runs first, as another peer's edit that
    // reached the server before the write, then nothing is stored and the connection closes as the server closes it.
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T, opts: { exact?: string } = {}): Promise<T> => {
      const open = ++peer.opens;
      peer.modes.push(opts.exact ?? null);
      const step = peer.script.shift() ?? "ok";
      await Promise.resolve();
      await peer.beforeOpen?.(open);
      if (step === "down") throw new real.CanvasPeerError("the sync server did not answer");
      const doc = fresh(), state = docs.get(name), sent: Uint8Array[] = [];
      if (state) Yjs.applyUpdate(doc, state);
      doc.on("update", (u: Uint8Array) => sent.push(u));
      try {
        const out = fn(doc);
        if (step === "crash") throw new Error("the process stopped");
        if (step === "drop") throw new real.CanvasPeerError("canvas connection closed before acknowledgement");
        if (step === "refused") {
          const hook = peer.duringAck;
          peer.duringAck = null;
          await hook?.();
          if (opts.exact !== "restores") throw new Error("a restore was sent without the exact-restores mode");
          throw new real.CanvasPeerError("the sync server refused the write: the canvas changed since it was made (Canvas restore refused)");
        }
        const held = peer.beforeDelivery;
        peer.beforeDelivery = null;
        await held?.();
        if (sent.length) { const now = docs.get(name); docs.set(name, Yjs.mergeUpdates(now ? [now, ...sent] : sent)); }
        const hook = peer.duringAck;
        peer.duringAck = null;
        await hook?.();
        if (step === "lost-ack") throw new real.CanvasPeerError("canvas connection closed before acknowledgement");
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
const batchRoute = await import("@/app/api/saves/batch/route");
const boardsRoute = await import("@/app/api/boards/route");
const { canvasConflict } = await import("@/app/api/agent/undo/canvas");
const store = () => getStore(fixtureScope());
const receipts = () => new ReceiptStore(store());
const AGENT = "agent:test" as const;
const CANVAS = "cv_undo_canvas";
const DOC = `test:${CANVAS}`;
let runSeq = 0, seq = 0;
const nextRunId = () => `r_${(++runSeq).toString(16).padStart(32, "0")}`;
const uniq = (p: string) => `${p} ${++seq}`;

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
  return receipts().record({ runId: run.runId, scope: run.scope, summary: labels.join(", ") || "changes", changes });
}

const loadDoc = (name = DOC): Y.Doc => { const d = createCanvasDoc(), s = docs.get(name); if (s) Y.applyUpdate(d, s); return d; };
function editDoc<T>(fn: (doc: Y.Doc) => T, name = DOC): T {
  const d = loadDoc(name);
  try { const out = fn(d); docs.set(name, Y.encodeStateAsUpdate(d)); return out; } finally { d.destroy(); }
}
const nodes = (name = DOC) => { const d = loadDoc(name); try { return { artboards: d.getMap("artboards").toJSON(), sections: d.getMap("sections").toJSON() }; } finally { d.destroy(); } };
const stateOf = (name = DOC) => Buffer.from(docs.get(name) ?? new Uint8Array()).toString("base64");
const leftOf = (id: string) => (nodes().artboards[id] as { left: number }).left;

function putImage(id: string): StashItem {
  return store().putItem({ ...FIXTURES.image, id, title: `Undo canvas ${id}` } as StashItem);
}
/** The clocks of each removal removeAsAgent made: where its own canvas update ends, under the doc's fresh client id. */
const clocksOf = new WeakMap<object, Record<string, number>>();
const clockOf = (d: Y.Doc) => Y.decodeStateVector(Y.encodeStateVector(d)).get(d.clientID) ?? 0;
/** The agent removes nodes on the canvas, under a client id used for nothing else (each editDoc makes a fresh one). */
function removeAsAgent(ids: string[]): NodeRemovalInverse {
  return editDoc((d) => {
    const out = removeNodesAutonomously(d, ids, AGENT, { ownerAutonomy: true });
    expect(out.refused).toEqual([]);
    clocksOf.set(out.inverse, { [String(d.clientID)]: clockOf(d) });
    return out.inverse;
  });
}
type RecordOpts = { canvasId?: string; label?: string; headers?: Record<string, string>; clocks?: Record<string, number> | false; confirm?: boolean };
/**
 * The run records a removal as the agent's remove_nodes does: with the clocks of its own canvas write. An inverse
 * without known clocks (or clocks: false) is recorded without them and then confirmed, unless confirm is false.
 */
async function record(runId: string, inverse: unknown, opts: RecordOpts = {}) {
  const clocks = opts.clocks === false ? undefined : opts.clocks ?? (inverse && typeof inverse === "object" ? clocksOf.get(inverse) : undefined);
  const canvasId = opts.canvasId ?? CANVAS, headers = opts.headers ?? runHeader(runId);
  const res = await undoRoute.POST(req("/api/agent/undo", { record: { action: "remove_nodes", canvasId, inverse, ...(clocks ? { clocks } : {}), ...(opts.label ? { label: opts.label } : {}) } }, headers));
  const out = { status: res.status, body: (await res.json()) as Record<string, unknown> };
  if (out.status === 200 && !clocks && opts.confirm !== false) {
    const removed = (inverse as NodeRemovalInverse).removed;
    expect((await confirm(runId, { canvasId, changeId: out.body.changeId, removed }, headers)).status).toBe(200);
  }
  return out;
}
async function confirm(runId: string, body: Record<string, unknown>, headers: Record<string, string> = runHeader(runId)) {
  const res = await undoRoute.POST(req("/api/agent/undo", { confirm: body }, headers));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function cancel(runId: string, body: Record<string, unknown>) {
  const res = await undoRoute.POST(req("/api/agent/undo", { cancel: body }, runHeader(runId)));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
async function undo(body: Record<string, unknown>, query = "") {
  const res = await undoRoute.POST(req(`/api/agent/undo${query}`, body));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const pendingOf = (receiptId: string) => receipts().undoPending(receiptId);
const components = () => new ComponentStore(store());
/** A component the run made, as the components route records it (create_component with the state it left). */
const runMadeComponent = () => components().create({ title: uniq("Made by the run"), runtime: "html", code: "<div>run</div>" });
/** A board frame holding one layer of image a, with the item's own media so the sync gate accepts its restore. */
function frameWithLayer(): { frame: string; layer: string } {
  const item = putImage("fx-undo-a"), media = (item.payload as { media: { root: "store"; path: string } }).media;
  return editDoc((d) => {
    const frame = createFrame(d, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "local-user");
    const layer = addLayer(d, { frameId: frame, itemId: "fx-undo-a", itemKind: "image", media, mediaKind: "image", x: 10, y: 10, width: 100, height: 100 }, "local-user");
    return { frame, layer };
  });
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
/** The run removes a save of image a (a typed store change on its receipt). */
function runRemovesSave(runId: string): { saveId: string; change: StoreAgentChange } {
  const boardId = store().createBoard({ title: uniq("Undo canvas board") }).id;
  const [save] = store().addSaves(boardId, ["fx-undo-a"]);
  const { change } = removeSavesWithChange(store(), [save!.id]);
  expect(recordRunChange(runId, change, "Removed a save")).toBe(true);
  expect(store().getSave(save!.id)).toBeNull();
  return { saveId: save!.id, change };
}
/** A receipt whose run removed a save of image a and then node c. */
async function saveAndNodeReceipt() {
  const ids = seed();
  const runId = nextRunId(), run = liveRunFor(runId);
  const { saveId, change } = runRemovesSave(runId);
  expect((await record(runId, removeAsAgent([ids.c]))).status).toBe(200);
  return { ids, saveId, change, receipt: flush(run) };
}

beforeEach(() => {
  agentGlobals().runs.clear();
  docs.clear();
  peer.grant = true; peer.script = []; peer.opens = 0; peer.duringAck = null; peer.beforeOpen = null; peer.beforeDelivery = null; peer.modes = [];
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
    expect(ok).toEqual({ status: 200, body: { ok: true, recorded: true, runId, canvasId: CANVAS, changeId: 1, pending: 1 } });
    const stored = JSON.parse(JSON.stringify(run.changes![0]));
    // The removal carries the clocks of the agent's own canvas write, and the shared parser reads the very record.
    expect(parseAgentChange(stored)).toEqual({ version: 2, change: { v: 2, kind: "canvas", action: "remove_nodes", canvasId: CANVAS, nodeIds: [c], inverse, clocks: clocksOf.get(inverse) } });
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
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(Object.keys(nodes().artboards).sort()).toEqual([ids.b, ids.c].sort());

    const first = await undo({ receiptId: receipt.id });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ outcome: "undone", ok: true, undone: true });
    expect(first.body.canvas.restored.sort()).toEqual([ids.a, ids.group].sort());
    expect(first.body.canvas.reparented).toEqual([ids.b]);
    expect(nodes()).toEqual(before);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();

    const state = stateOf(), opens = peer.opens;
    const again = await undo({ receiptId: receipt.id });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ outcome: "already-undone", ok: false, undone: false, alreadyUndone: true });
    expect(stateOf()).toBe(state);
    expect(peer.opens).toBe(opens);
  });

  it("refuses typed conflicts without writing the canvas or the store, or marking the receipt", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    expect((await record(runId, removeAsAgent([ids.a]))).status).toBe(200);
    const receipt = flush(run);
    // The person deletes the group the node sat in after the run ended.
    editDoc((d) => void removeNodesAutonomously(d, [ids.group], "local-user", { ownerAutonomy: true }));
    const state = stateOf();

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", ok: false, undone: false, restored: [] });
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "canvas_node", id: ids.a, code: "dependency_missing" })]);
    expect(res.body.conflicts[0].message).toMatch(/^parent-missing: /);
    expect(stateOf()).toBe(state);
    // The store half ran first in the same transaction and rolled back with the refusal.
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();

    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false });
    expect(preview.body.conflicts[0]).toMatchObject({ code: "dependency_missing" });
    expect(store().getSave(saveId)).toBeNull();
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

  it("restores a removed node together with the item the run deleted, in one undo", async () => {
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const boardId = store().createBoard({ title: uniq("Undo canvas delete") }).id;
    const [save] = store().addSaves(boardId, ["fx-undo-c"]);
    const preview = await batchRoute.POST(req("/api/saves/batch", { action: "previewDelete", boardId, saveIds: [save!.id] }));
    const { confirmation } = (await preview.json()) as { confirmation: string };
    const del = await batchRoute.POST(req("/api/saves/batch", { action: "delete", boardId, saveIds: [save!.id], confirmation }, runHeader(runId)));
    expect(del.status).toBe(200);
    expect(store().getItem("fx-undo-c")).toBeNull();
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    expect(receipt.changes).toHaveLength(2);

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, undone: true, canvas: { restored: [c] } });
    expect(store().getItem("fx-undo-c")).not.toBeNull();
    expect(store().getSave(save!.id)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(c);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("rolls back the whole receipt when its store half fails, and writes nothing to the canvas", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    expect((await record(runId, removeAsAgent([ids.c]))).status).toBe(200);
    // A component create whose component is gone: its undo finds nothing to delete, which fails the store half.
    expect(recordRunChange(runId, { action: "create_component", artifactId: "cmp_never_existed", after: { id: "cmp_never_existed" } })).toBe(true);
    const receipt = flush(run);
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ outcome: "failed", ok: false, undone: false, errors: ["could not undo create_component"] });
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
  });

  it("finishes on a fresh connection when the restore was delivered but its acknowledgement was lost", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    peer.script = ["lost-ack", "ok"];
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "undone", ok: true, undone: true, canvas: { restored: [ids.c], resumed: true, redelivered: false } });
    expect(peer.opens).toBe(2);
    expect(Object.keys(nodes().artboards).sort()).toEqual([ids.a, ids.b, ids.c].sort());
    expect(store().getSave(saveId)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("keeps the data changes and a durable pending record when delivery is uncertain, then finishes with the person's later edits kept", async () => {
    // Review item 1: the run deleted an item and removed its node. The restore reached the server but neither
    // connection confirmed it. The item must not be deleted again, and a later move of the restored node must stay.
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const boardId = store().createBoard({ title: uniq("Undo canvas uncertain") }).id;
    const [save] = store().addSaves(boardId, ["fx-undo-c"]);
    const preview = await batchRoute.POST(req("/api/saves/batch", { action: "previewDelete", boardId, saveIds: [save!.id] }));
    const { confirmation } = (await preview.json()) as { confirmation: string };
    expect((await batchRoute.POST(req("/api/saves/batch", { action: "delete", boardId, saveIds: [save!.id], confirmation }, runHeader(runId)))).status).toBe(200);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);

    peer.script = ["lost-ack", "down"];
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      outcome: "pending", ok: false, undone: false, pending: true, retryable: true, canvasConfirmed: false,
      unconfirmedNodeIds: [c], canvas: { canvasId: CANVAS, restored: [c] }, conflicts: [],
    });
    // The store half stays undone (the item and its save are back), the node is on the canvas, the receipt is open.
    expect(store().getItem("fx-undo-c")).not.toBeNull();
    expect(store().getSave(save!.id)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(c);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toMatchObject({ canvasId: CANVAS, restored: [c], exact: true });

    const left = leftOf(c);
    editDoc((d) => moveBy(d, [c], 60, 0, "local-user"));
    const peek = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(peek.body).toMatchObject({ preview: true, ok: true, pending: true, canvas: { delivered: true } });

    const retry = await undo({ receiptId: receipt.id });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ outcome: "undone", ok: true, undone: true, canvas: { restored: [c], resumed: true, redelivered: false } });
    expect(leftOf(c)).toBe(left + 60);
    expect(store().getItem("fx-undo-c")).not.toBeNull();
    expect(store().getSave(save!.id)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "already-undone" });
  });

  it("does not restore a delivered node again after a person removed it", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    peer.script = ["lost-ack", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [ids.c] });
    editDoc((d) => void removeNodesAutonomously(d, [ids.c], "local-user", { ownerAutonomy: true }));
    const retry = await undo({ receiptId: receipt.id });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ outcome: "undone", canvas: { resumed: true, redelivered: false } });
    expect(Object.keys(nodes().artboards)).not.toContain(ids.c);
    expect(store().getSave(saveId)).not.toBeNull();
  });

  it("plans an undelivered restore again on the fresh document and sends that, never the old update", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    const state = stateOf();
    peer.script = ["drop", "down"];
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ outcome: "pending", pending: true, retryable: true, unconfirmedNodeIds: [ids.c] });
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).not.toBeNull();
    const first = pendingOf(receipt.id);
    expect(first).not.toBeNull();

    const retry = await undo({ receiptId: receipt.id });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ outcome: "undone", canvas: { restored: [ids.c], resumed: true, redelivered: true } });
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("refuses an undelivered restore whose parent frame moved before the reconnect, and puts the exact store half back", async () => {
    // Review item 2, in one request: the first delivery is dropped and a person moves the frame before the undo
    // reconnects. The preview and the undo agree (parent-changed); the old update is never applied.
    const { frame, layer } = frameWithLayer();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    const frameLeft = leftOf(frame);

    peer.script = ["drop", "ok"];
    peer.beforeOpen = (open) => { if (open === 2) editDoc((d) => setBounds(d, frame, { left: frameLeft + 30 }, "local-user")); };
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", ok: false, undone: false, pending: false, restored: [] });
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "canvas_node", id: layer, code: "changed", message: expect.stringMatching(/^parent-changed: /) })]);
    expect(Object.keys(nodes().artboards)).not.toContain(layer);
    expect(leftOf(frame)).toBe(frameLeft + 30);
    // The store half was put back: the receipt is whole again and nothing is pending.
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false });
    expect(preview.body.conflicts[0].message).toMatch(/^parent-changed: /);
  });

  it("refuses a pending undo on retry when the frame moved while the canvas was unreachable, and the preview says so first", async () => {
    const { frame, layer } = frameWithLayer();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(store().getSave(saveId)).not.toBeNull();

    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const state = stateOf();
    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false, pending: true });
    expect(preview.body.conflicts[0].message).toMatch(/^parent-changed: /);
    expect(pendingOf(receipt.id)).not.toBeNull();

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false });
    expect(res.body.conflicts[0]).toMatchObject({ id: layer, code: "changed" });
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("resumes after a crash between the store commit and the canvas write without reverting the store half twice", async () => {
    // Review item 3: the run added a save (a typed add_saves, whose second revert would refuse as missing) and
    // removed a node. The undo commits its store half and pending record, then the process stops.
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const boardId = store().createBoard({ title: uniq("Undo canvas crash") }).id;
    const { saves, change } = addSavesWithChange(store(), boardId, ["fx-undo-b"]);
    expect(recordRunChange(runId, change, "Added a save")).toBe(true);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    const state = stateOf();

    peer.script = ["crash"];
    const crashed = await undo({ receiptId: receipt.id });
    expect(crashed.status).toBe(500);
    expect(store().getSave(saves[0]!.id)).toBeNull();
    expect(stateOf()).toBe(state);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toMatchObject({ canvasId: CANVAS, restored: [c] });

    const retry = await undo({ receiptId: receipt.id });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ outcome: "undone", canvas: { restored: [c], resumed: true, redelivered: true } });
    expect(store().getSave(saves[0]!.id)).toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(c);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("keeps a legacy store half undone and the receipt pending when neither delivery confirms, and finishes on retry", async () => {
    // Review item 3: a legacy (untyped) store change cannot be put back exactly, so it stays undone; the receipt is
    // never marked undone half way, and a later undo finishes the canvas half without undoing the component twice.
    const { c } = seed();
    const made = runMadeComponent();
    const runId = nextRunId(), run = liveRunFor(runId);
    expect(recordRunChange(runId, { action: "create_component", artifactId: made.id, after: made })).toBe(true);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ outcome: "pending", ok: false, undone: false, pending: true, retryable: true, canvasConfirmed: false, unconfirmedNodeIds: [c] });
    expect(res.body.partial).toBeUndefined();
    expect(components().get(made.id)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toMatchObject({ exact: false });

    const retry = await undo({ receiptId: receipt.id });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ outcome: "undone", canvas: { restored: [c], redelivered: true } });
    expect(Object.keys(nodes().artboards)).toContain(c);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("keeps a legacy store half pending when the canvas refuses its restore (refused-pending), and finishes once the canvas is fixed", async () => {
    const { c } = seed();
    const made = runMadeComponent();
    const runId = nextRunId(), run = liveRunFor(runId);
    expect(recordRunChange(runId, { action: "create_component", artifactId: made.id, after: made })).toBe(true);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });

    // The node's item goes away meanwhile: the restore is refused, and the legacy store half cannot be put back.
    const item = store().getItem("fx-undo-c")!;
    expect(store().deleteItem("fx-undo-c")).not.toBeNull();
    const refused = await undo({ receiptId: receipt.id });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ outcome: "refused-pending", ok: false, undone: false, pending: true, retryable: false, unconfirmedNodeIds: [c] });
    expect(refused.body.conflicts[0]).toMatchObject({ entity: "canvas_node", id: c, code: "unsupported" });
    expect(components().get(made.id)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).not.toBeNull();

    store().putItem(item);
    const retry = await undo({ receiptId: receipt.id });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ outcome: "undone", canvas: { restored: [c], redelivered: true } });
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("refuses a store half someone else already reverted when no undo of this receipt is pending", async () => {
    const { saveId, change, receipt } = await saveAndNodeReceipt();
    revertAgentChange(store(), change);
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused" });
    expect(res.body.conflicts[0]).toMatchObject({ code: "already_undone" });
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
  });

  it("keeps a person's store and canvas edits made while the canvas confirms", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    const left = leftOf(ids.a);
    peer.duringAck = () => {
      // The undo's store half is committed and its update delivered: the person removes the save again and a peer
      // moves another node before the server's confirmation reaches this undo.
      expect(store().getSave(saveId)).not.toBeNull();
      expect(store().removeSaves([saveId])).toBe(1);
      editDoc((d) => moveBy(d, [ids.a], 40, 0, "local-user"));
    };
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, undone: true, canvas: { restored: [ids.c] } });
    expect(store().getSave(saveId)).toBeNull();
    expect(leftOf(ids.a)).toBe(left + 40);
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("refuses a second undo of the same receipt while the first waits for the canvas", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    let second: Awaited<ReturnType<typeof undo>> | null = null;
    peer.duringAck = async () => { second = await undo({ receiptId: receipt.id }); };
    const first = await undo({ receiptId: receipt.id });
    expect(first.status).toBe(200);
    expect(second).toMatchObject({ status: 409, body: { outcome: "busy", retryable: true, ok: false, undone: false, error: "this receipt is being undone already" } });
    expect(peer.opens).toBe(1);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
  });

  it("refuses the canvas half whole when no canvas grant exists or the sync server is down", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    const state = stateOf();

    peer.grant = false;
    const noGrant = await undo({ receiptId: receipt.id });
    expect(noGrant.status).toBe(409);
    expect(noGrant.body.outcome).toBe("refused");
    expect(noGrant.body.conflicts[0]).toMatchObject({ entity: "change", code: "unsupported" });
    expect(noGrant.body.conflicts[0].message).toMatch(/^canvas-grant-unavailable: /);

    peer.grant = true;
    peer.script = ["down"];
    const down = await undo({ receiptId: receipt.id });
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ outcome: "unavailable", retryable: true, pending: false, ok: false, undone: false, canvasRestoreSent: false });

    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect((await undo({ receiptId: receipt.id })).status).toBe(200);
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
  });

  it("refuses a malformed typed canvas record before planning or writing anything", async () => {
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId, change: storeChange } = runRemovesSave(runId);
    expect((await record(runId, removeAsAgent([c]))).status).toBe(200);
    const valid = JSON.parse(JSON.stringify(run.changes![1])) as Record<string, unknown>;
    agentGlobals().runs.delete(runId);
    const { v: _v, ...noVersion } = valid;
    const variants: Record<string, Record<string, unknown>[]> = {
      "no version": [noVersion],
      "wrong version": [{ ...valid, v: 3 }],
      "unknown action": [{ ...valid, action: "place_nodes" }],
      "extra field": [{ ...valid, extra: true }],
      "nodeIds that are not the removed nodes": [{ ...valid, nodeIds: ["someone-else"] }],
      "nodeIds in another order": [{ ...valid, nodeIds: [...(valid.nodeIds as string[]), c] }],
      "a broken inverse": [{ ...valid, inverse: { kind: "canvas-node-removal", version: 1 } }],
      "an inverse with a bad snapshot": [{ ...valid, inverse: { ...(valid.inverse as object), nodes: [{ map: "artboards", id: c, data: {} }] } }],
      "two canvases": [valid, { ...valid, canvasId: "cv_elsewhere" }],
    };
    const state = stateOf();
    for (const [name, canvasChanges] of Object.entries(variants)) {
      const receipt = receipts().record({ runId: nextRunId(), scope: `canvas:${CANVAS}`, summary: name, changes: [storeChange, ...canvasChanges] });
      const res = await undo({ receiptId: receipt.id });
      expect(res.status, name).toBe(409);
      expect(res.body.conflicts[0], name).toMatchObject({ entity: "change", code: "unsupported" });
      const preview = await undo({ receiptId: receipt.id }, "?preview=1");
      expect(preview.body, name).toMatchObject({ preview: true, undoable: false });
      expect(receipts().get(receipt.id)?.undoneAt, name).toBeNull();
    }
    expect(peer.opens).toBe(0);
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).toBeNull();
  });
});

describe("@stash/doc restore conflicts on the shared undo codes", () => {
  it("maps every doc code (the four added in eebe2fc, parent-changed and member-joined included), and none falls through to unsupported", () => {
    const expected: Record<NodeRestoreConflictCode, string> = {
      "node-exists": "occupied", "frame-full": "occupied", "parent-replaced": "occupied", "member-replaced": "occupied",
      "parent-missing": "dependency_missing", "member-missing": "missing",
      "parent-locked": "changed", "parent-changed": "changed", "member-moved": "changed", "member-locked": "changed", "member-changed": "changed", "group-changed": "changed",
      "member-joined": "changed", "node-removed-again": "missing",
      invalid: "unsupported", rejected: "unsupported",
    };
    for (const [code, shared] of Object.entries(expected)) {
      expect(canvasConflict(code, "n1", "detail"), code).toEqual({ entity: "canvas_node", id: "n1", code: shared, message: `${code}: detail` });
    }
    expect(canvasConflict("some-new-code", "n1", "detail").code).toBe("unsupported");
  });

  it("a node that came back after the run's removal and was removed again stays removed: refused as missing, nothing written (lane 2's a1ec84c)", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    const inverse = removeAsAgent([ids.c]);
    expect((await record(runId, inverse)).status).toBe(200);
    const receipt = flush(run);
    // A person brings node c back by other means, and then removes it again.
    editDoc((d) => expect(restoreRemovedNodes(d, inverse, "local-user").status).toBe("restored"));
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
    editDoc((d) => void removeNodesAutonomously(d, [ids.c], "local-user", { ownerAutonomy: true }));
    const state = stateOf();

    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false });
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "canvas_node", id: ids.c, code: "missing", message: expect.stringMatching(/^node-removed-again: /) }));
    expect(Object.keys(nodes().artboards)).not.toContain(ids.c);
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("refuses with changed when a peer put a node in the removed group while it was removed (member-joined), writing nothing", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    // A peer that has not seen the removal yet puts node c in the group; its update merges after the removal.
    const peerDoc = loadDoc();
    expect(setGroup(peerDoc, [ids.c], ids.group, "local-user")).toEqual([ids.c]);
    expect((await record(runId, removeAsAgent([ids.group]))).status).toBe(200);
    const receipt = flush(run);
    docs.set(DOC, Y.mergeUpdates([docs.get(DOC)!, Y.encodeStateAsUpdate(peerDoc)]));
    peerDoc.destroy();
    expect(nodes().sections[ids.group]).toBeUndefined();
    expect((nodes().artboards[ids.c] as { parentId: string }).parentId).toBe(ids.group);
    const state = stateOf();

    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false });
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", ok: false, undone: false, restored: [] });
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "canvas_node", id: ids.c, code: "changed", message: expect.stringMatching(/^member-joined: /) })]);
    for (const body of [preview.body, res.body]) expect(body.conflicts[0].message).toMatch(/^member-joined: /);
    // Nothing was written: the canvas, the store half (rolled back in the same transaction) and the receipt.
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("refuses to record a removal whose record lost a member's entry, and undoes the whole record", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const inverse = removeAsAgent([ids.group]);
    expect(inverse.groups).toEqual([expect.objectContaining({ id: ids.group })]);
    const lost = JSON.parse(JSON.stringify({ ...inverse, unparented: inverse.unparented.filter((u) => u.id !== ids.b) }));
    expect((await record(runId, lost)).status).toBe(400);
    expect(run.changes ?? []).toEqual([]);
    expect((await record(runId, inverse)).status).toBe(200);
    const receipt = flush(run);
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("undone");
    for (const id of [ids.a, ids.b]) expect((nodes().artboards[id] as { parentId: string }).parentId).toBe(ids.group);
  });

  it("refuses with changed when the frame a removed layer sat in was moved afterwards (parent-changed)", async () => {
    putImage("fx-undo-a");
    const { frame, layer } = editDoc((d) => {
      const f = createFrame(d, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "local-user");
      const l = addLayer(d, { frameId: f, itemId: "fx-undo-a", itemKind: "image", media: { root: "store", path: "u/a.png" }, mediaKind: "image", x: 10, y: 10, width: 100, height: 100 }, "local-user");
      return { frame: f, layer: l };
    });
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "canvas_node", id: layer, code: "changed", message: expect.stringMatching(/^parent-changed: /) })]);
    expect(stateOf()).toBe(state);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
  });

  it("refuses with changed when a member the removed group let go was moved afterwards", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([ids.group]))).status).toBe(200);
    const receipt = flush(run);
    editDoc((d) => moveBy(d, [ids.b], 25, 0, "local-user"));
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "canvas_node", id: ids.b, code: "changed", message: expect.stringMatching(/^member-changed: /) }));
    expect(stateOf()).toBe(state);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
  });
});

/**
 * The agent's remove_nodes, as it runs now: it rehearses the removal on a copy of the canvas under a client id used
 * for nothing else, records the inverse with the clocks that rehearsal wrote, re-checks the canvas in the same turn and
 * only then applies the rehearsal to the live canvas. A recorded removal is restored by undo only when the canvas
 * holds its clocks, so a removal the run never carried out (a person removed the node first, the record's answer was
 * lost, the run crashed before its write) is never "restored" over a person's later work.
 */
function rehearse(ids: string[]): { inverse: NodeRemovalInverse; update: Uint8Array; clocks: Record<string, number> } {
  const d = loadDoc();
  try {
    const before = Y.encodeStateVector(d);
    const out = removeNodesAutonomously(d, ids, AGENT, { ownerAutonomy: true });
    expect(out.refused).toEqual([]);
    const clocks = { [String(d.clientID)]: clockOf(d) };
    expect(Object.values(clocks)[0]).toBeGreaterThan(0);
    return { inverse: out.inverse, update: Y.encodeStateAsUpdate(d, before), clocks };
  } finally { d.destroy(); }
}
/** The rehearsed removal reaches the sync server. */
const applyRemoval = (update: Uint8Array) => editDoc((d) => Y.applyUpdate(d, update, AGENT));
/** A person removes nodes on the canvas (their own client, local origin). */
const removeAsPerson = (ids: string[]) => editDoc((d) => void removeNodesAutonomously(d, ids, "local-user", { ownerAutonomy: true }));
const artboardIds = () => Object.keys(nodes().artboards).sort();

/** A live run with a real on-disk journal, as the runner opens it. */
function journaledRunFor(runId: string): LiveRun {
  const run = liveRunFor(runId);
  run.journal = openJournalFor({
    runId, startedAt: new Date().toISOString(), deadlineAt: Date.now() + 10 * 60_000,
    workspaceId: run.storeScope.workspaceId, userId: run.storeScope.userId, scope: run.scope,
    conversationId: run.conversationId, userMessageId: "m_" + "3".repeat(32),
  });
  expect(run.journal).not.toBeNull();
  return run;
}
/**
 * The runner's flushReceipt at run end: the receipt holds what takeRunChanges hands over for the commit marks on the
 * store, stored under the run's own receipt id, and the marks and the journal go.
 */
function flushAsRunner(run: LiveRun): AgentReceipt | null {
  const s = store();
  const receipt = s.transaction(() => {
    const marked = agentChangeMarks(s, run.runId);
    const { changes, labels } = takeRunChanges(run, (n) => marked.has(n));
    clearAgentChangeMarks(s, run.runId);
    if (!changes.length) return null;
    return receipts().record({ id: receiptIdFor(run.runId), runId: run.runId, scope: run.scope, summary: receiptSummary(labels, changes.length), changes });
  });
  agentGlobals().runs.delete(run.runId);
  run.journal?.discard();
  return receipt;
}

describe("a recorded removal the run never carried out is never restored (no phantom undo)", () => {
  it("a person removes the node between the record and the agent's write: the receipt's undo leaves their deletion alone", async () => {
    const ids = seed();
    const runId = nextRunId(), run = journaledRunFor(runId);
    const r = rehearse([ids.c]);
    const rec = await record(runId, r.inverse, { clocks: r.clocks });
    expect(rec).toMatchObject({ status: 200, body: { ok: true, recorded: true, changeId: expect.any(Number) } });
    // Before the agent's re-check: a person deletes the node. The tool finds it gone, writes nothing, and its
    // best-effort cancel is lost too.
    removeAsPerson([ids.c]);
    expect(artboardIds()).toEqual([ids.a, ids.b].sort());

    const receipt = flushAsRunner(run)!;
    expect(receipt.changes).toHaveLength(1);
    const state = stateOf();
    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: true, canvas: { restored: [], notApplied: [ids.c] } });

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "undone", ok: true, undone: true, canvas: { canvasId: CANVAS, restored: [], reparented: [], notApplied: [ids.c] } });
    expect(artboardIds()).toEqual([ids.a, ids.b].sort());
    expect(stateOf()).toBe(state);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("a mixed receipt undoes its genuine store change and removal, and not the removal that never reached the canvas", async () => {
    const ids = seed();
    const runId = nextRunId(), run = journaledRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    // A genuine removal: recorded, re-checked and written to the canvas.
    const real = rehearse([ids.a]);
    expect((await record(runId, real.inverse, { clocks: real.clocks })).status).toBe(200);
    applyRemoval(real.update);
    // A phantom: recorded, then the person deleted the node before the agent's write.
    const phantom = rehearse([ids.c]);
    expect((await record(runId, phantom.inverse, { clocks: phantom.clocks })).status).toBe(200);
    removeAsPerson([ids.c]);
    expect(artboardIds()).toEqual([ids.b]);

    const receipt = flushAsRunner(run)!;
    expect(receipt.changes).toHaveLength(3);
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "undone", undone: true, canvas: { restored: [ids.a], notApplied: [ids.c] } });
    expect(artboardIds()).toEqual([ids.a, ids.b].sort());
    expect(store().getSave(saveId)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("a record whose answer was lost (the agent wrote nothing) is not undone, and a removal recorded without clocks needs a confirm", async () => {
    const ids = seed();
    const runId = nextRunId(), run = journaledRunFor(runId);
    const lost = rehearse([ids.a]);
    expect((await record(runId, lost.inverse, { clocks: lost.clocks })).status).toBe(200);
    // Recorded without clocks and never confirmed: kept off the receipt whatever happens on the canvas.
    const unconfirmed = removeAsAgent([ids.c]);
    expect((await record(runId, unconfirmed, { clocks: false, confirm: false })).status).toBe(200);

    const receipt = flushAsRunner(run)!;
    expect(receipt.changes).toEqual([expect.objectContaining({ kind: "canvas", nodeIds: [ids.a], clocks: lost.clocks })]);
    const res = await undo({ receiptId: receipt.id });
    expect(res.body).toMatchObject({ outcome: "undone", canvas: { restored: [], notApplied: [ids.a] } });
    expect(artboardIds()).toEqual([ids.a, ids.b].sort());
  });

  it("crash replay: recovery stores the run's receipt from its journal, and undo restores the removal that reached the canvas and only that", async () => {
    const ids = seed();
    const runId = nextRunId();
    journaledRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    const done = rehearse([ids.c]);
    expect((await record(runId, done.inverse, { clocks: done.clocks })).status).toBe(200);
    applyRemoval(done.update);
    // The next removal is recorded and the server process dies before the agent's write reaches the canvas.
    const cut = rehearse([ids.a]);
    expect((await record(runId, cut.inverse, { clocks: cut.clocks })).status).toBe(200);
    expect(artboardIds()).toEqual([ids.a, ids.b].sort());

    const restarted = crashAndRestart(dir);
    try {
      expect(recoverInterruptedRuns().recovered).toContain(runId);
      const receipt = receipts().get(receiptIdFor(runId))!;
      expect(receipt.changes.map((c) => c.kind ?? c.action)).toEqual(["store", "canvas", "canvas"]);
      // The receipt recovery stored from the journal reads with the shared parser, clocks and all.
      const removal = (r: ReturnType<typeof rehearse>, id: string) => ({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: CANVAS, nodeIds: [id], inverse: JSON.parse(JSON.stringify(r.inverse)), clocks: r.clocks });
      expect(receipt.changes.slice(1).map((ch) => parseAgentChange(ch))).toEqual([{ version: 2, change: removal(done, ids.c) }, { version: 2, change: removal(cut, ids.a) }]);
      removeAsPerson([ids.a]);
      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ outcome: "undone", undone: true, canvas: { restored: [ids.c], notApplied: [ids.a] } });
      expect(artboardIds()).toEqual([ids.b, ids.c].sort());
      expect(store().getSave(saveId)).not.toBeNull();
    } finally {
      restarted.restore();
    }
  });

  it("refuses a record whose clocks could not prove anything (a clock of 0, a bad client id)", async () => {
    const { c } = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const r = rehearse([c]);
    const [client] = Object.keys(r.clocks);
    const bad: Record<string, number>[] = [{ [client!]: 0 }, { "-1": 3 }, { "01": 3 }, { abc: 3 }, {}];
    for (const clocks of bad) {
      const res = await record(runId, r.inverse, { clocks, confirm: false });
      expect(res.status, JSON.stringify(clocks)).toBe(400);
    }
    expect(flush(run).changes).toEqual([]);
  });
});

describe("confirming and cancelling a prepared removal", () => {
  it("confirms only the exact removed nodes, answers a repeat again, and refuses unknown changes", async () => {
    const ids = seed();
    const runId = nextRunId(), run = journaledRunFor(runId);
    const inverse = removeAsAgent([ids.c]);
    const rec = await record(runId, inverse, { clocks: false, confirm: false });
    const changeId = rec.body.changeId as number;
    expect((await confirm(runId, { canvasId: CANVAS, changeId, removed: [ids.c, ids.a] })).status).toBe(409);
    expect((await confirm(runId, { canvasId: CANVAS, changeId, removed: [ids.a] })).status).toBe(409);
    expect((await confirm(runId, { canvasId: CANVAS, changeId, removed: [ids.c, ids.c] })).status).toBe(409);
    expect((await confirm(runId, { canvasId: CANVAS, changeId: changeId + 1000, removed: [ids.c] })).status).toBe(404);
    expect((await confirm(runId, { canvasId: "cv_elsewhere", changeId, removed: [ids.c] })).status).toBe(403);
    expect((await confirm(nextRunId(), { canvasId: CANVAS, changeId, removed: [ids.c] })).status).toBe(404);

    const ok = await confirm(runId, { canvasId: CANVAS, changeId, removed: [ids.c] });
    expect(ok).toEqual({ status: 200, body: { ok: true, confirmed: true, runId, canvasId: CANVAS, changeId } });
    expect(await confirm(runId, { canvasId: CANVAS, changeId, removed: [ids.c] })).toEqual(ok);
    expect((await confirm(runId, { canvasId: CANVAS, changeId, removed: [ids.a] })).status).toBe(409);
    expect((await cancel(runId, { canvasId: CANVAS, changeId })).status).toBe(409);

    const receipt = flushAsRunner(run)!;
    expect(receipt.changes).toEqual([expect.objectContaining({ kind: "canvas", nodeIds: [ids.c] })]);
    // A removal recorded without clocks stays readable to the shared parser, exactly as stored on the receipt.
    expect(parseAgentChange(receipts().get(receipt.id)!.changes[0]!)).toEqual({ version: 2, change: { v: 2, kind: "canvas", action: "remove_nodes", canvasId: CANVAS, nodeIds: [ids.c], inverse: JSON.parse(JSON.stringify(inverse)) } });
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "undone", canvas: { restored: [ids.c], notApplied: [] } });
  });

  it("cancels a prepared removal the run did not carry out, once", async () => {
    const ids = seed();
    const runId = nextRunId(), run = journaledRunFor(runId);
    const r = rehearse([ids.c]);
    const changeId = (await record(runId, r.inverse, { clocks: r.clocks })).body.changeId as number;
    expect((await cancel(runId, { canvasId: CANVAS, changeId: changeId + 1000 })).status).toBe(404);
    expect(await cancel(runId, { canvasId: CANVAS, changeId })).toEqual({ status: 200, body: { ok: true, cancelled: true, durable: true, runId, canvasId: CANVAS, changeId } });
    expect((await cancel(runId, { canvasId: CANVAS, changeId })).status).toBe(404);
    expect((await confirm(runId, { canvasId: CANVAS, changeId, removed: [ids.c] })).status).toBe(404);
    expect(flushAsRunner(run)).toBeNull();
  });

  it.skipIf(!canBreakJournal)("a cancel that cannot be made durable answers 503 kept, and undo settles the kept removal against the canvas", async () => {
    const ids = seed();
    const runId = nextRunId(), run = journaledRunFor(runId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = rehearse([ids.c]);
    const changeId = (await record(runId, r.inverse, { clocks: r.clocks })).body.changeId as number;
    // A person deletes the node first, so the agent writes nothing and cancels. The journal can be neither written,
    // cut back, moved aside nor deleted: where it was and where it would go are both folders that are not empty.
    removeAsPerson([ids.c]);
    const path = run.journal!.path, moved = `${path}.moved`;
    renameSync(path, moved);
    for (const d of [path, `${path}.failed`]) { mkdirSync(d); writeFileSync(join(d, "x"), ""); }
    breakJournal(moved);
    try {
      expect(await cancel(runId, { canvasId: CANVAS, changeId })).toEqual({
        status: 503, body: { ok: false, cancelled: false, kept: true, durable: true, retryable: true, runId, canvasId: CANVAS, changeId, error: expect.stringContaining("stays on the run's receipt") },
      });
    } finally {
      for (const d of [path, `${path}.failed`]) rmSync(d, { recursive: true });
      renameSync(moved, path);
      warn.mockRestore();
    }
    // The change stays on the receipt, as recovery would read it from the journal, and undo restores nothing for it.
    const receipt = flushAsRunner(run)!;
    expect(receipt.changes).toEqual([expect.objectContaining({ kind: "canvas", nodeIds: [ids.c], clocks: r.clocks })]);
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "undone", canvas: { restored: [], notApplied: [ids.c] } });
    expect(artboardIds()).toEqual([ids.a, ids.b].sort());
    expect(stateOf()).toBe(state);
  });
});

describe("the restore passes the sync server's own gate", () => {
  /** An image node whose cached cover is `cover`, as a person's tab placed it, removed by the run and on its receipt. */
  async function coverReceipt(cover: (media: { root: string; path: string }) => string) {
    const media = { root: "store" as const, path: "u/card.png" };
    store().putItem({ ...FIXTURES.image, id: "fx-undo-cover", title: "Undo canvas cover", cover: { media, width: 4, height: 5 } } as StashItem);
    const node = editDoc((d) => placeItem(d, { itemId: "fx-undo-cover", itemKind: "image", x: 0, y: 0, cache: { cover: cover(media) } }, "local-user"));
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([node]))).status).toBe(200);
    return { node, receipt: flush(run) };
  }

  it("open mode: restores an item node whose cover is the open media path", async () => {
    const { node, receipt } = await coverReceipt((m) => mediaUrl(m as never, { workspaceId: "personal" }, "open"));
    expect(nodes().artboards[node]).toBeUndefined();
    const res = await undo({ receiptId: receipt.id });
    expect(res.body).toMatchObject({ outcome: "undone", canvas: { restored: [node] } });
    expect((nodes().artboards[node] as { cache: { cover: string } }).cache.cover).toMatch(/^\/media\//);
  });

  it("open mode: refuses a cover under a workspace path, as the sync server does, writing nothing", async () => {
    const { node, receipt } = await coverReceipt((m) => mediaUrl(m as never, { workspaceId: "personal" }, "google"));
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "canvas_node", id: node, code: "unsupported", message: expect.stringMatching(/cover does not belong to item/) })]);
    expect(stateOf()).toBe(state);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
  });
});

describe("Astra review of 853672e", () => {
  /** A run that saved image b to a fresh board and then removed a frame's layer; a person's later save follows it. */
  async function addedSaveAndLayerReceipt() {
    const { frame, layer } = frameWithLayer();
    putImage("fx-undo-b"); putImage("fx-undo-c");
    const runId = nextRunId(), run = liveRunFor(runId);
    const boardId = store().createBoard({ title: uniq("Put back board") }).id;
    const { saves: [added], change } = addSavesWithChange(store(), boardId, ["fx-undo-b"]);
    expect(recordRunChange(runId, change, "Added a save")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    // After the run a person saves image c, then moves the run's save past it: its key is no longer the run's.
    const [later] = store().addSaves(boardId, ["fx-undo-c"]);
    store().moveSave(added!.id, later!.id, null);
    const moved = readSaveRow(store(), added!.id)!;
    expect(moved.order).not.toBe(change.rows.saves[0]!.after!.order);
    expect(store().listSaves(boardId).map((x) => x.id)).toEqual([later!.id, added!.id]);
    return { frame, layer, boardId, added: added!, later: later!, moved, receipt };
  }

  it("item 1: a refused resume puts the save back where the person left it, not where the run did", async () => {
    const { frame, layer, boardId, added, later, moved, receipt } = await addedSaveAndLayerReceipt();
    const frameLeft = leftOf(frame);
    peer.script = ["drop", "ok"];
    peer.beforeOpen = (open) => { if (open === 2) editDoc((d) => setBounds(d, frame, { left: frameLeft + 30 }, "local-user")); };
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false });
    expect(res.body.conflicts[0]).toMatchObject({ id: layer, code: "changed" });
    expect(readSaveRow(store(), added.id)).toEqual(moved);
    expect(store().listSaves(boardId).map((x) => x.id)).toEqual([later.id, added.id]);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("item 1: the pending record keeps the rows as they were before the undo, through a restart", async () => {
    const { frame, layer, boardId, added, later, moved, receipt } = await addedSaveAndLayerReceipt();
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(store().getSave(added.id)).toBeNull();
    expect(pendingOf(receipt.id)).toMatchObject({ exact: true, putBack: [expect.objectContaining({ kind: "store", action: "add_saves" })] });

    const restarted = crashAndRestart(dir);
    try {
      editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused", pending: false });
      expect(readSaveRow(store(), added.id)).toEqual(moved);
      expect(store().listSaves(boardId).map((x) => x.id)).toEqual([later.id, added.id]);
      expect(pendingOf(receipt.id)).toBeNull();
    } finally {
      restarted.restore();
    }
  });

  it("item 5 (Astra 256c1be, 3): an unreadable pending record never sends the restore again: refused, with the record kept", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    expect(store().getSave(saveId)).not.toBeNull();
    // Another version's record (or a damaged one) stands in its place.
    expect(receipts().beginUndo(receipt.id, { v: 9, at: "", canvasId: "" })).toBe(true);
    const state = stateOf();

    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ preview: true, undoable: false, pending: true });
    expect(preview.body.conflicts).toContainEqual(expect.objectContaining({ entity: "receipt", id: receipt.id, code: "unsupported" }));
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "receipt", id: receipt.id, code: "unsupported" }));
    expect(stateOf()).toBe(state);
    expect(Object.keys(nodes().artboards)).not.toContain(ids.c);
    const save = store().getSave(saveId)!;
    expect(store().listSaves(save.boardId).filter((x) => x.itemId === save.itemId)).toHaveLength(1);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toEqual({ v: 9, at: "", canvasId: "" });
  });

  it("Astra 256c1be, 3: a delivered restore whose node a person removed since is never brought back by an unreadable record", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    peer.script = ["lost-ack", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [ids.c] });
    editDoc((d) => void removeNodesAutonomously(d, [ids.c], "local-user", { ownerAutonomy: true }));
    const newer = { ...pendingOf(receipt.id)!, v: 2 };
    expect(receipts().beginUndo(receipt.id, newer)).toBe(true);
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(stateOf()).toBe(state);
    expect(Object.keys(nodes().artboards)).not.toContain(ids.c);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toEqual(newer);
  });

  it("an unreadable record finishes only on a canvas that holds everything its restore would put back, and sends nothing", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    peer.script = ["lost-ack", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    expect(receipts().beginUndo(receipt.id, { v: 9 })).toBe(true);
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "undone", canvas: { resumed: true, redelivered: false } });
    expect(stateOf()).toBe(state);
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("Astra 256c1be, 4: clocks that prove nothing (a clock of 0, or none) never count as delivered", async () => {
    const { ids, saveId, receipt } = await saveAndNodeReceipt();
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    const record = pendingOf(receipt.id)!;
    for (const update of [{ "123": 0 }, {}]) {
      expect(receipts().beginUndo(receipt.id, { ...record, update })).toBe(true);
      const state = stateOf();
      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
      expect(stateOf()).toBe(state);
      expect(Object.keys(nodes().artboards)).not.toContain(ids.c);
      expect(store().getSave(saveId)).not.toBeNull();
      expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
      expect(pendingOf(receipt.id)).toEqual({ ...record, update });
    }
    const d = loadDoc();
    try {
      expect([holdsUpdate(d, {}), holdsUpdate(d, { "123": 0 }), holdsUpdate(d, { [String(d.clientID)]: -1 })]).toEqual([false, false, false]);
    } finally { d.destroy(); }
    expect(UndoPendingSchema.safeParse({ ...record, update: { "123": 0 } }).success).toBe(false);
    expect(UndoPendingSchema.safeParse({ ...record, update: {} }).success).toBe(false);
    expect(UndoPendingSchema.safeParse(record).success).toBe(true);
    // An update that writes nothing could prove nothing later, so it is never sent; one that writes can.
    const empty = new Y.Doc(), wrote = createCanvasDoc();
    try {
      placeItem(wrote, { itemId: "fx-undo-a", itemKind: "image", x: 0, y: 0 }, "local-user");
      expect([provesDelivery(Y.encodeStateAsUpdate(empty)), provesDelivery(Y.encodeStateAsUpdate(wrote))]).toEqual([false, true]);
    } finally { empty.destroy(); wrote.destroy(); }
  });

  it("Astra 256c1be, 2: a refused resume never puts back a row a person touched since the undo, even only moved; the undo stays pending", async () => {
    const { frame, layer } = frameWithLayer();
    putImage("fx-undo-b");
    const runId = nextRunId(), run = liveRunFor(runId);
    const boardId = store().createBoard({ title: uniq("Undo canvas board") }).id;
    const [mine, other] = store().addSaves(boardId, ["fx-undo-a", "fx-undo-b"]);
    const { change } = removeSavesWithChange(store(), [mine!.id]);
    expect(recordRunChange(runId, change, "Removed a save")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(store().listSaves(boardId).map((x) => x.id)).toEqual([mine!.id, other!.id]);
    // The person moves the save the undo just put back (a0 to after the other), and then moves the frame.
    store().moveSave(mine!.id, other!.id, null);
    const moved = readSaveRow(store(), mine!.id)!;
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const state = stateOf(), held = pendingOf(receipt.id);

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(res.body.conflicts[0]).toMatchObject({ id: layer, code: "changed" });
    expect(readSaveRow(store(), mine!.id)).toEqual(moved);
    expect(store().listSaves(boardId).map((x) => x.id)).toEqual([other!.id, mine!.id]);
    expect(stateOf()).toBe(state);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toEqual(held);
  });

  it("item 5: an unreadable pending record whose canvas changed stays pending and is never put back or reported undone", async () => {
    const { frame, layer } = frameWithLayer();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    expect(receipts().beginUndo(receipt.id, { v: 9 })).toBe(true);
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const state = stateOf();

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(receipts().undoPending(receipt.id)).toEqual({ v: 9 });
  });
});

describe("Astra review of 1538ed1", () => {
  const settle = () => new Promise((r) => setTimeout(r, 15));
  /**
   * A run that moved one save (after x, or after x and then after y), then removed it, then a frame's layer; the undo
   * is left pending with its store half reverted (the save back at its first key).
   */
  async function movedThenRemovedPending(moves: "once" | "twice") {
    const { frame, layer } = frameWithLayer();
    putImage("fx-undo-b"); putImage("fx-undo-c");
    const boardId = store().createBoard({ title: uniq("Moved save board") }).id;
    const [s, x, y] = store().addSaves(boardId, ["fx-undo-a", "fx-undo-b", "fx-undo-c"]);
    const runId = nextRunId(), run = liveRunFor(runId);
    for (const after of moves === "twice" ? [x!, y!] : [y!]) {
      expect(recordRunChange(runId, moveSaveWithChange(store(), s!.id, after.id, null).change, "Moved a save")).toBe(true);
    }
    expect(recordRunChange(runId, removeSavesWithChange(store(), [s!.id]).change, "Removed a save")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(store().listSaves(boardId).map((v) => v.id)).toEqual([s!.id, x!.id, y!.id]);
    await settle();
    return { frame, layer, boardId, s: s!, x: x!, y: y!, receipt };
  }
  /** The save states the put back would pass through on the way back (each change's `before`). */
  const throughStates = (receiptId: string) =>
    (pendingOf(receiptId) as { putBack: { rows: { saves: { before: unknown }[] } }[] }).putBack.flatMap((c) => c.rows.saves.map((d) => d.before));

  for (const [moves, to] of [["once", "y"], ["twice", "x"]] as const) {
    it(`blocker 1 (moved ${moves}, then removed): a person who moves the save to a key the chain passes through is never mistaken for a put back; the undo stays pending`, async () => {
      const { frame, layer, boardId, s, x, y, receipt } = await movedThenRemovedPending(moves);
      // The person moves the save the undo put back after ${to}, which is exactly where the run had it in between, then moves the frame.
      store().moveSave(s.id, (to === "y" ? y : x).id, null);
      const moved = readSaveRow(store(), s.id)!;
      // The same row on the same key in every column but its order change (placedBy, #11 d48518e), which the move made new.
      const unplaced = (r: unknown) => { const { placedBy: _p, ...rest } = r as Record<string, unknown>; return rest; };
      expect(throughStates(receipt.id).filter((r) => r !== null).map(unplaced)).toContainEqual(unplaced(moved));
      expect(throughStates(receipt.id)).not.toContainEqual(moved);
      editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
      const state = stateOf(), held = pendingOf(receipt.id), order = store().listSaves(boardId).map((v) => v.id);

      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
      expect(res.body.conflicts[0]).toMatchObject({ id: layer, code: "changed" });
      expect(readSaveRow(store(), s.id)).toEqual(moved);
      expect(store().listSaves(boardId).map((v) => v.id)).toEqual(order);
      expect(stateOf()).toBe(state);
      expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
      expect(pendingOf(receipt.id)).toEqual(held);
    });
  }

  it("blocker 1, variant: a person who moves the save anywhere else is kept too, and with no person's edit the whole chain is put back", async () => {
    const first = await movedThenRemovedPending("twice");
    store().moveSave(first.s.id, first.y.id, null);
    const moved = readSaveRow(store(), first.s.id)!;
    editDoc((d) => setBounds(d, first.frame, { left: leftOf(first.frame) + 30 }, "local-user"));
    expect((await undo({ receiptId: first.receipt.id })).body).toMatchObject({ outcome: "refused-pending", pending: true });
    expect(readSaveRow(store(), first.s.id)).toEqual(moved);

    // Untouched rows: the chain (two moves, then the removal) is replayed whole, so the save is removed again.
    const second = await movedThenRemovedPending("twice");
    editDoc((d) => setBounds(d, second.frame, { left: leftOf(second.frame) + 30 }, "local-user"));
    const res = await undo({ receiptId: second.receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    expect(store().getSave(second.s.id)).toBeNull();
    expect(store().listSaves(second.boardId).map((v) => v.id)).toEqual([second.x.id, second.y.id]);
    expect(receipts().get(second.receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(second.receipt.id)).toBeNull();
  });

  /** A run that renamed one board twice, then removed a frame's layer; the undo is left pending (the first title back). */
  async function renamedTwicePending() {
    const { frame, layer } = frameWithLayer();
    const boardId = store().createBoard({ title: uniq("Original title") }).id;
    const original = readBoardRow(store(), boardId)!;
    const runId = nextRunId(), run = liveRunFor(runId), titles = [uniq("First rename"), uniq("Second rename")];
    for (const title of titles) {
      await settle();
      expect(recordRunChange(runId, updateBoardWithChange(store(), boardId, { title })!.change, "Renamed a board")).toBe(true);
    }
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(readBoardRow(store(), boardId)!.title).toBe(original.title);
    await settle();
    return { frame, layer, boardId, titles, receipt };
  }

  it("blocker 2: two renames of one board are put back whole after a refused resume; the replay's own fresh stamps never refuse it", async () => {
    const { frame, layer, boardId, titles, receipt } = await renamedTwicePending();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    expect(res.body.conflicts[0]).toMatchObject({ id: layer, code: "changed" });
    expect(readBoardRow(store(), boardId)!.title).toBe(titles[1]);
    expect(stateOf()).toBe(state);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("blocker 2: a person's rename of that board since the undo is kept, and the undo stays pending", async () => {
    const { frame, boardId, receipt } = await renamedTwicePending();
    const mine = uniq("Person's title");
    store().updateBoard(boardId, { title: mine });
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const held = pendingOf(receipt.id);
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(readBoardRow(store(), boardId)!.title).toBe(mine);
    expect(pendingOf(receipt.id)).toEqual(held);
  });

  it("blocker 3: every connection that may send a restore asks the sync server for exact restores, first send and resume alike", async () => {
    const { ids, receipt } = await saveAndNodeReceipt();
    peer.script = ["drop", "ok"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "undone", canvas: { resumed: true, redelivered: true } });
    expect(peer.modes).toEqual(["restores", "restores"]);
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
  });

  it("blocker 3: a restore the sync server refuses (another peer restored the node and removed it again first) is never reported undone; the node stays removed", async () => {
    const ids = seed();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId, change } = runRemovesSave(runId);
    const inverse = removeAsAgent([ids.c]);
    expect((await record(runId, inverse)).status).toBe(200);
    const receipt = flush(run);
    // Before the restore reaches the server, another peer puts node c back and removes it again.
    peer.duringAck = () => editDoc((d) => {
      expect(restoreRemovedNodes(d, inverse, "local-user").status).toBe("restored");
      expect(removeNodesAutonomously(d, [ids.c], "local-user", { ownerAutonomy: true }).refused).toEqual([]);
    });
    peer.script = ["refused", "ok"];
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "canvas_node", id: ids.c, code: "missing", message: expect.stringMatching(/^node-removed-again: /) }));
    expect(peer.modes).toEqual(["restores", "restores"]);
    expect(Object.keys(nodes().artboards)).not.toContain(ids.c);
    // The exact store half was put back: the run's removed save is removed again, and the receipt is whole.
    expect(store().getSave(saveId)).toBeNull();
    expect(change.rows.saves[0]!.before).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("blocker 3: a refused restore whose next connection fails stays pending, and is planned again (and refused) on the canvas as it is", async () => {
    const { frame, layer } = frameWithLayer();
    const runId = nextRunId(), run = liveRunFor(runId);
    const { saveId } = runRemovesSave(runId);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    // The frame moves before the restore reaches the server; the server refuses it, and the reconnect fails.
    peer.duringAck = () => editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    peer.script = ["refused", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", pending: true });
    const state = stateOf();
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false });
    expect(res.body.conflicts[0]).toMatchObject({ id: layer, code: "changed" });
    expect(stateOf()).toBe(state);
    expect(store().getSave(saveId)).toBeNull();
    expect(peer.modes).toEqual(["restores", "restores", "restores"]);
  });

  it("resuming with a trash entry the undo under way did not restore is refused with nothing written; without it, the undo finishes", async () => {
    const live = putImage("fx-undo-occupied");
    const occupied = receipts().trashEntity("item", live.id, { item: { ...live, title: "Deleted title" } });
    const { ids, receipt } = await saveAndNodeReceipt();
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    const held = pendingOf(receipt.id), state = stateOf(), opens = peer.opens;

    const preview = await undo({ receiptId: receipt.id, trashId: occupied.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false, pending: true });
    expect(preview.body.conflicts).toEqual([expect.objectContaining({ entity: "change", id: `trash:${occupied.id}`, code: "unsupported" })]);
    const res = await undo({ receiptId: receipt.id, trashId: occupied.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false, unconfirmedNodeIds: [ids.c] });
    expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "change", id: `trash:${occupied.id}`, code: "unsupported" })]);
    expect([store().getItem(live.id)?.title, receipts().getTrash(occupied.id)?.restoredAt]).toEqual([live.title, null]);
    expect([stateOf(), pendingOf(receipt.id), peer.opens]).toEqual([state, held, opens]);

    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "undone", canvas: { resumed: true } });
    expect(receipts().getTrash(occupied.id)?.restoredAt).toBeNull();
  });

  it("a resume that names the trash entry its own undo restored finishes it, and the entry is restored once", async () => {
    const gone = putImage("fx-undo-trashed");
    expect(store().deleteItem(gone.id)).not.toBeNull();
    const trash = receipts().trashEntity("item", gone.id, { item: gone });
    const { ids, receipt } = await saveAndNodeReceipt();
    // Both the first send and the resume in the same request are lost: the resume's re-planned record keeps the entry.
    peer.script = ["drop", "drop"];
    expect((await undo({ receiptId: receipt.id, trashId: trash.id })).body).toMatchObject({ outcome: "pending" });
    expect(pendingOf(receipt.id)).toMatchObject({ trashId: trash.id, exact: false });
    const restoredAt = receipts().getTrash(trash.id)?.restoredAt;
    expect(restoredAt).not.toBeNull();
    expect(store().getItem(gone.id)).not.toBeNull();

    const res = await undo({ receiptId: receipt.id, trashId: trash.id });
    expect(res.body).toMatchObject({ outcome: "undone", canvas: { resumed: true, redelivered: true } });
    expect(Object.keys(nodes().artboards)).toContain(ids.c);
    expect(receipts().getTrash(trash.id)?.restoredAt).toBe(restoredAt);
  });
});

describe("Astra review of 853672e, item 4: a receipt that removed nodes from a canvas and deleted or created it", () => {
  /** The run removes node c from the canvas and then deletes (or created) the canvas itself, as its routes record it. */
  async function removalAndCanvasChange(action: "delete_canvas" | "create_canvas") {
    const ids = seed();
    if (!store().listCanvasSummaries().some((x) => x.id === CANVAS)) store().registerCanvas(CANVAS, "Undo canvas");
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await record(runId, removeAsAgent([ids.c]))).status).toBe(200);
    if (action === "delete_canvas") {
      expect(store().deleteCanvas(CANVAS)).toBe(true);
      const trash = receipts().trashEntity("canvas", CANVAS, { id: CANVAS, title: "Undo canvas" });
      expect(recordRunChange(runId, { action, trashId: trash.id, canvasId: CANVAS, title: "Undo canvas" }, "Deleted the canvas")).toBe(true);
    } else {
      expect(recordRunChange(runId, { action, canvasId: CANVAS, title: "Undo canvas" }, "Created the canvas")).toBe(true);
    }
    return { ids, receipt: flush(run) };
  }

  for (const action of ["delete_canvas", "create_canvas"] as const) {
    it(`${action}: refused as unsupported before anything is written, preview included`, async () => {
      const { ids, receipt } = await removalAndCanvasChange(action);
      const live = () => store().listCanvasSummaries().some((x) => x.id === CANVAS);
      const before = { state: stateOf(), live: live(), opens: peer.opens };
      try {
        const preview = await undo({ receiptId: receipt.id }, "?preview=1");
        expect(preview.body).toMatchObject({ preview: true, undoable: false });
        const res = await undo({ receiptId: receipt.id });
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ outcome: "refused", undone: false, canvasRestoreSent: false });
        expect(res.body.conflicts).toEqual([expect.objectContaining({ entity: "change", id: `canvas:${CANVAS}`, code: "unsupported" })]);
        // Nothing moved: the canvas is as the run left it, the node stays removed, the sync server was never opened,
        // and the receipt is whole with no pending record.
        expect({ state: stateOf(), live: live(), opens: peer.opens }).toEqual(before);
        expect(Object.keys(nodes().artboards)).not.toContain(ids.c);
        expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
        expect(pendingOf(receipt.id)).toBeNull();
      } finally {
        if (!live()) store().restoreCanvas(CANVAS);
      }
    });
  }
});

describe("review of 99d86ba", () => {
  it("finding 3: a merge and then a rename of its target are put back whole after a refused resume; the merge revert's own restamp of the target is not a person's edit", async () => {
    const { frame, layer } = frameWithLayer();
    const ids = Array.from({ length: 70 }, (_, i) => `fx-undo-merge-${i}`);
    for (const id of ids) putImage(id);
    const target = store().createBoard({ title: uniq("Merge target") }).id, source = store().createBoard({ title: uniq("Merge source") }).id;
    store().addSaves(source, ids);
    const runId = nextRunId(), run = liveRunFor(runId), title = uniq("Merged and renamed");
    expect(recordRunChange(runId, mergeBoardsWithChange(store(), target, { sourceIds: [source], deleteSources: true }).change, "Merged boards")).toBe(true);
    expect(recordRunChange(runId, updateBoardWithChange(store(), target, { title })!.change, "Renamed a board")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    clock.apart = true;
    try {
      // The rename is reverted first, then the merge, which stamps the target once more.
      peer.script = ["drop", "down"];
      expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
      expect(store().listSaves(source)).toHaveLength(70);
      expect(readBoardRow(store(), target)!.title).not.toBe(title);
      editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
      const state = stateOf();

      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
      expect(res.body.conflicts[0]).toMatchObject({ id: layer, code: "changed" });
      expect(readBoardRow(store(), target)!.title).toBe(title);
      expect(readBoardRow(store(), source)).toBeNull();
      expect(store().listSaves(target)).toHaveLength(70);
      expect(stateOf()).toBe(state);
      expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
      expect(pendingOf(receipt.id)).toBeNull();
    } finally { clock.apart = false; }
  });

  it("warning B (review of #11 at 65dbc2c): a refused resume puts back the picks the change named, and keeps the pick the undo only renumbered in its place", async () => {
    const { frame, layer } = frameWithLayer();
    const [a, b, c, x] = ["a", "b", "c", "x"].map((k) => putImage(`fx-undo-pick-${k}`).id) as [string, string, string, string];
    const picks = new PickStore(store());
    picks.clear(CANVAS);
    for (const id of [a, b, c]) picks.add(CANVAS, { itemId: id });
    const order = () => readCanvasPickRows(store(), CANVAS).map((p) => [p.itemId, p.ord]);
    const runId = nextRunId(), run = liveRunFor(runId);
    expect(recordRunChange(runId, updatePicksWithChange(store(), CANVAS, (w) => { w.remove(b); w.remove(c); }).change, "Removed picks")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    // A person picks x after the run.
    picks.add(CANVAS, { itemId: x });
    expect(order()).toEqual([[a, 0], [x, 1]]);

    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(order()).toEqual([[a, 0], [b, 1], [c, 2], [x, 3]]);
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));

    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    // Since #11 d48518e a put-back names only the rows its revert owns: x, which the undo only re-keyed to keep its
    // place after the picks it brought back, keeps that key, after a as before.
    expect(order()).toEqual([[a, 0], [x, 3]]);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    picks.clear(CANVAS);
  });

  it("blocker 2 (review of #11 at ae34573): a refused resume keeps every pick as it was, identity and order change included, so a later run's reorder still undoes", async () => {
    const { frame, layer } = frameWithLayer();
    const [a, b, c, d, x, y] = ["a", "b", "c", "d", "x", "y"].map((k) => putImage(`fx-undo-hist-${k}`).id) as [string, string, string, string, string, string];
    const picks = new PickStore(store());
    picks.clear(CANVAS);
    for (const id of [a, b, c, d]) picks.add(CANVAS, { itemId: id });
    const order = () => readCanvasPickRows(store(), CANVAS).map((p) => [p.itemId, p.ord]);
    /** Every pick row whole: identity and order change (placedBy, #11 d48518e) included; lane 1's undo reads order changes from these alone. */
    const history = () => readCanvasPickRows(store(), CANVAS);
    // Run 1 removes A and B and a layer; run 2 removes C and D; a person picks X and Y; run 3 reorders them to Y X.
    const run1 = nextRunId(), live1 = liveRunFor(run1);
    expect(recordRunChange(run1, updatePicksWithChange(store(), CANVAS, (w) => { w.remove(a); w.remove(b); }).change, "Removed picks")).toBe(true);
    expect((await record(run1, removeAsAgent([layer]))).status).toBe(200);
    const first = flush(live1);
    const run2 = nextRunId(), live2 = liveRunFor(run2);
    expect(recordRunChange(run2, updatePicksWithChange(store(), CANVAS, (w) => { w.remove(c); w.remove(d); }).change, "Removed picks")).toBe(true);
    const second = flush(live2);
    for (const id of [x, y]) picks.add(CANVAS, { itemId: id });
    const run3 = nextRunId(), live3 = liveRunFor(run3);
    expect(recordRunChange(run3, updatePicksWithChange(store(), CANVAS, (w) => w.reorder([y, x].map((itemId) => ({ itemId })))).change, "Reordered picks")).toBe(true);
    const third = flush(live3);
    expect((await undo({ receiptId: second.id })).status).toBe(200);
    const was = { order: order(), history: history() };
    expect(was.order).toEqual([[c, 0], [d, 1], [y, 2], [x, 3]]);
    expect((await undo({ receiptId: third.id }, "?preview=1")).body).toMatchObject({ preview: true, ok: true, undoable: true, conflicts: [] });

    // Run 1's undo is delivered nowhere, the frame moves, and the resume is refused: the store half is put back.
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: first.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    editDoc((doc) => setBounds(doc, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const res = await undo({ receiptId: first.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    // The picks are as they were, in the same order, with their identities and order changes, so run 3's reorder still
    // undoes cleanly. Their keys moved on by the two picks the undo brought back and the put-back took off again: since
    // #11 d48518e a put-back names only the rows its revert owns, and those it only re-keyed keep their order change.
    const unkeyed = (rows: readonly { ord: number }[]) => rows.map(({ ord: _, ...r }) => r);
    expect(unkeyed(history())).toEqual(unkeyed(was.history));
    expect(order().map(([id]) => id)).toEqual(was.order.map(([id]) => id));
    expect((await undo({ receiptId: third.id }, "?preview=1")).body).toMatchObject({ preview: true, ok: true, undoable: true, conflicts: [] });
    expect((await undo({ receiptId: third.id })).status).toBe(200);
    picks.clear(CANVAS);
  });
});

describe("Devin's 03:25 notes for #5 (review of #11 at 07e45e5)", () => {
  const picks = () => new PickStore(store());
  const order = () => readCanvasPickRows(store(), CANVAS).map((p) => [p.itemId, p.ord]);
  /** Every pick row whole: identity and order change (placedBy) included, which is all lane 1's undo reads order from (#11 d48518e). */
  const history = () => readCanvasPickRows(store(), CANVAS);
  /** Records `write`'s change and a layer removal on one run, and returns its receipt. */
  async function runWith(write: () => StoreAgentChange, layer: string): Promise<AgentReceipt> {
    const runId = nextRunId(), run = liveRunFor(runId);
    expect(recordRunChange(runId, write(), "Changed")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    return flush(run);
  }
  /** Undoes a receipt with its restore dropped and the canvas down, then moves the frame so the resume is refused. */
  async function dropAndMove(receipt: AgentReceipt, frame: string, layer: string, between?: () => void) {
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    between?.();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    return undo({ receiptId: receipt.id });
  }

  it("a reorder whose undo writes no row leaves every pick as it was after a refused resume, identity and order change included", async () => {
    const { frame, layer } = frameWithLayer();
    const [a, b] = ["a", "b"].map((k) => putImage(`fx-undo-hist-only-${k}`).id) as [string, string];
    picks().clear(CANVAS);
    for (const id of [a, b]) picks().add(CANVAS, { itemId: id });
    // Run 1 removes A; run 2 moves B to 0 and removes a layer. Undoing run 1 puts A back and moves B on, so undoing
    // run 2's reorder finds B where it goes and writes no row: its put-back is empty and left out.
    const runId = nextRunId(), run = liveRunFor(runId);
    expect(recordRunChange(runId, updatePicksWithChange(store(), CANVAS, (w) => { w.remove(a); }).change, "Removed a pick")).toBe(true);
    const first = flush(run);
    const second = await runWith(() => updatePicksWithChange(store(), CANVAS, (w) => w.reorder([{ itemId: b }])).change, layer);
    expect((await undo({ receiptId: first.id })).status).toBe(200);
    const was = { order: order(), history: history() };
    expect(was.order).toEqual([[a, 0], [b, 1]]);

    const res = await dropAndMove(second, frame, layer);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    expect({ order: order(), history: history() }).toEqual(was);
    expect(receipts().get(second.id)?.undoneAt).toBeNull();
    picks().clear(CANVAS);
  });

  it("a person's pick placed since the undo in a position the put-back writes refuses the put-back; the undo stays pending and nothing is tied", async () => {
    const { frame, layer } = frameWithLayer();
    const [a, b, x] = ["a", "b", "x"].map((k) => putImage(`fx-undo-taken-${k}`).id) as [string, string, string];
    picks().clear(CANVAS);
    picks().add(CANVAS, { itemId: a });
    // The run picks B (A0 B1). Its undo takes B off; a person then picks X, which goes to 1, where B goes back.
    const receipt = await runWith(() => updatePicksWithChange(store(), CANVAS, (w) => { w.add({ itemId: b }); }).change, layer);
    expect(order()).toEqual([[a, 0], [b, 1]]);
    const res = await dropAndMove(receipt, frame, layer, () => {
      expect(order()).toEqual([[a, 0]]);
      picks().add(CANVAS, { itemId: x });
      expect(order()).toEqual([[a, 0], [x, 1]]);
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(order()).toEqual([[a, 0], [x, 1]]);
    expect(pendingOf(receipt.id)).not.toBeNull();
    picks().clear(CANVAS);
  });

  it("the same with saves: a person's save given the key a put-back writes refuses it", async () => {
    const { frame, layer } = frameWithLayer();
    for (const k of ["a", "b", "x"]) putImage(`fx-undo-taken-save-${k}`);
    const boardId = store().createBoard({ title: uniq("Taken keys") }).id;
    const [a] = store().addSaves(boardId, ["fx-undo-taken-save-a"]);
    const listed = () => readBoardSaveRows(store(), boardId).map((r) => [r.itemId, r.order]);
    const receipt = await runWith(() => addSavesWithChange(store(), boardId, ["fx-undo-taken-save-b"]).change, layer);
    const bKey = listed()[1]![1];
    const res = await dropAndMove(receipt, frame, layer, () => {
      store().addSaves(boardId, ["fx-undo-taken-save-x"]);
      expect(listed()).toEqual([[a!.itemId, a!.order], ["fx-undo-taken-save-x", bKey]]);
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(listed()).toEqual([[a!.itemId, a!.order], ["fx-undo-taken-save-x", bKey]]);
  });

  it("a pending put-back written by an earlier build (with order history, or without the digests of the rows it left or the positions it found taken) is never replayed", async () => {
    for (const strip of ["orderHistory", "putBackTaken", "putBackLeft"] as const) {
      const { frame, layer } = frameWithLayer();
      const [a, b] = ["a", "b"].map((k) => putImage(`fx-undo-legacy-pb-${strip}-${k}`).id) as [string, string];
      picks().clear(CANVAS);
      picks().add(CANVAS, { itemId: a });
      const receipt = await runWith(() => updatePicksWithChange(store(), CANVAS, (w) => { w.add({ itemId: b }); }).change, layer);
      const res = await dropAndMove(receipt, frame, layer, () => {
        const stored = pendingOf(receipt.id) as Record<string, unknown> & { putBack: Record<string, unknown>[] };
        const old = strip === "orderHistory"
          ? { ...stored, putBack: stored.putBack.map((c) => ({ ...c, orderHistory: [] })) }
          : Object.fromEntries(Object.entries(stored).filter(([k]) => k !== strip));
        expect(receipts().beginUndo(receipt.id, old)).toBe(true);
      });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
      // Only the record lane 1 cannot read is named: the two digests are this route's own (WARN 4, review of #5 at 244d71b).
      const named = res.body.conflicts.filter((c: { id: string }) => c.id === "put-back");
      if (strip === "orderHistory") expect(named).toEqual([expect.objectContaining({ code: "unsupported", message: expect.stringContaining("order history") })]);
      else expect(named).toEqual([]);
      expect(order()).toEqual([[a, 0]]);
      picks().clear(CANVAS);
    }
  });
});

// Shared by the reviews of 2f8a86f and e774078.
/** A request from another web worker: a process of its own, whose set of receipts under way this one does not share. */
async function fromOtherWorker<T>(fn: () => Promise<T>): Promise<T> {
  const inFlight = (globalThis as Record<symbol, Set<string> | undefined>)[Symbol.for("stash.agent-undo.in-flight")];
  const held = [...(inFlight ?? [])];
  inFlight?.clear();
  try { return await fn(); } finally { for (const id of held) inFlight?.add(id); }
}
/** A receipt whose run removed a save of image a and the layer of a frame. */
async function layerReceipt() {
  const { frame, layer } = frameWithLayer();
  const runId = nextRunId(), run = liveRunFor(runId);
  const { saveId } = runRemovesSave(runId);
  expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
  return { frame, layer, saveId, receipt: flush(run) };
}
const outcomes = (answers: Awaited<ReturnType<typeof undo>>[]) => answers.map((a) => [a.status, a.body.outcome]);
/** A frame layer showing an image of its own, which the run deletes (its only save goes with it) along with the layer. */
async function shownItemReceipt() {
  const id = `fx-undo-shown-${++seq}`, item = putImage(id), media = (item.payload as { media: { root: "store"; path: string } }).media;
  const { frame, layer } = editDoc((d) => {
    const f = createFrame(d, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "local-user");
    return { frame: f, layer: addLayer(d, { frameId: f, itemId: id, itemKind: "image", media, mediaKind: "image", x: 10, y: 10, width: 100, height: 100 }, "local-user") };
  });
  const runId = nextRunId(), run = liveRunFor(runId);
  const boardId = store().createBoard({ title: uniq("Undo canvas shown") }).id;
  const [save] = store().addSaves(boardId, [id]);
  const preview = await batchRoute.POST(req("/api/saves/batch", { action: "previewDelete", boardId, saveIds: [save!.id] }));
  const { confirmation } = (await preview.json()) as { confirmation: string };
  expect((await batchRoute.POST(req("/api/saves/batch", { action: "delete", boardId, saveIds: [save!.id], confirmation }, runHeader(runId)))).status).toBe(200);
  expect(store().getItem(id)).toBeNull();
  expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
  const receipt = flush(run);
  peer.script = ["drop", "down"];
  expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
  expect(store().getItem(id)).not.toBeNull();
  return { id, frame, layer, receipt };
}

describe("review of #5 at 2f8a86f (04:27)", () => {
  it("blocker 1: while one worker's restore is on its way, another worker's resume is busy and writes nothing; the first finishes the undo whole", async () => {
    const { layer, saveId, receipt } = await layerReceipt();
    const others: Awaited<ReturnType<typeof undo>>[] = [];
    peer.script = ["ok", "refused", "ok"];
    // A's update has left and not reached the canvas: B, another worker, resumes the receipt.
    peer.beforeDelivery = async () => {
      others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
      // A's update arrives, and before its confirmation does, a person moves the restored layer and B tries again.
      peer.duringAck = async () => {
        editDoc((d) => setBounds(d, layer, { left: leftOf(layer) + 40 }, "local-user"));
        others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
      };
    };
    const first = await undo({ receiptId: receipt.id });
    expect(first).toMatchObject({ status: 200, body: { outcome: "undone", undone: true } });
    expect(outcomes(others)).toEqual([[409, "busy"], [409, "busy"]]);
    expect(peer.opens).toBe(1);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(layer);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("blocker 1: once the first worker's attempt has run out another may resume, and the first one's update arriving late still finishes the undo, never a put-back", async () => {
    const { layer, saveId, receipt } = await layerReceipt();
    const others: Awaited<ReturnType<typeof undo>>[] = [];
    peer.script = ["ok", "refused", "ok"];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      peer.beforeDelivery = async () => {
        vi.setSystemTime(Date.now() + ATTEMPT_LEASE_MS + 1);
        // B's restore, planned without A's, is refused by the server: B's record now names B's update, A's kept as earlier.
        others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
        expect(pendingOf(receipt.id)).toMatchObject({ earlier: [expect.any(Object)] });
        peer.duringAck = async () => {
          editDoc((d) => setBounds(d, layer, { left: leftOf(layer) + 40 }, "local-user"));
          others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
        };
      };
      const first = await undo({ receiptId: receipt.id });
      // C reads A's update on the canvas: the restore arrived, so the undo is finished, the person's move kept.
      expect(outcomes(others)).toEqual([[503, "pending"], [200, "undone"]]);
      expect(others[1]!.body.canvas).toMatchObject({ resumed: true, redelivered: false });
      expect(first).toMatchObject({ status: 200, body: { outcome: "undone" } });
    } finally { vi.useRealTimers(); }
    expect(store().getSave(saveId)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(layer);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("blocker 1: a record another worker replaced keeps the first worker's restore, so that restore's confirmation still finishes the undo", async () => {
    const { layer, saveId, receipt } = await layerReceipt();
    const others: Awaited<ReturnType<typeof undo>>[] = [];
    peer.script = ["ok", "refused"];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      peer.beforeDelivery = async () => {
        vi.setSystemTime(Date.now() + ATTEMPT_LEASE_MS + 1);
        others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
      };
      const first = await undo({ receiptId: receipt.id });
      expect(outcomes(others)).toEqual([[503, "pending"]]);
      expect(first).toMatchObject({ status: 200, body: { outcome: "undone", undone: true } });
    } finally { vi.useRealTimers(); }
    expect(store().getSave(saveId)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(layer);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("blocker 1: a confirmation that arrives after another worker put the store half back marks nothing; the receipt is left whole", async () => {
    const { frame, layer, saveId, receipt } = await layerReceipt();
    const others: Awaited<ReturnType<typeof undo>>[] = [];
    peer.script = ["ok", "ok"];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      peer.beforeDelivery = async () => {
        vi.setSystemTime(Date.now() + ATTEMPT_LEASE_MS + 1);
        editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
        others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
      };
      const first = await undo({ receiptId: receipt.id });
      expect(outcomes(others)).toEqual([[409, "refused"]]);
      expect(first).toMatchObject({ status: 409, body: { outcome: "busy", retryable: true, undone: false } });
    } finally { vi.useRealTimers(); }
    // The in-memory canvas takes A's late update as a server without exact restores would; the receipt is not marked.
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(layer);
  });

  it("blocker 2: a refused resume never deletes an item a person placed on the canvas since the undo brought it back; it stays refused-pending", async () => {
    const { id, frame, receipt } = await shownItemReceipt();
    const placed = editDoc((d) => {
      setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user");
      return placeItem(d, { itemId: id, itemKind: "image", x: 3000, y: 0 }, "local-user");
    });
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "item", id, code: "dependents_added", message: expect.stringContaining(placed) }));
    expect(store().getItem(id)).not.toBeNull();
    expect(pendingOf(receipt.id)).not.toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(placed);
  });

  it("blocker 2: a node the sync server stored but this connection has not seen yet holds the put-back back too", async () => {
    const { id, frame, receipt } = await shownItemReceipt();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const drawn = createCanvasDoc(), workspaceId = fixtureScope().workspaceId;
    const placed = placeItem(drawn, { itemId: id, itemKind: "image", x: 3000, y: 0 }, "local-user");
    const db = new DatabaseSync(process.env.STASH_CANVAS_DB!);
    try {
      db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)")
        .run(canvasDocName(workspaceId, CANVAS), workspaceId, CANVAS, Y.encodeStateAsUpdate(drawn), Date.now());
      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true });
      expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "item", id, code: "dependents_added", message: expect.stringContaining(placed) }));
      expect(store().getItem(id)).not.toBeNull();
    } finally {
      db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(CANVAS);
      db.close(); drawn.destroy();
    }
    // With nothing showing the item, the same resume puts the store half back and deletes it, as the run left it.
    const again = await undo({ receiptId: receipt.id });
    expect(again).toMatchObject({ status: 409, body: { outcome: "refused", pending: false } });
    expect(store().getItem(id)).toBeNull();
  });

  it("blocker 2: a node on another canvas of the workspace, which a person placed the restored item on, holds the put-back back too", async () => {
    const { id, frame, receipt } = await shownItemReceipt();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const other = `cv_undo_other_${++seq}`, workspaceId = fixtureScope().workspaceId;
    store().registerCanvas(other, uniq("Another canvas"));
    const drawn = createCanvasDoc(), placed = placeItem(drawn, { itemId: id, itemKind: "image", x: 0, y: 0 }, "local-user");
    const db = new DatabaseSync(process.env.STASH_CANVAS_DB!);
    try {
      db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)")
        .run(canvasDocName(workspaceId, other), workspaceId, other, Y.encodeStateAsUpdate(drawn), Date.now());
      const res = await undo({ receiptId: receipt.id });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
      expect(res.body.conflicts).toContainEqual(expect.objectContaining({
        entity: "item", id, code: "dependents_added", message: expect.stringMatching(new RegExp(`node ${placed} on canvas ${other} `)),
      }));
      expect(store().getItem(id)).not.toBeNull();
      expect(pendingOf(receipt.id)).not.toBeNull();
    } finally {
      db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(other);
      db.close(); drawn.destroy();
    }
    const again = await undo({ receiptId: receipt.id });
    expect(again).toMatchObject({ status: 409, body: { outcome: "refused", pending: false } });
    expect(store().getItem(id)).toBeNull();
  });

  it("#11's put-back evidence (d48518e): one stored without its seq, a row's order change or a row's identity is never replayed, and the answer names what it lacks", async () => {
    const picks = () => new PickStore(store());
    const order = () => readCanvasPickRows(store(), CANVAS).map((p) => [p.itemId, p.ord]);
    type Diff = { before: Record<string, unknown> | null; after: Record<string, unknown> | null };
    type Stored = Record<string, unknown> & { putBack: (Record<string, unknown> & { rows: { picks: Diff[] } })[] };
    const strips: Record<string, ((c: Stored["putBack"][number]) => Record<string, unknown>) | null> = {
      none: null,
      seq: (c) => Object.fromEntries(Object.entries(c).filter(([k]) => k !== "seq")),
      placedBy: (c) => ({ ...c, rows: { ...c.rows, picks: c.rows.picks.map((d) => ({ ...d, before: d.before && Object.fromEntries(Object.entries(d.before).filter(([k]) => k !== "placedBy")) })) } }),
      identity: (c) => ({ ...c, rows: { ...c.rows, picks: c.rows.picks.map((d) => ({ ...d, after: d.after && Object.fromEntries(Object.entries(d.after).filter(([k]) => k !== "identity")) })) } }),
    };
    for (const [strip, edit] of Object.entries(strips)) {
      const { frame, layer } = frameWithLayer();
      const [a, b] = ["a", "b"].map((k) => putImage(`fx-undo-evidence-${strip}-${k}`).id) as [string, string];
      picks().clear(CANVAS);
      for (const id of [a, b]) picks().add(CANVAS, { itemId: id });
      // The run moves B before A and removes a layer: undoing it moves B back, so its put-back moves B again, which
      // needs B's identity and order change, and the put-back's seq.
      const runId = nextRunId(), run = liveRunFor(runId);
      expect(recordRunChange(runId, updatePicksWithChange(store(), CANVAS, (w) => w.reorder([{ itemId: b }, { itemId: a }])).change, "Reordered picks")).toBe(true);
      expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
      const receipt = flush(run);
      peer.script = ["drop", "down"];
      expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
      const was = order();
      expect(was.map(([id]) => id)).toEqual([a, b]);
      const stored = pendingOf(receipt.id) as Stored;
      expect(stored.putBack.some((c) => typeof c.seq === "number" && c.rows.picks.some((d) => d.before?.placedBy !== undefined && d.after?.identity !== undefined))).toBe(true);
      if (edit) expect(receipts().beginUndo(receipt.id, { ...stored, putBack: stored.putBack.map(edit) })).toBe(true);
      editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
      const res = await undo({ receiptId: receipt.id });
      expect(res.status, strip).toBe(409);
      if (!edit) {
        // Everything it needs: put back, so B is before A again and the receipt is whole.
        expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
        expect(order().map(([id]) => id)).toEqual([b, a]);
      } else {
        expect(res.body, strip).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
        expect(res.body.conflicts, strip).toContainEqual(expect.objectContaining({ id: "put-back", code: "unsupported", message: expect.stringMatching(/cannot be put back exactly: .*recorded before rows carried|cannot be put back exactly: .*seq|cannot be put back exactly/) }));
        expect(res.body.error, strip).toContain("lacks what is needed to put them back exactly");
        expect(order(), strip).toEqual(was);
        expect(pendingOf(receipt.id), strip).not.toBeNull();
      }
      picks().clear(CANVAS);
    }
  });

  it("warning: a board a person made since the undo, at the place in the order the put-back gives the run's board, refuses it; the undo stays pending", async () => {
    const { frame, layer, receipt } = await (async () => {
      const { frame: f, layer: l } = frameWithLayer();
      const runId = nextRunId(), run = liveRunFor(runId);
      expect((await boardsRoute.POST(req("/api/boards", { title: uniq("Run's board") }, runHeader(runId)))).status).toBe(201);
      expect((await record(runId, removeAsAgent([l]))).status).toBe(200);
      return { frame: f, layer: l, receipt: flush(run) };
    })();
    const created = parseAgentChange(receipt.changes[0]!);
    const runBoard = created.version === 2 && created.change.kind === "store" ? created.change.rows.boards[0]!.after! : null;
    const ords = () => store().prepare("SELECT id, ord FROM boards WHERE workspace_id=:workspace ORDER BY ord, id").all() as { id: string; ord: number }[];
    let mine = "";
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(store().getBoard(runBoard!.id)).toBeNull();
    mine = store().createBoard({ title: uniq("A person's board") }).id;
    expect(ords().find((b) => b.id === mine)?.ord).toBe(runBoard!.ord);
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(store().getBoard(runBoard!.id)).toBeNull();
    expect(ords().filter((b) => b.ord === runBoard!.ord).map((b) => b.id)).toEqual([mine]);
  });
});

describe("review of #5 at e774078 (06:20)", () => {
  /** Writes a stored update for a canvas as the sync server would, runs fn, and takes the update away again. */
  async function withStoredUpdate<T>(canvasId: string, drawn: Y.Doc, fn: () => Promise<T>): Promise<T> {
    const workspaceId = fixtureScope().workspaceId, db = new DatabaseSync(process.env.STASH_CANVAS_DB!);
    try {
      db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)")
        .run(canvasDocName(workspaceId, canvasId), workspaceId, canvasId, Y.encodeStateAsUpdate(drawn), Date.now());
      return await fn();
    } finally {
      db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(canvasId);
      db.close();
    }
  }
  /** A font the run deletes (its only save goes with it) and a frame layer the run removes; the undo is left pending. */
  async function fontReceipt() {
    const font = `fx-undo-font-${++seq}`;
    store().putItem({ ...FIXTURES["font-family"], id: font, title: `Undo canvas font ${font}` } as StashItem);
    const { frame, layer } = frameWithLayer();
    const runId = nextRunId(), run = liveRunFor(runId);
    const boardId = store().createBoard({ title: uniq("Undo canvas font") }).id;
    const [save] = store().addSaves(boardId, [font]);
    const preview = await batchRoute.POST(req("/api/saves/batch", { action: "previewDelete", boardId, saveIds: [save!.id] }));
    const { confirmation } = (await preview.json()) as { confirmation: string };
    expect((await batchRoute.POST(req("/api/saves/batch", { action: "delete", boardId, saveIds: [save!.id], confirmation }, runHeader(runId)))).status).toBe(200);
    expect(store().getItem(font)).toBeNull();
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(store().getItem(font)).not.toBeNull();
    return { font, frame, layer, receipt };
  }

  it("blocker 1: a release never brings back a record another worker put back and cleared after the release read it", async () => {
    const { frame, layer, saveId, receipt } = await layerReceipt();
    const others: Awaited<ReturnType<typeof undo>>[] = [];
    const read = ReceiptStore.prototype.undoPending;
    // What a read outside a store transaction returns once another process has committed after it: what was there before.
    let before: ReturnType<typeof read> | undefined;
    const reads = vi.spyOn(ReceiptStore.prototype, "undoPending").mockImplementation(function (this: ReceiptStore, id: string) {
      return before !== undefined && !store().inTransaction ? before : read.call(this, id);
    });
    const left = leftOf(frame);
    peer.script = ["drop", "down", "ok"];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // A's restore is dropped and its reconnect fails. A's release reads its record while its attempt holds; then,
      // before A writes, the attempt runs out and B takes over: the frame moved, so B puts the store half back and
      // clears the record. A's release then writes, on what it read.
      peer.beforeOpen = async (open) => {
        if (open !== 2) return;
        peer.beforeOpen = null;
        const t0 = Date.now(), held = read.call(receipts(), receipt.id);
        vi.setSystemTime(t0 + ATTEMPT_LEASE_MS + 1);
        editDoc((d) => setBounds(d, frame, { left: left + 30 }, "local-user"));
        others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
        vi.setSystemTime(t0);
        before = held;
      };
      const first = await undo({ receiptId: receipt.id });
      expect(first).toMatchObject({ status: 503, body: { outcome: "pending" } });
    } finally { vi.useRealTimers(); reads.mockRestore(); }
    expect(outcomes(others)).toEqual([[409, "refused"]]);
    expect(pendingOf(receipt.id)).toBeNull();
    expect(store().getSave(saveId)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    // The receipt is whole, so the next undo starts afresh and reverts the store half again.
    editDoc((d) => setBounds(d, frame, { left }, "local-user"));
    peer.script = ["ok"];
    const next = await undo({ receiptId: receipt.id });
    expect(next).toMatchObject({ status: 200, body: { outcome: "undone" } });
    expect(next.body.canvas?.resumed).toBeUndefined();
    expect(store().getSave(saveId)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(layer);
  });

  it("lease warning: a request that runs past the lease keeps its attempt by renewing it, so another worker stays busy", async () => {
    const { layer, saveId, receipt } = await layerReceipt();
    const others: Awaited<ReturnType<typeof undo>>[] = [];
    peer.script = ["ok", "ok"];
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      // A's update waits at the server for twice the lease while A's request still runs.
      peer.beforeDelivery = async () => {
        vi.advanceTimersByTime(ATTEMPT_LEASE_MS * 2);
        others.push(await fromOtherWorker(() => undo({ receiptId: receipt.id })));
      };
      const first = await undo({ receiptId: receipt.id });
      expect(first).toMatchObject({ status: 200, body: { outcome: "undone" } });
    } finally { vi.useRealTimers(); }
    expect(outcomes(others)).toEqual([[409, "busy"]]);
    expect(peer.opens).toBeGreaterThan(0);
    expect(store().getSave(saveId)).not.toBeNull();
    expect(Object.keys(nodes().artboards)).toContain(layer);
    expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("blocker 1 and the lease warning: renewing and releasing change only a live attempt of the request's own, and never write a record where there is none", async () => {
    const { receipt } = await layerReceipt();
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    const stored = pendingOf(receipt.id)!, mine = "a".repeat(32), theirs = "b".repeat(32);
    const write = (attempt: { id: string; until: number }) => { expect(receipts().beginUndo(receipt.id, { ...stored, attempt })).toBe(true); return pendingOf(receipt.id); };
    const until = () => (pendingOf(receipt.id)?.attempt as { until: number } | undefined)?.until;
    // Another request's attempt, live or lapsed, is left as it is.
    for (const t of [Date.now() + ATTEMPT_LEASE_MS, Date.now() - 1]) {
      const was = write({ id: theirs, until: t });
      renewAttempt(store(), receipts(), receipt.id, mine);
      releaseAttempt(store(), receipts(), receipt.id, mine);
      expect(pendingOf(receipt.id)).toEqual(was);
    }
    // This request's own lapsed attempt is never renewed or released: another request may hold the record by now.
    const lapsed = write({ id: mine, until: Date.now() - 1 });
    renewAttempt(store(), receipts(), receipt.id, mine);
    releaseAttempt(store(), receipts(), receipt.id, mine);
    expect(pendingOf(receipt.id)).toEqual(lapsed);
    // Its live attempt is renewed past the lease, and released to now.
    write({ id: mine, until: Date.now() + 1000 });
    renewAttempt(store(), receipts(), receipt.id, mine);
    expect(until()).toBeGreaterThanOrEqual(Date.now() + ATTEMPT_LEASE_MS - 1000);
    releaseAttempt(store(), receipts(), receipt.id, mine);
    expect(until()).toBeLessThanOrEqual(Date.now());
    // Once the record is gone (put back, or finished), neither writes one.
    write({ id: mine, until: Date.now() + ATTEMPT_LEASE_MS });
    receipts().clearUndo(receipt.id);
    renewAttempt(store(), receipts(), receipt.id, mine);
    releaseAttempt(store(), receipts(), receipt.id, mine);
    expect(pendingOf(receipt.id)).toBeNull();
  });

  it("blocker 3: a refused resume never deletes a font a text node on the canvas sets its type in; it stays refused-pending", async () => {
    const { font, frame, receipt } = await fontReceipt();
    const text = editDoc((d) => {
      setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user");
      return addText(d, { frameId: frame, x: 0, y: 200, width: 200, height: 60, text: "Set in the font", style: { fontItemId: font, fontFamily: "Geist" } }, "local-user");
    });
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({
      entity: "item", id: font, code: "dependents_added", message: expect.stringContaining(`node ${text} on canvas ${CANVAS} sets its type in font item ${font}`),
    }));
    expect(store().getItem(font)).not.toBeNull();
    expect(pendingOf(receipt.id)).not.toBeNull();
  });

  it("blocker 3: the same for a text node only the sync server stored, on another canvas; without it the font is put back as the run left it", async () => {
    const { font, frame, receipt } = await fontReceipt();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const other = `cv_undo_font_${++seq}`;
    store().registerCanvas(other, uniq("A canvas with type"));
    const drawn = createCanvasDoc();
    const box = createFrame(drawn, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "local-user");
    const text = addText(drawn, { frameId: box, x: 0, y: 0, width: 200, height: 60, text: "Elsewhere", style: { fontItemId: font, fontFamily: "Geist" } }, "local-user");
    try {
      const res = await withStoredUpdate(other, drawn, () => undo({ receiptId: receipt.id }));
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true });
      expect(res.body.conflicts).toContainEqual(expect.objectContaining({
        entity: "item", id: font, code: "dependents_added", message: expect.stringContaining(`node ${text} on canvas ${other} sets its type in font item ${font}`),
      }));
      expect(store().getItem(font)).not.toBeNull();
    } finally { drawn.destroy(); }
    const again = await undo({ receiptId: receipt.id });
    expect(again).toMatchObject({ status: 409, body: { outcome: "refused", pending: false } });
    expect(store().getItem(font)).toBeNull();
  });

  it("warning: a stored node that is not a shared map cannot be read, so the put-back is refused, never passed over", async () => {
    const { id, frame, receipt } = await shownItemReceipt();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const drawn = createCanvasDoc();
    drawn.getMap("artboards").set("not-a-map", { id: "not-a-map", type: "item", itemId: id });
    try {
      const res = await withStoredUpdate(CANVAS, drawn, () => undo({ receiptId: receipt.id }));
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true });
      expect(res.body.conflicts).toContainEqual(expect.objectContaining({
        entity: "change", id: `canvas:${CANVAS}`, code: "changed", message: expect.stringContaining("node not-a-map, which is not a shared map"),
      }));
      expect(store().getItem(id)).not.toBeNull();
      expect(pendingOf(receipt.id)).not.toBeNull();
    } finally { drawn.destroy(); }
  });

  it("warning: past the most restores a record keeps, the preview says not undoable, as the undo itself refuses", async () => {
    const { receipt } = await layerReceipt();
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    const stored = pendingOf(receipt.id)!;
    const full = { ...stored, earlier: Array.from({ length: EARLIER_ATTEMPTS_MAX }, () => stored.update), attempt: { id: "c".repeat(32), until: 0 } };
    expect(receipts().beginUndo(receipt.id, full)).toBe(true);
    const preview = await undo({ receiptId: receipt.id }, "?preview=1");
    expect(preview.body).toMatchObject({ preview: true, undoable: false, pending: true });
    expect(preview.body.conflicts).toContainEqual(expect.objectContaining({ entity: "receipt", code: "unsupported" }));
    const res = await undo({ receiptId: receipt.id });
    expect(res).toMatchObject({ status: 409, body: { outcome: "refused-pending", retryable: false } });
    expect(res.body.conflicts).toEqual(preview.body.conflicts);
    // WARN 4 (review of #5 at 244d71b): the canvas is unchanged and a further attempt is refused for good, so the answer
    // does not tell the person to fix the canvas; it says the restore is not sent again and the data changes stay undone.
    expect(res.body.error).not.toContain("Fix the canvas");
    expect(res.body.error).toContain("not sent again");
    expect(res.body.error).toContain("The data changes are undone");
    expect(pendingOf(receipt.id)).toEqual(full);
  });

  it("keeps bindings on a restorable canvas", async () => {
    const { id, frame, receipt } = await shownItemReceipt();
    editDoc(d => setBounds(d, frame,
      { left: leftOf(frame) + 30 }, "local-user"));
    const other = "cv_trash_" + ++seq, d = createCanvasDoc();
    store().registerCanvas(other, "Other");
    placeItem(d, {
      itemId: id, itemKind: "image", x: 0, y: 0
    }, "local-user");

    await withStoredUpdate(other, d, async () => {
      store().deleteCanvas(other);
      await undo({ receiptId: receipt.id });
      expect(store().restoreCanvas(other)).toBe(true);
      expect(store().getItem(id)).not.toBeNull();
    });
  });
});

describe("review of #5 at 244d71b", () => {
  it("WARN 1: a canvas in the trash that shows the item refuses the put-back, and says it is deleted and restorable", async () => {
    const { id, frame, receipt } = await shownItemReceipt();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const other = `cv_trash_named_${++seq}`, drawn = createCanvasDoc(), db = new DatabaseSync(process.env.STASH_CANVAS_DB!);
    store().registerCanvas(other, uniq("Trashed"));
    const node = placeItem(drawn, { itemId: id, itemKind: "image", x: 0, y: 0 }, "local-user");
    const workspaceId = fixtureScope().workspaceId;
    db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)")
      .run(canvasDocName(workspaceId, other), workspaceId, other, Y.encodeStateAsUpdate(drawn), Date.now());
    try {
      expect(store().deleteCanvas(other)).toBe(true);
      const res = await undo({ receiptId: receipt.id });
      expect(res).toMatchObject({ status: 409, body: { outcome: "refused-pending", pending: true } });
      expect(res.body.conflicts).toContainEqual(expect.objectContaining({
        entity: "item", id, code: "dependents_added", message: expect.stringContaining(`node ${node} on canvas ${other} (deleted, and restorable with its nodes) shows item ${id}`),
      }));
      expect(store().getItem(id)).not.toBeNull();
      expect(pendingOf(receipt.id)).not.toBeNull();
    } finally {
      db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(other);
      db.close(); drawn.destroy();
    }
    // With that canvas's document gone, the put-back goes ahead.
    expect(await undo({ receiptId: receipt.id })).toMatchObject({ status: 409, body: { outcome: "refused", pending: false } });
    expect(store().getItem(id)).toBeNull();
  });

  it("does not report pending after takeover completed", async () => {
    const { receipt } = await layerReceipt();
    peer.script = ["drop", "down", "ok"];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      peer.beforeOpen = async n => {
        if (n !== 2) return;
        vi.setSystemTime(Date.now() + ATTEMPT_LEASE_MS + 1);
        const other = await fromOtherWorker(
          () => undo({ receiptId: receipt.id })
        );
        expect(other.body.outcome).toBe("undone");
      };
      const first = await undo({ receiptId: receipt.id });
      expect(pendingOf(receipt.id)).toBeNull();
      expect(receipts().get(receipt.id)?.undoneAt).not.toBeNull();
      expect(first.body.outcome).not.toBe("pending");
      // What happened: the receipt is undone, finished by the other attempt.
      expect(first).toMatchObject({ status: 200, body: { outcome: "undone", undone: true, canvas: { resumed: true, finishedByAnotherAttempt: true } } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("WARN 3: a resume that lost the canvas after another worker put the data changes back says so, not pending", async () => {
    const { frame, saveId, receipt } = await layerReceipt();
    peer.script = ["drop", "down", "ok"];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      peer.beforeOpen = async (n) => {
        if (n !== 2) return;
        vi.setSystemTime(Date.now() + ATTEMPT_LEASE_MS + 1);
        editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
        expect((await fromOtherWorker(() => undo({ receiptId: receipt.id }))).body).toMatchObject({ outcome: "refused", pending: false });
      };
      const first = await undo({ receiptId: receipt.id });
      expect(first).toMatchObject({ status: 409, body: { outcome: "busy", pending: false, undone: false, retryable: true } });
      expect(first.body.error).toContain("put its data changes back");
    } finally { vi.useRealTimers(); }
    expect(store().getSave(saveId)).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
  });

  it("WARN 3: a resume that lost the canvas while another worker's attempt holds the record answers busy, with the data changes undone", async () => {
    const { saveId, receipt } = await layerReceipt();
    peer.script = ["drop", "down"];
    peer.beforeOpen = (n) => {
      if (n !== 2) return;
      // Another worker takes the record over (its own attempt, live) and is still sending its restore.
      const stored = pendingOf(receipt.id)!;
      expect(receipts().beginUndo(receipt.id, { ...stored, attempt: { id: "d".repeat(32), until: Date.now() + ATTEMPT_LEASE_MS } })).toBe(true);
    };
    const first = await undo({ receiptId: receipt.id });
    expect(first).toMatchObject({ status: 409, body: { outcome: "busy", pending: true, undone: false, retryable: true } });
    expect(first.body.error).toContain("is finishing it");
    expect(store().getSave(saveId)).not.toBeNull();
    expect(pendingOf(receipt.id)).toMatchObject({ attempt: { id: "d".repeat(32) } });
  });

  it("does not deny undoing the store half on grant failure", async () => {
    const { receipt, saveId } = await layerReceipt();
    peer.script = ["drop", "down"];
    await undo({ receiptId: receipt.id });
    peer.grant = false;

    const { body } = await undo({ receiptId: receipt.id });
    expect(store().getSave(saveId)).not.toBeNull();
    expect(body.pending).toBe(true);
    expect(JSON.stringify(body)).not.toContain("nothing was undone");
    // WARN 4: the answer says the data changes are undone and no grant could be issued to finish.
    expect(body).toMatchObject({ outcome: "pending", retryable: true });
    expect(body.error).toContain("no canvas grant could be issued");
  });

  it("WARN 4: a credential that can never get a canvas grant is refused when the grant is asked for, after the pending record is read", () => {
    const config = authConfig.readAuthConfig();
    const mode = vi.spyOn(authConfig, "readAuthConfig").mockReturnValue({ ...config, mode: "google" } as never);
    const actor = vi.spyOn(authContext, "requestContext").mockReturnValue({ credentialKind: "run", workspaceId: "personal", userId: "u", role: "owner", sessionId: "s" } as never);
    try {
      const grant = receiptCanvasGrant(new Request(`${BASE}/api/agent/undo`, { method: "POST" }), CANVAS);
      expect(grant).toThrow(expect.objectContaining({ code: "canvas-grant-unavailable", message: "only a signed-in person can undo canvas changes" }));
    } finally { mode.mockRestore(); actor.mockRestore(); }
  });

  it("WARN 4: a first undo that gets no canvas grant says nothing was undone", async () => {
    const { receipt, saveId } = await layerReceipt();
    peer.grant = false;
    const res = await undo({ receiptId: receipt.id });
    expect(res).toMatchObject({ status: 409, body: { outcome: "refused", canvasRestoreSent: false } });
    expect(res.body.error).toContain("no canvas grant could be issued for this undo; nothing was undone");
    expect(store().getSave(saveId)).toBeNull();
    expect(pendingOf(receipt.id)).toBeNull();
  });
});

describe("#11's row identities (1825ed0) in a pending put-back: both generations", () => {
  const picks = () => new PickStore(store());
  const order = () => readCanvasPickRows(store(), CANVAS).map((p) => [p.itemId, p.ord]);
  type PickRow = { canvasId: string; itemId: string; part: string | null; identity?: string };
  type Stored = Record<string, unknown> & { putBack: (Record<string, unknown> & { rows: { picks: { before: PickRow | null; after: PickRow | null }[] } })[] };
  const identityRows = (keys: string[]) => store().prepare(
    "SELECT row_key, identity, placed_by FROM agent_row_identities WHERE workspace_id=:workspace AND entity='pick' AND row_key IN (SELECT value FROM json_each(?)) ORDER BY row_key",
  ).all(JSON.stringify(keys)) as { row_key: string; identity: string; placed_by: string | null }[];

  it("a put-back taken before rows had identities (none on its rows, none in the store) is never replayed; the same put-back with them is", async () => {
    const { frame, layer } = frameWithLayer();
    const [a, b] = ["a", "b"].map((k) => putImage(`fx-undo-identity-${k}`).id) as [string, string];
    picks().clear(CANVAS);
    for (const id of [b, a]) picks().add(CANVAS, { itemId: id });
    // The run removes pick A and a layer; the undo puts A back, and its restore is never confirmed.
    const runId = nextRunId(), run = liveRunFor(runId);
    expect(recordRunChange(runId, updatePicksWithChange(store(), CANVAS, (w) => { w.remove(a); }).change, "Removed a pick")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    expect(order()).toEqual([[b, 0], [a, 1]]);

    // This build's put-back names each pick with the identity it has, before and after.
    const stored = pendingOf(receipt.id) as Stored;
    const rows = stored.putBack.flatMap((c) => c.rows.picks.flatMap((d) => [d.before, d.after])).filter((r) => r !== null);
    expect(rows.map((r) => r.itemId)).toContain(a);
    expect(rows.every((r) => /^[0-9a-f]{32}$/.test(r.identity ?? ""))).toBe(true);
    const keys = [...new Set(rows.map(pickRowKey))];
    const identities = identityRows(keys);
    expect(identities.map((r) => r.row_key)).toEqual([...keys].sort());

    // An earlier build's record of the same undo: no identity on its rows, and none in the store for them, as a store
    // from before identities holds rows nothing has touched since. Its rows read the same as the record, yet it is
    // refused, so the store half stays undone and pending.
    const bare = <T extends PickRow | null>(r: T): T => (r === null ? r : Object.fromEntries(Object.entries(r).filter(([k]) => k !== "identity")) as T);
    const old = { ...stored, putBack: stored.putBack.map((c) => ({ ...c, rows: { ...c.rows, picks: c.rows.picks.map((d) => ({ before: bare(d.before), after: bare(d.after) })) } })) };
    expect(receipts().beginUndo(receipt.id, old)).toBe(true);
    store().prepare("DELETE FROM agent_row_identities WHERE workspace_id=:workspace AND entity='pick' AND row_key IN (SELECT value FROM json_each(?))").run(JSON.stringify(keys));
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const refused = await undo({ receiptId: receipt.id });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    // The answer names what the record lacks (lane 1's putBackEvidenceProblem), not only the canvas conflict.
    expect(refused.body.conflicts).toContainEqual(expect.objectContaining({ id: "put-back", code: "unsupported", message: expect.stringContaining("recorded before rows carried identities") }));
    expect(order()).toEqual([[b, 0], [a, 1]]);
    expect(pendingOf(receipt.id)).not.toBeNull();

    // This build's record, with the identities (and order changes) back in the store: the canvas changed, so the store half is put back.
    const insert = store().prepare("INSERT INTO agent_row_identities (workspace_id, entity, row_key, identity, placed_by) VALUES (:workspace, 'pick', ?, ?, ?)");
    for (const r of identities) insert.run(r.row_key, r.identity, r.placed_by);
    expect(receipts().beginUndo(receipt.id, stored)).toBe(true);
    const putBack = await undo({ receiptId: receipt.id });
    expect(putBack).toMatchObject({ status: 409, body: { outcome: "refused", pending: false, undone: false } });
    expect(order()).toEqual([[b, 0]]);
    expect(pendingOf(receipt.id)).toBeNull();
    picks().clear(CANVAS);
  });

  it("a pick a person removed and made again since, the same in every column but its identity, refuses the put-back", async () => {
    const { frame, layer } = frameWithLayer();
    const [a, b] = ["a", "b"].map((k) => putImage(`fx-undo-identity-again-${k}`).id) as [string, string];
    picks().clear(CANVAS);
    for (const id of [b, a]) picks().add(CANVAS, { itemId: id });
    const runId = nextRunId(), run = liveRunFor(runId);
    expect(recordRunChange(runId, updatePicksWithChange(store(), CANVAS, (w) => { w.remove(a); }).change, "Removed a pick")).toBe(true);
    expect((await record(runId, removeAsAgent([layer]))).status).toBe(200);
    const receipt = flush(run);
    peer.script = ["drop", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending", unconfirmedNodeIds: [layer] });
    const left = readCanvasPickRows(store(), CANVAS).find((p) => p.itemId === a)!;
    // A person removes A and adds it again at the same moment it was first made: same ord, role and time, a new row.
    picks().remove(CANVAS, a);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(left.createdAt));
      picks().add(CANVAS, { itemId: a });
    } finally { vi.useRealTimers(); }
    const again = readCanvasPickRows(store(), CANVAS).find((p) => p.itemId === a)!;
    expect({ ...again, identity: undefined, placedBy: undefined }).toEqual({ ...left, identity: undefined, placedBy: undefined });
    expect(again.identity).not.toBe(left.identity);
    expect(again.placedBy).not.toBe(left.placedBy);
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const res = await undo({ receiptId: receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
    expect(readCanvasPickRows(store(), CANVAS).find((p) => p.itemId === a)).toEqual(again);
    picks().clear(CANVAS);
  });
});

describe("a refused resume reads the stored canvases before its store transaction, which the sync server waits at most 200 ms for (#6)", () => {
  /** Runs `between` once, when the resume's store transaction first reads the pending record: after the canvases were read. */
  function whenTheTransactionStarts(between: () => void) {
    const read = ReceiptStore.prototype.undoPending;
    let done = false;
    return vi.spyOn(ReceiptStore.prototype, "undoPending").mockImplementation(function (this: ReceiptStore, id: string) {
      if (!done && store().inTransaction) { done = true; between(); }
      return read.call(this, id);
    });
  }
  const storeUpdate = (db: DatabaseSync, canvasId: string, update: Uint8Array) => {
    const workspaceId = fixtureScope().workspaceId;
    db.prepare("INSERT INTO doc_updates(name,workspace_id,canvas_id,subdoc_guid,data,created_at) VALUES (?,?,?,NULL,?,?)")
      .run(canvasDocName(workspaceId, canvasId), workspaceId, canvasId, update, Date.now());
  };

  it("WARN 1 (review of #5 at 244d71b): a canvas showing the item that is soft-deleted between the read and the transaction still refuses the put-back", async () => {
    const { id, frame, receipt } = await shownItemReceipt();
    editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
    const other = `cv_undo_scan_deleted_${++seq}`, drawn = createCanvasDoc(), db = new DatabaseSync(process.env.STASH_CANVAS_DB!);
    store().registerCanvas(other, uniq("Deleted while checked"));
    const node = placeItem(drawn, { itemId: id, itemKind: "image", x: 0, y: 0 }, "local-user");
    storeUpdate(db, other, Y.encodeStateAsUpdate(drawn));
    const spy = whenTheTransactionStarts(() => expect(store().deleteCanvas(other)).toBe(true));
    try {
      const res = await undo({ receiptId: receipt.id });
      expect(res).toMatchObject({ status: 409, body: { outcome: "refused-pending", pending: true } });
      expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "item", id, message: expect.stringContaining(`node ${node} on canvas ${other} (deleted, and restorable with its nodes)`) }));
      expect(store().restoreCanvas(other)).toBe(true);
      expect(store().getItem(id)).not.toBeNull();
    } finally {
      spy.mockRestore();
      db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(other);
      db.close(); drawn.destroy();
    }
  });

  for (const how of ["appended", "compacted"] as const) {
    it(`a node a person placed on another canvas after it was read, before the transaction, refuses the put-back (${how})`, async () => {
      const { id, frame, receipt } = await shownItemReceipt();
      editDoc((d) => setBounds(d, frame, { left: leftOf(frame) + 30 }, "local-user"));
      const other = `cv_undo_scan_${how}_${++seq}`;
      store().registerCanvas(other, uniq("A canvas read before"));
      const drawn = createCanvasDoc(), db = new DatabaseSync(process.env.STASH_CANVAS_DB!);
      let placed = "";
      // The other canvas holds a node already, so the resume reads it before the transaction and finds no binding.
      placeItem(drawn, { itemId: `fx-undo-scan-unrelated-${seq}`, itemKind: "image", x: 0, y: 0 }, "local-user");
      storeUpdate(db, other, Y.encodeStateAsUpdate(drawn));
      const spy = whenTheTransactionStarts(() => {
        const seen = Y.encodeStateVector(drawn);
        placed = placeItem(drawn, { itemId: id, itemKind: "image", x: 300, y: 0 }, "local-user");
        if (how === "compacted") db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(other);
        storeUpdate(db, other, how === "compacted" ? Y.encodeStateAsUpdate(drawn) : Y.encodeStateAsUpdate(drawn, seen));
      });
      try {
        const res = await undo({ receiptId: receipt.id });
        expect(placed).not.toBe("");
        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({ outcome: "refused-pending", pending: true, undone: false });
        // Appended: applied to the document read before; compacted: decoded whole. Either way the node is found, and
        // named as bound since the canvas was read.
        for (const message of [`node ${placed} on canvas ${other} shows item ${id}`, `an edit stored on canvas ${other} while this undo was checked binds item ${id}`]) {
          expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "item", id, code: "dependents_added", message: expect.stringContaining(message) }));
        }
        expect(store().getItem(id)).not.toBeNull();
        expect(pendingOf(receipt.id)).not.toBeNull();
      } finally {
        spy.mockRestore();
        db.prepare("DELETE FROM doc_updates WHERE canvas_id=?").run(other);
        db.close(); drawn.destroy();
      }
      const again = await undo({ receiptId: receipt.id });
      expect(again).toMatchObject({ status: 409, body: { outcome: "refused", pending: false } });
      expect(store().getItem(id)).toBeNull();
    });
  }
});

describe("undoing an agent's edits to existing nodes", () => {
  type Node = Record<string, unknown>;
  const layerOf = (id: string) => nodes().artboards[id] as Node;
  /** A frame holding one text layer a person wrote. */
  const textLayer = () => editDoc((d) => {
    const frame = createFrame(d, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, "local-user");
    return addText(d, { frameId: frame, text: "Person wrote this", x: 10, y: 10, width: 400, height: 80 }, "local-user");
  });
  /** The agent's write, as recordedEdit captures it: the values before and after, and the clock it ended at. */
  function editAsAgent(write: (d: Y.Doc) => void): { inverse: NodeEditInverse; clocks: Record<string, number> } {
    return editDoc((d) => {
      const before = captureNodes(d);
      write(d);
      return { inverse: nodeEditInverse(before, captureNodes(d))!, clocks: { [String(d.clientID)]: clockOf(d) } };
    });
  }
  const recordEdit = async (runId: string, edit: { inverse: unknown; clocks?: Record<string, number> }) => {
    const res = await undoRoute.POST(req("/api/agent/undo", { record: { action: "edit_nodes", canvasId: CANVAS, ...edit, label: "Changed 1 layer" } }, runHeader(runId)));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const editRun = async (write: (d: Y.Doc) => void) => {
    const runId = nextRunId(), run = liveRunFor(runId);
    expect((await recordEdit(runId, editAsAgent(write))).body).toMatchObject({ recorded: true });
    return flush(run);
  };

  it("puts the text back, by receipt id and by run id", async () => {
    for (const by of ["receiptId", "runId"] as const) {
      const id = textLayer();
      const receipt = await editRun((d) => { setText(d, id, "The agent's words", AGENT); });
      expect(layerOf(id).text).toBe("The agent's words");
      const out = await undo({ [by]: by === "receiptId" ? receipt.id : receipt.runId });
      expect(out.body).toMatchObject({ ok: true, undone: true });
      expect(out.body.partial).toBeUndefined();
      expect(layerOf(id).text).toBe("Person wrote this");
    }
  });

  it("keeps what someone changed since and says the undo was partial", async () => {
    const first = textLayer(), second = textLayer();
    const receipt = await editRun((d) => {
      setText(d, first, "Agent one", AGENT);
      setText(d, second, "Agent two", AGENT);
    });
    editDoc((d) => { setText(d, second, "Person again", "local-user"); });
    const out = await undo({ receiptId: receipt.id });
    expect(out.body).toMatchObject({ ok: true, undone: true, partial: true });
    expect(out.body.summary).toMatch(/^Partly undid/);
    expect([layerOf(first).text, layerOf(second).text]).toEqual(["Person wrote this", "Person again"]);
  });

  it("keeps a teammate's value after two edits of one field, and a resumed undo still says partly", async () => {
    const first = textLayer(), second = textLayer(), runId = nextRunId(), run = liveRunFor(runId);
    for (const text of ["Draft", "Final"])
      expect((await recordEdit(runId, editAsAgent((d) => { setText(d, first, `${text} one`, AGENT); setText(d, second, `${text} two`, AGENT); }))).body).toMatchObject({ recorded: true });
    const receipt = flush(run);
    editDoc((d) => { setText(d, second, "Draft two", "local-user"); });
    peer.script = ["lost-ack", "down"];
    expect((await undo({ receiptId: receipt.id })).body).toMatchObject({ outcome: "pending" });
    const retry = await undo({ receiptId: receipt.id });
    expect(retry.body).toMatchObject({ outcome: "undone", partial: true });
    expect(retry.body.summary).toMatch(/^Partly undid/);
    expect([layerOf(first).text, layerOf(second).text]).toEqual(["Person wrote this", "Draft two"]);
  });

  it("undoes nothing when every value has been changed since", async () => {
    const id = textLayer();
    const receipt = await editRun((d) => { setText(d, id, "Agent", AGENT); });
    editDoc((d) => { setText(d, id, "Person again", "local-user"); });
    const out = await undo({ receiptId: receipt.id });
    expect(out.body.undone).toBe(false);
    expect(layerOf(id).text).toBe("Person again");
    expect(receipts().get(receipt.id)!.undoneAt).toBeNull();
  });

  it("survives a process that dies before the reply ends: recovery's receipt still undoes the edit", async () => {
    const id = textLayer(), runId = nextRunId();
    journaledRunFor(runId);
    expect((await recordEdit(runId, editAsAgent((d) => { setText(d, id, "Agent", AGENT); }))).body).toMatchObject({ recorded: true });
    const restarted = crashAndRestart(dir);
    try {
      expect(recoverInterruptedRuns().recovered).toContain(runId);
      expect((await undo({ receiptId: receiptIdFor(runId) })).body).toMatchObject({ ok: true, undone: true });
      expect(layerOf(id).text).toBe("Person wrote this");
    } finally { restarted.restore(); }
  });

  it("refuses an edit record without clocks, or a malformed one", async () => {
    const id = textLayer();
    const runId = nextRunId();
    liveRunFor(runId);
    const edit = editAsAgent((d) => { setText(d, id, "Agent", AGENT); });
    expect((await recordEdit(runId, { inverse: edit.inverse })).status).toBe(400);
    expect((await recordEdit(runId, { inverse: { ...edit.inverse, version: 2 }, clocks: edit.clocks })).status).toBe(400);
  });

  describe("a run that edits and removes", () => {
    type Step = ((d: Y.Doc) => void) | string[];
    /** Runs each step as one of the run's tool calls: a write is recorded as an edit, a list of ids is removed. */
    const mixedRun = async (steps: (Step | { person: (d: Y.Doc) => void })[]) => {
      const runId = nextRunId(), run = liveRunFor(runId);
      for (const step of steps) {
        if (Array.isArray(step)) expect((await record(runId, removeAsAgent(step))).status).toBe(200);
        else if (typeof step === "function") expect((await recordEdit(runId, editAsAgent(step))).body).toMatchObject({ recorded: true });
        else editDoc(step.person);
      }
      return flush(run);
    };
    /** Every node and group without the stamps a write leaves. */
    const picture = () => JSON.parse(JSON.stringify(nodes(), (k, v) => (["updatedAt", "updatedBy", "orderIndex"].includes(k) ? undefined : v)));
    const undone = async (receipt: AgentReceipt) => {
      const out = await undo({ receiptId: receipt.id });
      expect(out.body).toMatchObject({ ok: true, undone: true });
      return out.body;
    };
    const move = (id: string, dx: number) => (d: Y.Doc) => { moveBy(d, [id], dx, 0, AGENT); };
    const say = (id: string, text: string) => (d: Y.Doc) => { setText(d, id, text, AGENT); };
    const frameOf = (id: string) => layerOf(id).parentId as string;
    const second = (id: string) => editDoc((d) => addText(d, { frameId: frameOf(id), text: "Second", x: 10, y: 200, width: 400, height: 80 }, "local-user"));
    const groupOf = (n = 3) => {
      const names = ["fx-undo-a", "fx-undo-b", "fx-undo-c"].slice(0, n);
      names.forEach(putImage);
      return editDoc((d) => {
        const items = names.map((itemId, i) => placeItem(d, { itemId, itemKind: "image", x: i * 600, y: 0 }, "local-user"));
        return { items, group: groupNodes(d, items, "Row", "local-user") };
      });
    };
    const boxOf = (id: string) => { const g = nodes().sections[id] as Node; return [g.left, g.top, g.width, g.height]; };

    it("undoes a frame's move, a removal in that frame and a later edit", async () => {
      const first = textLayer(), other = second(first), was = picture();
      const receipt = await mixedRun([move(frameOf(first), 300), [other], say(first, "Agent")]);
      expect((await undone(receipt)).partial).toBeUndefined();
      expect(picture()).toEqual(was);
    });

    it.each<[string, (i: string[]) => Step[]]>([
      ["moves a member, removes one, moves again", (i) => [move(i[1]!, 200), [i[0]!], move(i[1]!, 100)]],
      ["removes a member, then moves another", (i) => [[i[0]!], move(i[1]!, 200)]],
      ["moves a member, then removes another", (i) => [move(i[1]!, 200), [i[0]!]]],
      ["removes twice with moves after each", (i) => [[i[0]!], move(i[1]!, 200), [i[2]!], move(i[1]!, 100)]],
    ])("puts a group that fits its members back in full when the run %s", async (_name, steps) => {
      const { items } = groupOf(), was = picture();
      expect((await undone(await mixedRun(steps(items)))).partial).toBeUndefined();
      expect(picture()).toEqual(was);
    });

    it("puts a frame back in a group it took it out of, moved it and then removed the group", async () => {
      const first = textLayer(), frame = frameOf(first), other = frameOf(textLayer());
      editDoc((d) => moveBy(d, [other], 3000, 0, "local-user"));
      const group = editDoc((d) => groupNodes(d, [frame, other], "Row", "local-user")), was = picture();
      const receipt = await mixedRun([(d) => { setGroup(d, [frame], null, AGENT); }, move(frame, 100), [group]]);
      expect((await undone(receipt)).partial).toBeUndefined();
      expect(picture()).toEqual(was);
    });

    it("puts a frame's size back when a layer it moved out of view goes back later in the same undo", async () => {
      const first = textLayer(), other = second(first), frame = frameOf(first), was = picture(), width = layerOf(frame).width as number;
      const receipt = await mixedRun([move(first, -Number(layerOf(first).width)), [other], (d) => { setBounds(d, frame, { width: width + 4000 }, AGENT); }]);
      expect((await undone(receipt)).partial).toBeUndefined();
      expect(picture()).toEqual(was);
    });

    it("finishes once when the canvas took the restore and its answer was lost, and keeps what someone wrote since", async () => {
      const id = textLayer(), other = second(id);
      const receipt = await mixedRun([say(id, "Draft"), [other], say(id, "Final")]);
      peer.script = ["lost-ack", "down"];
      expect((await undo({ receiptId: receipt.id })).body.ok).toBe(false);
      expect([layerOf(id).text, layerOf(other).text]).toEqual(["Person wrote this", "Second"]);
      editDoc((d) => setText(d, id, "Final", "local-user"));
      await undone(receipt);
      expect([layerOf(id).text, layerOf(other).text]).toEqual(["Final", "Second"]);
    });

    it("undoes a group it sized and then removed a member from", async () => {
      const { items, group } = groupOf(), text = textLayer(), was = picture();
      const receipt = await mixedRun([(d) => setBounds(d, group, { width: 4000 }, AGENT), [items[0]!], say(text, "Agent")]);
      expect((await undone(receipt)).partial).toBeUndefined();
      expect(picture()).toEqual(was);
    });

    it("undoes a member it put in a group it then removed", async () => {
      const { items, group } = groupOf(2), text = textLayer(), loose = editDoc((d) => placeItem(d, { itemId: "fx-undo-a", itemKind: "image", x: 5000, y: 0 }, "local-user")), was = picture();
      expect(items).toHaveLength(2);
      const receipt = await mixedRun([(d) => { setGroup(d, [loose], group, AGENT); }, [group], say(text, "Agent")]);
      expect((await undone(receipt)).partial).toBeUndefined();
      expect(picture()).toEqual(was);
    });

    it("removes a layer it added, edited and removed again", async () => {
      const id = textLayer(), other = second(id), was = picture();
      let added = "";
      const runId = nextRunId(), run = liveRunFor(runId);
      await recordEdit(runId, editAsAgent((d) => { added = addText(d, { frameId: frameOf(id), text: "New", x: 0, y: 0, width: 100, height: 20 }, AGENT); }));
      for (const step of [() => record(runId, removeAsAgent([other])), () => recordEdit(runId, editAsAgent(say(added, "Newer"))), () => record(runId, removeAsAgent([added]))]) expect((await step()).status).toBe(200);
      await undone(flush(run));
      expect(picture()).toEqual(was);
    });

    it("keeps a value someone set again after two edits with a removal between them", async () => {
      const id = textLayer(), other = second(id);
      const receipt = await mixedRun([say(id, "Draft"), [other], say(id, "Final"), { person: (d) => setText(d, id, "Draft", "local-user") }]);
      expect((await undone(receipt)).partial).toBe(true);
      expect(layerOf(id).text).toBe("Draft");
      expect(layerOf(other).text).toBe("Second");
    });

    it("keeps a value someone wrote between the run's edits, back to a value it held before", async () => {
      const id = textLayer(), [r1, r2] = [second(id), second(id)];
      const receipt = await mixedRun([say(id, "Draft"), [r1], say(id, "Final"), { person: (d) => setText(d, id, "Draft", "local-user") }, [r2], say(id, "Last")]);
      await undone(receipt);
      expect(layerOf(id).text).toBe("Draft");
      expect([layerOf(r1).text, layerOf(r2).text]).toEqual(["Second", "Second"]);
    });

    it("keeps a value someone wrote in a layer the run then removed", async () => {
      const id = textLayer(), other = second(id);
      const receipt = await mixedRun([say(id, "Draft"), [other], say(id, "Final"), { person: (d) => setText(d, id, "Draft", "local-user") }, [id]]);
      expect((await undone(receipt)).partial).toBe(true);
      expect(layerOf(id).text).toBe("Draft");
    });

    it("keeps a layer it added once someone wrote in it, though a removal came between", async () => {
      const id = textLayer(), other = second(id);
      let added = "";
      const receipt = await mixedRun([
        (d) => { added = addText(d, { frameId: frameOf(id), text: "One", x: 0, y: 0, width: 100, height: 20 }, AGENT); },
        [other], (d) => setText(d, added, "Two", AGENT), { person: (d) => setText(d, added, "One", "local-user") },
      ]);
      expect((await undone(receipt)).partial).toBe(true);
      expect(layerOf(added).text).toBe("One");
      expect(layerOf(other).text).toBe("Second");
    });

    it("keeps a frame where it is when someone put a layer in it, though a removal came between its moves", async () => {
      const id = textLayer(), frame = frameOf(id), loose = textLayer();
      let mine = "";
      const receipt = await mixedRun([move(frame, 5000), [loose], move(frame, 3000), { person: (d) => { mine = addText(d, { frameId: frame, text: "Mine", x: 10, y: 10, width: 100, height: 20 }, "local-user"); } }]);
      const at = [frame, id, mine].map((n) => leftOf(n));
      expect((await undone(receipt)).partial).toBe(true);
      expect([frame, id, mine].map((n) => leftOf(n))).toEqual(at);
      expect(layerOf(loose).text).toBe("Person wrote this");
    });

    it("keeps the size someone gave a group whose member the run moved before and after a removal", async () => {
      const { items, group } = groupOf(2), loose = textLayer();
      const receipt = await mixedRun([move(items[0]!, 100), [loose], move(items[0]!, 100), { person: (d) => setBounds(d, group, { width: 6000 }, "local-user") }]);
      const box = boxOf(group);
      expect((await undone(receipt)).partial).toBe(true);
      expect(boxOf(group)).toEqual(box);
      expect(leftOf(items[0]!)).toBe(0);
    });
  });

  it("previous=1 names the latest earlier reply's receipt in the calling run's conversation", async () => {
    const id = textLayer();
    const receipt = await editRun((d) => { setText(d, id, "Agent", AGENT); });
    const runId = nextRunId(), run = liveRunFor(runId);
    const conversations = agentStore(run.storeScope);
    run.conversationId = conversations.createConversation(run.scope, "t").id;
    const ask = async () => {
      const res = await undoRoute.GET(new Request(`${BASE}/api/agent/undo?previous=1`, { headers: runHeader(runId) }));
      return (await res.json()) as { receipts: AgentReceipt[] };
    };
    expect((await ask()).receipts).toEqual([]);
    conversations.appendMessage({ conversationId: run.conversationId, role: "assistant", text: "", context: null, events: [{ type: "receipt", receiptId: receipt.id, summary: "s", undoable: true, changeCount: 1 }] });
    expect((await ask()).receipts.map((r) => r.id)).toEqual([receipt.id]);
  });
});
