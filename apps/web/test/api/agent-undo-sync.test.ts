// @vitest-environment node
// Agent undo against a real, isolated sync server (apps/sync on a test port, a temp database, no live service). The
// restore travels through the real canvas peer in exact-restores mode, and the server checks it against the state the
// route planned it on (lane 2's exact restores). Astra's review of 1538ed1, blocker 3: another peer restored and
// removed the node again, or moved the frame its layer goes back into, after the route planned the restore and before
// it arrived. The server refuses it and stores nothing. The route reads that as an undelivered restore, plans it again
// on the canvas as it is, refuses, and puts the exact store half back, so the receipt is whole and nothing came back.
// The other peer's edit is written straight into the server's live document right after the route's canvas turn:
// the restore is then already on its socket, and the server reads it only after that edit.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { deleteItemWithChange, ReceiptStore, getIdentityStore, getStore, removeSavesWithChange, revertAgentChange, Store } from "@stash/data";
import { addText, canvasDocName, createFrame, EXACT_CONFIRMED_PREFIX, placeItem, removeNodesAutonomously, restoreRemovedNodes, setBounds, UPDATE_REFUSED_REASON, type LayerSourceItem, type NodeRemovalInverse } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { StoreAgentChangeSchema, type AgentReceipt, type StashItem, type StoreScope } from "@stash/schema";
import { agentGlobals, recordRunChange, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const hooks = vi.hoisted(() => ({ afterTurn: null as null | (() => void), before: null as null | ((name: string) => Promise<void>), modes: [] as (string | null)[], errors: [] as string[] }));
vi.mock("@/agent-server/canvas-peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    // The real peer. The test only notes the mode each connection asks for, and runs its hook right after the route's
    // own turn on the synced document, once anything that turn wrote is on the socket.
    // `before` runs first, while nothing of this connection is open yet. `errors` notes what the real peer rejected with.
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T, opts: Parameters<typeof real.withCanvasPeer>[2] = {}) => {
      hooks.modes.push(opts.exact ?? null);
      const before = hooks.before;
      if (before) await before(name);
      return real.withCanvasPeer(name, (doc) => {
        const out = fn(doc), after = hooks.afterTurn;
        hooks.afterTurn = null;
        after?.();
        return out;
      }, opts).catch((e: unknown) => { hooks.errors.push(e instanceof Error ? e.message : String(e)); throw e; });
    },
  };
});

const dir = tempStore("undo-sync");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-sync-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;

const { createHarness, readStoredDoc, setDefaultOrigins, settled, until } = await import("../../../sync/test/harness");
const undoRoute = await import("@/app/api/agent/undo/route");
const canvasesRoute = await import("@/app/api/canvases/route");
setDefaultOrigins();
const h = createHarness();
let sync: Awaited<ReturnType<typeof h.start>>;

/**
 * The sync server confirms an exact connection's mode itself (exactConfirmedMessage, sent in beforeSync for sync step
 * 1, before the reply that syncs the peer). This test-only extension runs before the server's own hooks and, with
 * `server.confirms` false, drops that confirmation, as main's server (which ignores the parameter) never sends one; with
 * a mode, it confirms that mode instead of the one asked for. With CLOSES_AFTER, it lets the next confirmation through,
 * closes that socket at once (no reason, so the provider reconnects), and drops every confirmation after it.
 */
const CLOSES_AFTER = Symbol("closes after confirming");
const server = { confirms: true as boolean | string | typeof CLOSES_AFTER };
type ServerConnection = { sendStateless(payload: string): void; webSocket: { close(): void } };
const confirmation = {
  async beforeSync({ type, connection, context }: { type: number; connection: ServerConnection; context?: { exact?: string } }) {
    if (type !== 0 || !context?.exact || server.confirms === true) return;
    const send = connection.sendStateless.bind(connection), instead = server.confirms;
    if (instead === CLOSES_AFTER) {
      server.confirms = false;
      connection.sendStateless = (payload) => {
        send(payload);
        if (payload.startsWith(EXACT_CONFIRMED_PREFIX)) connection.webSocket.close();
      };
      return;
    }
    connection.sendStateless = (payload) => {
      if (!payload.startsWith(EXACT_CONFIRMED_PREFIX)) send(payload);
      else if (instead !== false) send(EXACT_CONFIRMED_PREFIX + instead);
    };
  },
};
/**
 * Holds the next message of an exact-restores connection at the server (once armed), and with it every later message of
 * that connection: Hocuspocus handles one connection's messages one at a time, in order. Armed right after the route's
 * canvas turn, that message is the restore's base, then its update: the restore is on its way and not yet applied.
 */
const gate = { armed: null as Promise<void> | null, holding: false };
const holding = {
  async beforeHandleMessage({ context }: { context?: { exact?: string } }) {
    const held = gate.armed;
    if (!held || context?.exact !== "restores") return;
    gate.armed = null; gate.holding = true;
    try { await held; } finally { gate.holding = false; }
  },
};
/**
 * How the server looks an item up (its resolveItem). Unset, it is the harness's: every item is an image. Set, a test
 * reads the store itself, and may act between the server's check of an update and its storing of it.
 */
const resolver = { fn: null as null | ((id: string, scope: StoreScope) => LayerSourceItem | null) };
beforeAll(async () => {
  sync = await h.start({ dbPath: join(dir, "canvas.db"), resolveItem: (id, scope) => (resolver.fn ? resolver.fn(id, scope) : { id, kind: "image" } as LayerSourceItem) });
  (sync.hocuspocus.configuration.extensions as unknown[]).unshift(confirmation, holding);
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
}, 30_000);
afterAll(async () => {
  await h.cleanup();
  delete process.env.STASH_SYNC_URL;
  rmSync(dir, { recursive: true, force: true });
  rmSync(libDir, { recursive: true, force: true });
});

const store = () => getStore(fixtureScope());
const receipts = () => new ReceiptStore(store());
const AGENT = "agent:test" as const, PERSON = "local-user" as const, own = { ownerAutonomy: true } as const;
let seq = 0;
const nextRunId = () => `r_${(0x5000 + ++seq).toString(16).padStart(32, "0")}`;
const uniq = (p: string) => `${p} ${++seq}`;
const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
async function post(body: unknown, headers: Record<string, string> = {}) {
  const res = await undoRoute.POST(req("/api/agent/undo", body, headers));
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function liveRunFor(runId: string, canvasId: string): LiveRun {
  const run: LiveRun = {
    runId, scope: `canvas:${canvasId}`, agentName: "test-agent", conversationId: "c_" + "3".repeat(32), storeScope: fixtureScope(),
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {},
  };
  agentGlobals().runs.set(runId, run);
  return run;
}
function flush(run: LiveRun): AgentReceipt {
  const { changes, labels } = takeRunChanges(run);
  agentGlobals().runs.delete(run.runId);
  return receipts().record({ runId: run.runId, scope: run.scope, summary: labels.join(", ") || "changes", changes });
}

/** The server's live copy of a canvas, and the canvases a person keeps open (so the server keeps them loaded). */
const live = (name: string) => sync.hocuspocus.documents.get(name) as unknown as Y.Doc;
const has = (d: Y.Doc, map: "artboards" | "sections", id: string) => d.getMap(map).has(id);
const sv = (d: Y.Doc) => Buffer.from(Y.encodeStateVector(d)).toString("base64");
const leftOf = (d: Y.Doc, id: string) => ((d.getMap("artboards").get(id) ?? d.getMap("sections").get(id)) as Y.Map<unknown>).get("left") as number;

/**
 * A canvas a person keeps open, holding image a and frame F with text layer L; the run removes a save of image a (a
 * typed store change) and then `which` node, as the agent's peer does, with the clocks of its own write.
 */
async function runRemoved(which: "item" | "layer") {
  const canvasId = `cv_undo_sync_${++seq}`, scope = fixtureScope(canvasId), name = canvasDocName(scope.workspaceId, canvasId);
  store().putItem({ ...FIXTURES.image, id: "fx-undo-sync-a", title: "Undo sync a" } as StashItem);
  const person = await h.synced(sync.port, canvasId, { docName: name });
  const item = placeItem(person.doc, { itemId: "fx-undo-sync-a", itemKind: "image", x: 0, y: 0 }, PERSON);
  const frame = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, PERSON);
  const layer = addText(person.doc, { frameId: frame, text: "Layer", width: 200, height: 50 }, PERSON);
  await until(() => settled(person.provider) && live(name) !== undefined && has(live(name), "artboards", item), "the person's canvas stored");

  const runId = nextRunId(), run = liveRunFor(runId, canvasId);
  const boardId = store().createBoard({ title: uniq("Undo sync board") }).id;
  const [save] = store().addSaves(boardId, ["fx-undo-sync-a"]);
  expect(recordRunChange(runId, removeSavesWithChange(store(), [save!.id]).change, "Removed a save")).toBe(true);

  const agent = await h.synced(sync.port, canvasId, { docName: name });
  await until(() => settled(agent.provider) && has(agent.doc, "artboards", item) && has(agent.doc, "artboards", layer), "the canvas at the agent");
  const target = which === "item" ? item : layer;
  const out = removeNodesAutonomously(agent.doc, [target], AGENT, own);
  expect(out.refused).toEqual([]);
  const clocks = { [String(agent.doc.clientID)]: Y.decodeStateVector(Y.encodeStateVector(agent.doc)).get(agent.doc.clientID)! };
  await until(() => settled(agent.provider) && !has(live(name), "artboards", target) && !has(live(name), "sections", target), "the removal stored");
  agent.provider.destroy();
  const recorded = await post({ record: { action: "remove_nodes", canvasId, inverse: out.inverse, clocks } }, { "x-stash-agent-run": runId });
  expect(recorded.status).toBe(200);
  return { canvasId, name, person, item, frame, layer, target, inverse: out.inverse as NodeRemovalInverse, saveId: save!.id, receipt: flush(run) };
}

beforeEach(() => { agentGlobals().runs.clear(); hooks.afterTurn = null; hooks.before = null; hooks.modes = []; hooks.errors = []; server.confirms = true; gate.armed = null; resolver.fn = null; });
afterEach(() => { hooks.afterTurn = null; hooks.before = null; server.confirms = true; });

/** Every sync grant row the store holds (the harness's own peers included). */
const grantRows = () => (getIdentityStore().db.prepare("SELECT COUNT(*) AS n FROM sync_grants").get() as { n: number }).n;

describe("agent undo through a real sync server's exact restores (Astra review of 1538ed1, blocker 3)", { timeout: 40_000 }, () => {
  it("an undisturbed restore arrives, and the receipt is undone", async () => {
    const t = await runRemoved("item");
    const res = await post({ receiptId: t.receipt.id });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "undone", undone: true });
    expect(hooks.modes).toEqual(["restores"]);
    expect(has(live(t.name), "artboards", t.item)).toBe(true);
    await until(() => has(t.person.doc, "artboards", t.item), "the restore at the person");
    expect(store().getSave(t.saveId)).not.toBeNull();
    expect(receipts().get(t.receipt.id)?.undoneAt).not.toBeNull();
  });

  it("another peer restored and removed the node again before the restore arrived: refused by the server, put back, and the node stays removed", async () => {
    const t = await runRemoved("item");
    let after = "";
    hooks.afterTurn = () => {
      const d = live(t.name);
      expect(restoreRemovedNodes(d, t.inverse, PERSON).status).toBe("restored");
      expect(removeNodesAutonomously(d, [t.item], PERSON, own).refused).toEqual([]);
      after = sv(d);
    };
    const res = await post({ receiptId: t.receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "canvas_node", id: t.item, code: "missing" }));
    // The first send was refused and stored nothing; the resume planned again on the canvas as it is and sent nothing.
    expect(hooks.modes).toEqual(["restores", "restores"]);
    // The peer read the refusal as one: the provider sees close code 1000 with the server's reason (Devin's reading of
    // the #6 wire contract, point 5).
    expect(hooks.errors).toEqual([expect.stringContaining("the sync server refused the write: the canvas changed since it was made (Canvas restore refused)")]);
    expect(sv(live(t.name))).toBe(after);
    expect(has(live(t.name), "artboards", t.item)).toBe(false);
    await until(() => settled(t.person.provider), "the person in sync");
    expect(has(t.person.doc, "artboards", t.item)).toBe(false);
    expect(store().getSave(t.saveId)).toBeNull();
    expect(receipts().get(t.receipt.id)?.undoneAt).toBeNull();
    expect(receipts().undoPending(t.receipt.id)).toBeNull();
  });

  it("another peer moved the frame before the restore of its layer arrived: refused by the server, put back, and the frame stays where it was moved", async () => {
    const t = await runRemoved("layer");
    let after = "", left = 0;
    hooks.afterTurn = () => {
      const d = live(t.name);
      left = leftOf(d, t.frame) + 30;
      setBounds(d, t.frame, { left }, PERSON);
      after = sv(d);
    };
    const res = await post({ receiptId: t.receipt.id });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", pending: false, undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ id: t.layer, code: "changed" }));
    expect(hooks.modes).toEqual(["restores", "restores"]);
    expect(hooks.errors).toEqual([expect.stringContaining("the sync server refused the write: the canvas changed since it was made (Canvas restore refused)")]);
    expect(sv(live(t.name))).toBe(after);
    expect([has(live(t.name), "artboards", t.layer), leftOf(live(t.name), t.frame)]).toEqual([false, left]);
    expect(store().getSave(t.saveId)).toBeNull();
    expect(receipts().get(t.receipt.id)?.undoneAt).toBeNull();
  });
});

describe("review of 99d86ba", { timeout: 40_000 }, () => {
  it("finding 1: a sync server that does not confirm exact restores (main's ignores the parameter) is sent nothing: 503, nothing undone, no grant left", async () => {
    const t = await runRemoved("item");
    const grants = grantRows(), state = sv(live(t.name));
    let ran = 0;
    // A server that says nothing, and one that confirms another mode than the one asked for.
    for (const confirms of [false, "removals"]) {
      server.confirms = confirms;
      hooks.afterTurn = () => { ran++; };
      const res = await post({ receiptId: t.receipt.id });
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ outcome: "unavailable", undone: false, retryable: true, pending: false, canvasRestoreSent: false });
      expect(res.body.errors[0]).toContain("the sync server did not confirm exact restores");
    }
    // The route's canvas turn never ran.
    expect(ran).toBe(0);
    expect(hooks.modes).toEqual(["restores", "restores"]);
    expect(sv(live(t.name))).toBe(state);
    expect(has(live(t.name), "artboards", t.item)).toBe(false);
    expect(store().getSave(t.saveId)).toBeNull();
    expect(receipts().get(t.receipt.id)?.undoneAt).toBeNull();
    expect(receipts().undoPending(t.receipt.id)).toBeNull();
    // The attempt's grant is gone with its connection.
    expect(grantRows()).toBe(grants);

    // A server that confirms: the same undo goes through, and leaves no grant either.
    server.confirms = true;
    hooks.afterTurn = null;
    const again = await post({ receiptId: t.receipt.id });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ outcome: "undone", undone: true });
    expect(has(live(t.name), "artboards", t.item)).toBe(true);
    expect(store().getSave(t.saveId)).not.toBeNull();
    expect(grantRows()).toBe(grants);
  });

  it("wire contract, point 2: a confirmation counts only for its own connection; after a reconnect that is not confirmed, nothing is sent", async () => {
    const t = await runRemoved("item");
    const grants = grantRows(), state = sv(live(t.name));
    let ran = 0;
    // The first connection is confirmed and its socket closes before it syncs; the provider reconnects to a server that
    // says nothing.
    server.confirms = CLOSES_AFTER;
    hooks.afterTurn = () => { ran++; };
    const res = await post({ receiptId: t.receipt.id });
    expect(server.confirms).toBe(false);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ outcome: "unavailable", undone: false, retryable: true, pending: false, canvasRestoreSent: false });
    expect(res.body.errors[0]).toContain("the sync server did not confirm exact restores");
    expect(ran).toBe(0);
    expect(hooks.modes).toEqual(["restores"]);
    expect(sv(live(t.name))).toBe(state);
    expect(has(live(t.name), "artboards", t.item)).toBe(false);
    expect(store().getSave(t.saveId)).toBeNull();
    expect(receipts().get(t.receipt.id)?.undoneAt).toBeNull();
    expect(grantRows()).toBe(grants);

    server.confirms = true;
    hooks.afterTurn = null;
    const again = await post({ receiptId: t.receipt.id });
    expect(again.status).toBe(200);
    expect(has(live(t.name), "artboards", t.item)).toBe(true);
    expect(grantRows()).toBe(grants);
  });

  it("finding 2: a person's frame added to the first of two created canvases while the second is checked refuses the undo; both canvases and the frame stay", async () => {
    const runId = nextRunId(), base = fixtureScope();
    agentGlobals().runs.set(runId, { ...liveRunFor(runId, "unused"), scope: "library" });
    const run = agentGlobals().runs.get(runId)!;
    const [a, b] = [uniq("cv_undo_sync_made_a"), uniq("cv_undo_sync_made_b")].map((id) => id.replace(/\W/g, "_")) as [string, string];
    for (const id of [a, b]) {
      expect((await canvasesRoute.POST(req("/api/canvases", { id, title: "Run canvas" }, { "x-stash-agent-run": runId }))).status).toBe(201);
    }
    const receipt = flush(run);
    expect(receipt.changes.map((c) => [c.action, c.canvasId])).toEqual([["create_canvas", a], ["create_canvas", b]]);
    const nameA = canvasDocName(base.workspaceId, a), nameB = canvasDocName(base.workspaceId, b);
    const person = await h.synced(sync.port, a, { docName: nameA });
    let frame = "";
    // The undo reads canvas a (empty), then canvas b; meanwhile the person draws a frame on a, and the server stores it.
    hooks.before = async (name) => {
      if (name !== nameB) return;
      hooks.before = null;
      frame = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, PERSON);
      await until(() => settled(person.provider) && has(live(nameA), "artboards", frame), "the person's frame stored");
    };
    const grants = grantRows();
    const res = await post({ receiptId: receipt.id });
    expect(frame).not.toBe("");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ outcome: "refused", undone: false });
    expect(res.body.conflicts).toContainEqual(expect.objectContaining({ entity: "change", id: `canvas:${a}`, code: "dependents_added" }));
    expect(store().listCanvasSummaries().map((c) => c.id)).toEqual(expect.arrayContaining([a, b]));
    expect(has(live(nameA), "artboards", frame)).toBe(true);
    expect(receipts().get(receipt.id)?.undoneAt).toBeNull();
    expect(grantRows()).toBe(grants);

    // Once the person's frame is gone, both canvases go to the trash.
    removeNodesAutonomously(person.doc, [frame], PERSON, own);
    await until(() => settled(person.provider) && !has(live(nameA), "artboards", frame), "the frame removed");
    const done = await post({ receiptId: receipt.id });
    expect(done.status).toBe(200);
    const left = store().listCanvasSummaries().map((c) => c.id);
    expect([left.includes(a), left.includes(b)]).toEqual([false, false]);
    // The sync server will not store the document of a canvas trashed while it was loaded (it stays in memory), so
    // the canvases are put back before the server stops.
    expect([store().restoreCanvas(a), store().restoreCanvas(b)]).toEqual([true, true]);
  });
});

describe("review of #5 at 2f8a86f (04:27)", { timeout: 40_000 }, () => {
  /** A request from another web worker: a process of its own, whose set of receipts under way this one does not share. */
  async function fromOtherWorker<T>(fn: () => Promise<T>): Promise<T> {
    const inFlight = (globalThis as Record<symbol, Set<string> | undefined>)[Symbol.for("stash.agent-undo.in-flight")];
    const held = [...(inFlight ?? [])];
    inFlight?.clear();
    try { return await fn(); } finally { for (const id of held) inFlight?.add(id); }
  }

  it("blocker 1: while one worker's restore waits at the sync server, another worker's resume is busy and sends nothing; the first finishes the undo", async () => {
    const t = await runRemoved("item");
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    hooks.afterTurn = () => { gate.armed = held; };
    const first = post({ receiptId: t.receipt.id });
    await until(() => gate.holding, "the first worker's restore held at the server");
    const other = await fromOtherWorker(() => post({ receiptId: t.receipt.id }));
    expect(other).toMatchObject({ status: 409, body: { outcome: "busy", retryable: true } });
    expect(has(live(t.name), "artboards", t.item)).toBe(false);
    release();
    const res = await first;
    expect(res).toMatchObject({ status: 200, body: { outcome: "undone", undone: true } });
    // One connection only: the other worker read nothing from the canvas and sent nothing.
    expect(hooks.modes).toEqual(["restores"]);
    expect(has(live(t.name), "artboards", t.item)).toBe(true);
    expect(store().getSave(t.saveId)).not.toBeNull();
    expect(receipts().get(t.receipt.id)?.undoneAt).not.toBeNull();
    expect(receipts().undoPending(t.receipt.id)).toBeNull();
  });
});

describe("review of #5 at e774078 (06:20)", { timeout: 40_000 }, () => {
  /** Another worker's undo request putting the store half back, as the route does: on a connection of its own, in one transaction. */
  function putBackElsewhere(receiptId: string): void {
    const other = new Store(fixtureScope(), process.env.STASH_DB!);
    try {
      other.transaction(() => {
        const r = new ReceiptStore(other), pending = r.undoPending(receiptId) as { putBack?: unknown[] } | null;
        if (!pending?.putBack) throw new Error("no put-back to replay");
        for (const change of pending.putBack) revertAgentChange(other, StoreAgentChangeSchema.parse(change));
        r.clearUndo(receiptId);
      });
    } finally { other.close(); }
  }

  it("blocker 2: a person's placement the server checked before a put-back deleted its item, and stores after, is refused; no stored node binds the missing item", async () => {
    const canvasId = `cv_undo_sync_${++seq}`, scope = fixtureScope(canvasId), name = canvasDocName(scope.workspaceId, canvasId);
    const id = `fx-undo-sync-bound-${seq}`;
    store().putItem({ ...FIXTURES.image, id, title: "Undo sync bound" } as StashItem);
    const person = await h.synced(sync.port, canvasId, { docName: name });
    const frame = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, PERSON);
    const layer = addText(person.doc, { frameId: frame, text: "Layer", width: 200, height: 50 }, PERSON);
    await until(() => settled(person.provider) && live(name) !== undefined && has(live(name), "artboards", layer), "the person's canvas stored");

    // The run deletes the image and removes the layer.
    const runId = nextRunId(), run = liveRunFor(runId, canvasId);
    expect(recordRunChange(runId, deleteItemWithChange(store(), id)!.change, "Deleted an item")).toBe(true);
    const agent = await h.synced(sync.port, canvasId, { docName: name });
    await until(() => settled(agent.provider) && has(agent.doc, "artboards", layer), "the canvas at the agent");
    const out = removeNodesAutonomously(agent.doc, [layer], AGENT, own);
    expect(out.refused).toEqual([]);
    const clocks = { [String(agent.doc.clientID)]: Y.decodeStateVector(Y.encodeStateVector(agent.doc)).get(agent.doc.clientID)! };
    await until(() => settled(agent.provider) && !has(live(name), "artboards", layer), "the removal stored");
    agent.provider.destroy();
    expect((await post({ record: { action: "remove_nodes", canvasId, inverse: out.inverse, clocks } }, { "x-stash-agent-run": runId })).status).toBe(200);
    const receipt = flush(run);

    // The undo brings the image back. Its restore is refused (the frame moved first) and its resume cannot reach the
    // canvas, so the undo is pending with its put-back kept.
    hooks.afterTurn = () => { const d = live(name); setBounds(d, frame, { left: leftOf(d, frame) + 30 }, PERSON); };
    const { CanvasPeerError } = await import("@/agent-server/canvas-peer");
    let opens = 0;
    hooks.before = async () => { if (++opens === 2) throw new CanvasPeerError("the sync server did not answer"); };
    const first = await post({ receiptId: receipt.id });
    expect(first).toMatchObject({ status: 503, body: { outcome: "pending" } });
    expect(store().getItem(id)).not.toBeNull();
    hooks.before = null;

    // A person places the image. The server checks the placement while the image is there; right after that check,
    // another worker's resume puts the store half back, which deletes the image, and only then does the server store.
    let checks = 0, injected = false;
    resolver.fn = (itemId, s) => {
      const item = getStore(s).getItem(itemId) as LayerSourceItem | null;
      if (itemId === id) checks++;
      if (itemId === id && !injected && !getIdentityStore().db.isTransaction) { injected = true; putBackElsewhere(receipt.id); }
      return item;
    };
    const placed = placeItem(person.doc, { itemId: id, itemKind: "image", x: 0, y: 600 }, PERSON);
    await until(() => person.closes.length > 0 || settled(person.provider), "the placement refused or stored");
    // The server's live copy (unloaded once no one is connected, so read before the person leaves).
    const shownLive = live(name) !== undefined && has(live(name), "artboards", placed);
    person.provider.destroy();
    resolver.fn = null;

    expect(injected).toBe(true);
    expect(store().getItem(id)).toBeNull();
    expect(receipts().undoPending(receipt.id)).toBeNull();
    expect(person.closes).toContainEqual(UPDATE_REFUSED_REASON);
    // Read again inside the transaction that would have stored it (#6), the image is gone.
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(shownLive).toBe(false);
    const stored = readStoredDoc(join(dir, "canvas.db"), name, (d) => [...d.getMap("artboards").values()].filter((n) => n instanceof Y.Map && n.get("itemId") === id).length);
    expect(stored).toBe(0);
  });
});
