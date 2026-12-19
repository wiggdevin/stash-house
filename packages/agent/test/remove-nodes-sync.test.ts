import { HocuspocusProvider } from "@hocuspocus/provider";
import { agentPlaceItem, createCanvasDoc, listItemNodes, LOCAL, restoreRemovedNodes } from "@stash/doc";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { CanvasPeer } from "../src/peer";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { BASE_ENV, jsonRes } from "./helpers";

// remove_nodes through a real sync server: the agent's peer, a person's browser and the server's stored document.
// The undo route is stood in for by the test, which looks at what the server holds at the moment it is asked.

afterEach(() => vi.unstubAllEnvs());
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what); await pause(20); }
}
const AGENT = "synthetic.remover";

type Env = { stored: () => string[]; storedVector: () => number[]; browser: Y.Doc; agent: () => Promise<CanvasPeer>; ctxFor: (peer: CanvasPeer, api: ToolContext["api"]) => ToolContext };
async function withSync(canvasId: string, fn: (env: Env) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "stash-remove-sync-"));
  vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
  vi.stubEnv("STASH_SYNC_ORIGINS", "http://127.0.0.1:5330");
  const { startTestSync, fixtureGrant } = await import("../../../apps/sync/test/fixture");
  const { loadDocState } = await import("../../../apps/sync/src/store");
  const sync = await startTestSync({ dbPath: join(dir, "canvas.db"), resolveItem: (id: string) => ({ id, kind: "image" }) });
  const grant = fixtureGrant(canvasId), url = "ws://127.0.0.1:" + sync.port, browser = createCanvasDoc();
  const person = new HocuspocusProvider({ url, name: grant.name, token: grant.token, document: browser });
  const peers: CanvasPeer[] = [];
  const config = readConfig({ ...BASE_ENV, STASH_SYNC: url, STASH_AGENT_NAME: AGENT, STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId }) });
  try {
    await until(() => person.isSynced, "browser sync");
    const load = <T>(read: (d: Y.Doc) => T): T => {
      const d = new Y.Doc(), state = loadDocState(sync.db, grant.name);
      if (state) Y.applyUpdate(d, state);
      try { return read(d); } finally { d.destroy(); }
    };
    await fn({
      stored: () => load((d) => listItemNodes(d).map((n) => n.id)),
      // every write the server ever stored shows in this vector; the server may compact its rows, never this
      storedVector: () => load((d) => [...Y.encodeStateVector(d)]),
      browser,
      agent: async () => {
        const peer = await CanvasPeer.open({ url, canvasId, documentName: grant.name, token: grant.token, agentName: AGENT });
        peers.push(peer);
        return peer;
      },
      ctxFor: (peer, api) => ({ config, api, canvas: peer.doc, flush: () => peer.flush(), budget: { generations: 0, removals: 0 } }),
    });
  } finally {
    for (const p of peers) p.close();
    person.destroy(); await sync.stop(); rmSync(dir, { recursive: true, force: true });
  }
}

/** An agent-owned card written through the agent's peer and stored by the server. */
async function placed(env: Env, peer: CanvasPeer, itemId: string): Promise<string> {
  const id = agentPlaceItem(peer.doc, { itemId, itemKind: "image", x: 0, y: 0 }, `agent:${AGENT}`);
  await peer.flush();
  await until(() => env.stored().includes(id) && listItemNodes(env.browser).some((n) => n.id === id), "the card on the server");
  return id;
}

it("a run that stops while its undo record is in flight leaves the canvas whole: no removal ever lacks its record", async () => {
  await withSync("remove-stop", async (env) => {
    const peer = await env.agent();
    const a = await placed(env, peer, "syn-a");
    let asked = false;
    const ctx = env.ctxFor(peer, async (path) => {
      if (path !== "/agent/undo") return jsonRes(404, { error: "not found" });
      asked = true;
      return new Promise<Response>(() => {}); // the run stops before the record is answered
    });
    const before = env.storedVector();
    void H.remove_nodes(ctx, { nodeIds: [a] }).catch(() => {});
    await until(() => asked, "the undo record");
    await pause(300); // time for any removal already sent to reach the server
    expect(env.stored()).toContain(a);
    expect(listItemNodes(peer.doc).map((n) => n.id)).toContain(a);

    peer.close(); // the run stops here, its record never answered
    await pause(300);
    expect(env.storedVector()).toEqual(before);
    expect(env.stored()).toContain(a);
    expect(listItemNodes(env.browser).map((n) => n.id)).toContain(a);
  });
}, 30_000);

it("a refused record sends nothing to the server; an accepted one removes after it, and its record restores through sync", async () => {
  await withSync("remove-record", async (env) => {
    const peer = await env.agent();
    const a = await placed(env, peer, "syn-a"), b = await placed(env, peer, "syn-b");

    const before = env.storedVector();
    const refused = env.ctxFor(peer, async () => jsonRes(409, { ok: false, recorded: false, error: "the run holds too many changes to record another" }));
    await expect(H.remove_nodes(refused, { nodeIds: [a] })).rejects.toThrow(/^nothing was removed: the removal could not be recorded for undo/);
    await pause(300);
    expect(env.storedVector()).toEqual(before);
    expect(env.stored()).toEqual(expect.arrayContaining([a, b]));

    let inverse: unknown = null, onServerWhenAsked: string[] = [];
    const accepted = env.ctxFor(peer, async (_path, init) => {
      await pause(200); // anything sent before the record would reach the server by now
      onServerWhenAsked = env.stored();
      inverse = JSON.parse(String(init?.body)).record.inverse;
      return jsonRes(200, { ok: true, recorded: true, runId: BASE_ENV.STASH_AGENT_RUN, canvasId: "remove-record", pending: 1 });
    });
    expect(await H.remove_nodes(accepted, { nodeIds: [b] })).toMatchObject({ removed: [b], undoRecorded: true });
    expect(onServerWhenAsked).toContain(b); // recorded first, removed after
    await until(() => !env.stored().includes(b) && !listItemNodes(env.browser).some((n) => n.id === b), "the removal on the server");

    // undo, as the route does, from the stored JSON record: the card comes back for everyone
    expect(restoreRemovedNodes(env.browser, JSON.parse(JSON.stringify(inverse)), LOCAL).status).toBe("restored");
    await until(() => env.stored().includes(b) && listItemNodes(peer.doc).some((n) => n.id === b), "the restore on the server");
  });
}, 30_000);
