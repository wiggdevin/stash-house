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
import { ReceiptStore, getStore, removeSavesWithChange } from "@stash/data";
import { addText, canvasDocName, createFrame, placeItem, removeNodesAutonomously, restoreRemovedNodes, setBounds, type NodeRemovalInverse } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import type { AgentReceipt, StashItem } from "@stash/schema";
import { agentGlobals, recordRunChange, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const hooks = vi.hoisted(() => ({ afterTurn: null as null | (() => void), modes: [] as (string | null)[] }));
vi.mock("@/agent-server/canvas-peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/canvas-peer")>();
  return {
    ...real,
    // The real peer. The test only notes the mode each connection asks for, and runs its hook right after the route's
    // own turn on the synced document, once anything that turn wrote is on the socket.
    withCanvasPeer: <T,>(name: string, fn: (doc: Y.Doc) => T, opts: Parameters<typeof real.withCanvasPeer>[2] = {}) => {
      hooks.modes.push(opts.exact ?? null);
      return real.withCanvasPeer(name, (doc) => {
        const out = fn(doc), after = hooks.afterTurn;
        hooks.afterTurn = null;
        after?.();
        return out;
      }, opts);
    },
  };
});

const dir = tempStore("undo-sync");
const libDir = mkdtempSync(join(tmpdir(), "stash-undo-sync-lib-"));
writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: new Date().toISOString(), boards: [], items: [] }));
process.env.STASH_DATA_HOME = libDir;

const { createHarness, setDefaultOrigins, settled, until } = await import("../../../sync/test/harness");
const undoRoute = await import("@/app/api/agent/undo/route");
setDefaultOrigins();
const h = createHarness();
let sync: Awaited<ReturnType<typeof h.start>>;
beforeAll(async () => {
  sync = await h.start({ dbPath: join(dir, "canvas.db") });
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

beforeEach(() => { agentGlobals().runs.clear(); hooks.afterTurn = null; hooks.modes = []; });
afterEach(() => { hooks.afterTurn = null; });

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
    expect(sv(live(t.name))).toBe(after);
    expect([has(live(t.name), "artboards", t.layer), leftOf(live(t.name), t.frame)]).toEqual([false, left]);
    expect(store().getSave(t.saveId)).toBeNull();
    expect(receipts().get(t.receipt.id)?.undoneAt).toBeNull();
  });
});
