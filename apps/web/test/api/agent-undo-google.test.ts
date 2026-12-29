// @vitest-environment node
// Agent undo in Google mode, on isolated fixtures (a temp identity store and an in-memory sync peer; no live service
// or auth setting). Recording: only the run's own credential, for its own live run, on its own canvas, with the
// remove_nodes tool, and only a record body. Undo: only the signed-in operator's own live session, which mints the
// same browser grant /api/canvases/[canvasId]/sync-grant gives their tab; never a run, a member or another workspace.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import * as Y from "yjs";
import { ReceiptStore, endAgentRun, getIdentityStore, getStore, startAgentRun } from "@stash/data";
import { captureNodes, createCanvasDoc, nodeEditInverse, placeItem, removeNodesAutonomously, type NodeRemovalInverse } from "@stash/doc";
import { canvasDocName } from "@stash/doc/names";
import { FIXTURES } from "@stash/schema/fixtures";
import { mediaUrl, type AgentReceipt, type StashItem } from "@stash/schema";
import { proxy } from "@/proxy";
import { agentGlobals, takeRunChanges, type LiveRun } from "@/agent-server/state";
import { googleReq, setupGoogleWorkspace } from "../auth/harness";

const { docs, peer } = vi.hoisted(() => ({ docs: new Map<string, Uint8Array>(), peer: { opens: [] as string[], held: [] as unknown[] } }));
vi.mock("@/agent-server/canvas-peer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/canvas-peer")>();
  const { createCanvasDoc: fresh } = await import("@stash/doc");
  const Yjs = await import("yjs");
  const data = await import("@stash/data");
  return {
    ...real,
    // Grants stay real (mintSyncGrant on the fixture identity store); only the sync server is in memory. Each
    // connection notes the grant row it was opened with, as the sync server reads it while the connection is open.
    withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T, opts: { token?: string } = {}): Promise<T> => {
      if (!opts.token) throw new real.CanvasPeerError("explicit canvas grant required");
      peer.opens.push(name);
      peer.held.push(data.getIdentityStore().db.prepare("SELECT purpose, run_id, session_id, canvas_id FROM sync_grants WHERE token_hash=?").get(data.hashCredentialToken(opts.token)) ?? null);
      const doc = fresh(), state = docs.get(name);
      if (state) Yjs.applyUpdate(doc, state);
      try { const out = fn(doc); docs.set(name, Yjs.encodeStateAsUpdate(doc)); return out; } finally { doc.destroy(); }
    },
  };
});

const undoRoute = await import("@/app/api/agent/undo/route");
const AGENT = "agent:test" as const;
const RUN_TOOLS = ["get_canvas", "remove_nodes"];
let seq = 0;
const nextRunId = () => `r_${(++seq).toString(16).padStart(32, "c")}`;
let owner: string, member: string, ownerId: string, sessionId: string;

const ownStore = () => getStore({ workspaceId: "personal", userId: ownerId });
const docName = (canvasId = "one") => canvasDocName("personal", canvasId);
const loadDoc = (name = docName()) => { const d = createCanvasDoc(), s = docs.get(name); if (s) Y.applyUpdate(d, s); return d; };
function editDoc<T>(fn: (doc: Y.Doc) => T, name = docName()): T {
  const d = loadDoc(name);
  try { const out = fn(d); docs.set(name, Y.encodeStateAsUpdate(d)); return out; } finally { d.destroy(); }
}
const nodeIds = (name = docName()) => { const d = loadDoc(name); try { return Object.keys(d.getMap("artboards").toJSON()).sort(); } finally { d.destroy(); } };
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, any> });

/** A run as the runner starts one: the identity row with its credential, and the live run in this process. */
function startRun(opts: { canvasId?: string; tools?: string[] } = {}): { runId: string; token: string; run: LiveRun } {
  const runId = nextRunId(), canvasId = opts.canvasId ?? "one", tools = opts.tools ?? RUN_TOOLS;
  const { token } = startAgentRun(getIdentityStore(), { runId, workspaceId: "personal", userId: ownerId, sessionId, canvasId, tools }, 300_000);
  const run: LiveRun = {
    runId, scope: `canvas:${canvasId}`, agentName: "test-agent", conversationId: `c_${"6".repeat(32)}`, storeScope: { workspaceId: "personal", userId: ownerId },
    allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), ended: new AbortController(), push: () => {}, tools: new Set(tools),
  };
  agentGlobals().runs.set(runId, run);
  return { runId, token, run };
}
/** A request from the run's own loopback lane, as the agent server sends it. */
const laneReq = (runId: string, token: string, body: unknown, edit: (h: Headers) => void = () => {}) => {
  const headers = new Headers({
    host: "127.0.0.1:5540", "x-stash-agent-run": runId, "x-stash-agent-credential": token, "content-type": "application/json",
    "x-forwarded-for": "127.0.0.1", "x-forwarded-host": "127.0.0.1:5540", "x-forwarded-port": "5540", "x-forwarded-proto": "http",
  });
  edit(headers);
  return new NextRequest("http://127.0.0.1:5540/api/agent/undo", { method: "POST", headers, body: JSON.stringify(body) });
};
/** Where each removal's own canvas write ends, under the fresh client id editDoc gives every edit. */
const clocksOf = new WeakMap<object, Record<string, number>>();
/** The record body the agent's remove_nodes sends: the inverse and the clocks of its own write. */
const recordBody = (inverse: NodeRemovalInverse, canvasId = "one") => ({ record: { action: "remove_nodes", canvasId, inverse, clocks: clocksOf.get(inverse) } });
function removeAsAgent(ids: string[], name = docName()): NodeRemovalInverse {
  return editDoc((d) => {
    const out = removeNodesAutonomously(d, ids, AGENT, { ownerAutonomy: true });
    expect(out.refused).toEqual([]);
    clocksOf.set(out.inverse, { [String(d.clientID)]: Y.decodeStateVector(Y.encodeStateVector(d)).get(d.clientID)! });
    return out.inverse;
  }, name);
}
function flush(run: LiveRun): AgentReceipt {
  const { changes, labels } = takeRunChanges(run);
  agentGlobals().runs.delete(run.runId);
  return new ReceiptStore(ownStore()).record({ runId: run.runId, scope: run.scope, summary: labels.join(", ") || "changes", changes });
}
const grants = () => getIdentityStore().db.prepare("SELECT purpose, run_id, session_id, canvas_id FROM sync_grants ORDER BY rowid").all() as Record<string, unknown>[];

let placed: string[] = [];
beforeEach(() => {
  ({ owner, member, ownerId, sessionId } = setupGoogleWorkspace("agent-undo-google"));
  agentGlobals().runs.clear();
  docs.clear();
  peer.opens = []; peer.held = [];
  const store = ownStore();
  store.registerCanvas("one", "Fixture"); store.registerCanvas("two", "Fixture");
  for (const id of ["fx-google-a", "fx-google-b"]) store.putItem({ ...FIXTURES.image, id, title: `Google undo ${id}` } as StashItem);
  placed = editDoc((d) => [
    placeItem(d, { itemId: "fx-google-a", itemKind: "image", x: 0, y: 0 }, "local-user"),
    placeItem(d, { itemId: "fx-google-b", itemKind: "image", x: 600, y: 0 }, "local-user"),
  ]);
});
afterEach(() => { agentGlobals().runs.clear(); vi.unstubAllEnvs(); });

describe("recording a canvas removal in Google mode", () => {
  it("accepts the run's own credential for its own live run and canvas", async () => {
    const { runId, token, run } = startRun();
    const r = laneReq(runId, token, recordBody(removeAsAgent([placed[1]!])));
    expect(proxy(r).headers.get("x-middleware-next")).toBe("1");
    const res = await json(await undoRoute.POST(r));
    expect(res).toMatchObject({ status: 200, body: { ok: true, recorded: true, runId, canvasId: "one", changeId: 1, pending: 1 } });
    expect(run.changes).toEqual([expect.objectContaining({ kind: "canvas", clocks: expect.any(Object) })]);
  });

  it("accepts the edit a run records when placing items is its only canvas tool", async () => {
    const { runId, token, run } = startRun({ tools: ["get_canvas", "place_item"] });
    const record = editDoc((d) => {
      const before = captureNodes(d);
      placeItem(d, { itemId: "fx-google-a", itemKind: "image", x: 1200, y: 0 }, AGENT);
      const clocks = { [String(d.clientID)]: Y.decodeStateVector(Y.encodeStateVector(d)).get(d.clientID)! };
      return { action: "edit_nodes", canvasId: "one", inverse: nodeEditInverse(before, captureNodes(d)), clocks };
    });
    const r = laneReq(runId, token, { record });
    expect(proxy(r).headers.get("x-middleware-next")).toBe("1");
    expect(await json(await undoRoute.POST(r))).toMatchObject({ status: 200, body: { ok: true, recorded: true, changeId: 1 } });
    expect(run.changes).toHaveLength(1);
  });

  it("admits the run's own credential to confirm and cancel its prepared removals, and nobody else", async () => {
    const { runId, token, run } = startRun();
    const inverse = removeAsAgent([placed[1]!]);
    const noClocks = { record: { action: "remove_nodes", canvasId: "one", inverse } };
    const changeId = (await json(await undoRoute.POST(laneReq(runId, token, noClocks)))).body.changeId as number;
    const confirm = { confirm: { canvasId: "one", changeId, removed: [placed[1]!] } };
    const other = startRun();
    // Another run's credential, the person's session and a run on another canvas are refused before anything counts.
    expect((await undoRoute.POST(laneReq(runId, other.token, confirm))).status).toBe(403);
    expect((await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", confirm))).status).toBe(403);
    const elsewhere = startRun({ canvasId: "two" });
    expect((await undoRoute.POST(laneReq(elsewhere.runId, elsewhere.token, confirm))).status).toBe(403);
    expect(takeRunChanges({ ...run, changes: [...run.changes!], changeMeta: [...run.changeMeta!] }).changes).toEqual([]);
    const ok = laneReq(runId, token, confirm);
    expect(proxy(ok).headers.get("x-middleware-next")).toBe("1");
    expect(await json(await undoRoute.POST(ok))).toMatchObject({ status: 200, body: { ok: true, confirmed: true, changeId } });

    const second = removeAsAgent([placed[0]!]);
    const id2 = (await json(await undoRoute.POST(laneReq(runId, token, recordBody(second))))).body.changeId as number;
    const cancel = { cancel: { canvasId: "one", changeId: id2 } };
    expect((await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", cancel))).status).toBe(403);
    expect((await undoRoute.POST(laneReq(runId, other.token, cancel))).status).toBe(403);
    expect(await json(await undoRoute.POST(laneReq(runId, token, cancel)))).toMatchObject({ status: 200, body: { ok: true, cancelled: true, changeId: id2 } });
    endAgentRun(getIdentityStore(), runId);
    expect(flush(run).changes).toEqual([expect.objectContaining({ kind: "canvas", nodeIds: [placed[1]] })]);
  });

  it("refuses a run without remove_nodes, another canvas, a run that is not live here, an ended run and a session", async () => {
    const inverse = removeAsAgent([placed[1]!]);

    const readOnly = startRun({ tools: ["get_canvas"] });
    const noTool = laneReq(readOnly.runId, readOnly.token, recordBody(inverse));
    expect(proxy(noTool).status).toBe(403);
    expect((await undoRoute.POST(noTool)).status).toBe(403);

    const own = startRun();
    expect((await json(await undoRoute.POST(laneReq(own.runId, own.token, recordBody(inverse, "two")))))).toMatchObject({ status: 403, body: { recorded: false } });
    // Another run's credential cannot record onto this run.
    const other = startRun();
    expect((await undoRoute.POST(laneReq(own.runId, other.token, recordBody(inverse)))).status).toBe(403);
    // A run of the same id that this process is not running (or that ended here) records nothing.
    agentGlobals().runs.delete(own.runId);
    expect((await json(await undoRoute.POST(laneReq(own.runId, own.token, recordBody(inverse)))))).toMatchObject({ status: 403, body: { recorded: false } });
    const ended = startRun();
    endAgentRun(getIdentityStore(), ended.runId);
    expect((await undoRoute.POST(laneReq(ended.runId, ended.token, recordBody(inverse)))).status).toBe(403);
    // The person's own session cannot record a removal as if a run made it, with or without a run header.
    expect((await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", recordBody(inverse)))).status).toBe(403);
    const withHeader = googleReq("/api/agent/undo", owner, "POST", recordBody(inverse));
    withHeader.headers.set("x-stash-agent-run", other.runId);
    expect((await undoRoute.POST(withHeader)).status).toBe(403);

    for (const r of [readOnly.run, own.run, other.run, ended.run]) expect(r.changes ?? []).toEqual([]);
  });

  it("never lets a run's credential undo, preview or list receipts", async () => {
    const { runId, token, run } = startRun();
    expect((await undoRoute.POST(laneReq(runId, token, recordBody(removeAsAgent([placed[1]!]))))).status).toBe(200);
    const receipt = flush(run);
    const again = startRun();
    for (const body of [{ receiptId: receipt.id }, { runId }, { trashId: "t_fixture" }]) {
      expect((await undoRoute.POST(laneReq(again.runId, again.token, body))).status).toBe(403);
    }
    const list = new NextRequest("http://127.0.0.1:5540/api/agent/undo", { headers: laneReq(again.runId, again.token, {}).headers, method: "GET" });
    expect((await undoRoute.GET(list)).status).toBe(403);
    expect(new ReceiptStore(ownStore()).get(receipt.id)?.undoneAt).toBeNull();
    expect(peer.opens).toEqual([]);
  });
});

describe("undoing a canvas receipt in Google mode", () => {
  async function recordedReceipt(): Promise<AgentReceipt> {
    const { runId, token, run } = startRun();
    expect((await undoRoute.POST(laneReq(runId, token, recordBody(removeAsAgent([placed[1]!]))))).status).toBe(200);
    endAgentRun(getIdentityStore(), runId);
    return flush(run);
  }

  it("lets the operator undo after the run ended, with a browser grant on their own live session", async () => {
    const receipt = await recordedReceipt();
    expect(nodeIds()).toEqual([placed[0]!]);
    const before = grants().length;
    const preview = await json(await undoRoute.POST(googleReq("/api/agent/undo?preview=1", owner, "POST", { receiptId: receipt.id })));
    expect(preview).toMatchObject({ status: 200, body: { preview: true, undoable: true } });
    const res = await json(await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", { receiptId: receipt.id })));
    expect(res).toMatchObject({ status: 200, body: { ok: true, undone: true, canvas: { restored: [placed[1]] } } });
    expect(nodeIds()).toEqual([...placed].sort());
    expect(peer.opens.every((n) => n === docName())).toBe(true);
    expect(peer.held).toEqual(peer.opens.map(() => ({ purpose: "browser", run_id: null, session_id: sessionId, canvas_id: "one" })));
    // Each grant went with its connection.
    expect(grants().slice(before)).toEqual([]);
    expect(new ReceiptStore(ownStore()).get(receipt.id)?.undoneAt).not.toBeNull();
  });

  it("refuses a member, another workspace, a signed-out request, a revoked session and a deleted canvas", async () => {
    const receipt = await recordedReceipt();
    const state = Buffer.from(docs.get(docName())!).toString("base64");
    const body = { receiptId: receipt.id };

    expect((await undoRoute.POST(googleReq("/api/agent/undo", member, "POST", body))).status).toBe(403);
    expect((await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", body, "other"))).status).toBe(403);
    expect((await undoRoute.POST(googleReq("/api/agent/undo", undefined, "POST", body))).status).toBe(401);

    ownStore().deleteCanvas("one");
    expect((await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", body))).status).toBe(404);

    getIdentityStore().db.prepare("UPDATE sessions SET revoked_at=? WHERE id=?").run(Date.now(), sessionId);
    expect([401, 403]).toContain((await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", body))).status);

    expect(peer.opens).toEqual([]);
    expect(Buffer.from(docs.get(docName())!).toString("base64")).toBe(state);
    expect(grants().filter((g) => g.purpose === "browser")).toEqual([]);
    expect(new ReceiptStore(ownStore()).get(receipt.id)?.undoneAt).toBeNull();
  });
});

describe("the operator's undo in Google mode passes the sync server's own gate", () => {
  /** An image node whose cached cover is `cover` (as the person's tab in that workspace placed it), removed by a run. */
  async function coverReceipt(cover: string): Promise<{ node: string; receipt: AgentReceipt }> {
    ownStore().putItem({ ...FIXTURES.image, id: "fx-google-cover", title: "Google undo cover", cover: { media: coverMedia(), width: 4, height: 5 } } as StashItem);
    const node = editDoc((d) => placeItem(d, { itemId: "fx-google-cover", itemKind: "image", x: 1200, y: 0, cache: { cover } }, "local-user"));
    const { runId, token, run } = startRun();
    expect((await undoRoute.POST(laneReq(runId, token, recordBody(removeAsAgent([node]))))).status).toBe(200);
    endAgentRun(getIdentityStore(), runId);
    return { node, receipt: flush(run) };
  }
  const coverMedia = () => ({ root: "store" as const, path: "u/card.png" });

  it("restores an item node whose cover is this workspace's media path (/w/<workspace>/media/...)", async () => {
    const cover = mediaUrl(coverMedia(), { workspaceId: "personal" }, "google");
    expect(cover).toBe("/w/personal/media/store/u/card.png");
    const { node, receipt } = await coverReceipt(cover);
    expect(nodeIds()).not.toContain(node);
    const res = await json(await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", { receiptId: receipt.id })));
    expect(res).toMatchObject({ status: 200, body: { outcome: "undone", canvas: { restored: [node] } } });
    expect(nodeIds()).toContain(node);
  });

  it("restores a legacy body only while its subdocument is registered for this canvas, as the sync server checks", async () => {
    getIdentityStore().db.prepare("INSERT INTO canvas_subdocs (workspace_id, canvas_id, guid) VALUES (?,?,?)").run("personal", "one", "g-legacy-registered");
    for (const [guid, ok] of [["g-legacy-registered", true], ["g-legacy-unknown", false]] as const) {
      const node = editDoc((d) => {
        const id = placeItem(d, { itemId: "fx-google-b", itemKind: "image", x: 1800, y: 0 }, "local-user");
        (d.getMap("artboards").get(id) as Y.Map<unknown>).set("subdocGuid", guid);
        return id;
      });
      const { runId, token, run } = startRun();
      expect((await undoRoute.POST(laneReq(runId, token, recordBody(removeAsAgent([node]))))).status).toBe(200);
      endAgentRun(getIdentityStore(), runId);
      const receipt = flush(run);
      const res = await json(await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", { receiptId: receipt.id })));
      if (ok) expect(res, guid).toMatchObject({ status: 200, body: { outcome: "undone", canvas: { restored: [node] } } });
      else expect(res.body.conflicts, guid).toEqual([expect.objectContaining({ id: node, code: "unsupported", message: expect.stringMatching(/subdocument not registered/) })]);
      expect(nodeIds().includes(node), guid).toBe(ok);
    }
  });

  it("keeps workspaces apart: a cover under the open path or another workspace's path is refused, writing nothing", async () => {
    for (const cover of [mediaUrl(coverMedia(), { workspaceId: "personal" }, "open"), mediaUrl(coverMedia(), { workspaceId: "other" }, "google")]) {
      const { node, receipt } = await coverReceipt(cover);
      const state = Buffer.from(docs.get(docName())!).toString("base64");
      const res = await json(await undoRoute.POST(googleReq("/api/agent/undo", owner, "POST", { receiptId: receipt.id })));
      expect(res.status, cover).toBe(409);
      expect(res.body.conflicts, cover).toEqual([expect.objectContaining({ id: node, code: "unsupported", message: expect.stringMatching(/cover does not belong to item/) })]);
      expect(Buffer.from(docs.get(docName())!).toString("base64")).toBe(state);
      expect(new ReceiptStore(ownStore()).get(receipt.id)?.undoneAt).toBeNull();
    }
  });
});
