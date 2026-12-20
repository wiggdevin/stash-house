import { HocuspocusProvider, MessageType } from "@hocuspocus/provider";
import { addCard, agentPlaceItem, cardView, createCanvasDoc, createFrame, frameChildren, get, getCard, getFrame, listItemNodes, LOCAL, moveBy, remove, removeCardRow, restoreRemovedNodes, setCardRow, setFrameMake, setStyle } from "@stash/doc";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { readConfig } from "../src/config";
import { CanvasWriteRefused } from "../src/errors";
import { CanvasPeer } from "../src/peer";
import { TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { BASE_ENV, jsonRes, parseUntrusted } from "./helpers";

// remove_nodes through a real sync server: the agent's peer, a person's browser and the server's stored document.
// The undo route is stood in for by the test, which looks at what the server holds at the moment it is asked, and
// undoes a receipt by the agreed rule: a kept removal is restored only when the server's canvas holds its clocks.

afterEach(() => vi.unstubAllEnvs());
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what); await pause(20); }
}
const AGENT = "synthetic.remover", CLIP_MEDIA = { root: "store", path: "clip/a.png" };

/** GET /items/<id> answers as the sync fixture's resolveItem does, an image item; every other call goes to `api`. */
const libraryThen = (api: ToolContext["api"]): ToolContext["api"] => async (path, init) => {
  const read = (init?.method ?? "GET") === "GET" ? /^\/items\/([^/?]+)$/.exec(path) : null;
  return read ? jsonRes(200, { item: { id: decodeURIComponent(read[1]!), kind: "image", title: "Item", cover: null } }) : api(path, init);
};
type Env = { storedDoc: <T>(read: (d: Y.Doc) => T) => T; stored: () => string[]; storedVector: () => number[]; storedClocks: () => Map<number, number>; browser: Y.Doc; agent: (opts?: { timeoutMs?: number }) => Promise<CanvasPeer>; ctxFor: (peer: CanvasPeer, api: ToolContext["api"]) => ToolContext };
async function withSync(canvasId: string, fn: (env: Env) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "stash-remove-sync-"));
  vi.stubEnv("STASH_DB", join(dir, "stash.db")); vi.stubEnv("STASH_CANVAS_DB", join(dir, "canvas.db")); vi.stubEnv("STASH_STORE_MEDIA", join(dir, "store"));
  vi.stubEnv("STASH_SYNC_ORIGINS", "http://127.0.0.1:5330");
  const { startTestSync, fixtureGrant } = await import("../../../apps/sync/test/fixture");
  const { loadDocState } = await import("../../../apps/sync/src/store");
  // syn-clip has a poster, so a clip test that reads the item with it can lay that poster on its frame; syn-gone is an
  // item the web API still answers for but the sync server does not find, so a card of it is refused as invalid
  const sync = await startTestSync({ dbPath: join(dir, "canvas.db"), resolveItem: (id: string) => (id === "syn-gone" ? null : id === "syn-clip" ? { id, kind: "image", payload: { media: CLIP_MEDIA } } : { id, kind: "image" }) });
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
      storedDoc: load,
      stored: () => load((d) => listItemNodes(d).map((n) => n.id)),
      // every write the server ever stored shows in this vector; the server may compact its rows, never this
      storedVector: () => load((d) => [...Y.encodeStateVector(d)]),
      storedClocks: () => load((d) => Y.decodeStateVector(Y.encodeStateVector(d))),
      browser,
      agent: async (opts = {}) => {
        const peer = await CanvasPeer.open({ url, canvasId, documentName: grant.name, token: grant.token, agentName: AGENT, ...opts });
        peers.push(peer);
        return peer;
      },
      // the library the undo checks a removal against: every item the server resolves (resolveItem above) is there
      // as mcp-main.ts wires a run: the canvas is read through the peer, which reloads it after a refused write
      ctxFor: (peer, api) => ({
        config, api: libraryThen(api), get canvas() { return peer.doc; }, flush: (written) => peer.flush(written), ready: () => peer.ready(),
        latest: async () => { await peer.latest(); },
        applyExact: (doc, update, origin) => peer.applyExact(doc, update, origin), budget: { generations: 0, removals: 0 },
      }),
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

type Kept = { changeId: number; inverse: { removed: string[] }; clocks: Record<string, number> };
/**
 * The undo route, stood in: a record is committed (kept, as a change with clocks is) before it is answered, and a
 * cancel is lost, so every record ever answered stays on the receipt. onRecord runs between the commit and the answer.
 */
function undoRoute(canvasId: string, onRecord?: (k: Kept) => unknown) {
  const kept: Kept[] = [], cancels: number[] = [];
  const api: ToolContext["api"] = async (path, init) => {
    if (path !== "/agent/undo") return jsonRes(404, { error: "not found" });
    const body = JSON.parse(String(init?.body));
    if (body.cancel) { cancels.push(body.cancel.changeId); return jsonRes(200, { cancelled: true }); }
    const k: Kept = { changeId: kept.length + 1, inverse: body.record.inverse, clocks: body.record.clocks };
    kept.push(k);
    await onRecord?.(k);
    return jsonRes(200, { ok: true, recorded: true, runId: BASE_ENV.STASH_AGENT_RUN, canvasId, changeId: k.changeId, pending: kept.length });
  };
  return { api, kept, cancels };
}
const holds = (sv: Map<number, number>, clocks: Record<string, number>) =>
  Object.keys(clocks).length > 0 && Object.entries(clocks).every(([id, n]) => (sv.get(Number(id)) ?? 0) >= n);
/** Undoes a receipt newest first, as the route does: a removal the server's canvas does not hold is never restored. */
function undoReceipt(env: Env, kept: Kept[]) {
  const sv = env.storedClocks(), restored: string[] = [], notApplied: string[] = [];
  for (const k of [...kept].reverse()) {
    if (!holds(sv, k.clocks)) { notApplied.push(...k.inverse.removed); continue; }
    const r = restoreRemovedNodes(env.browser, JSON.parse(JSON.stringify(k.inverse)), LOCAL);
    expect(r.status).toBe("restored");
    if (r.status === "restored") restored.push(...r.restored);
  }
  return { restored, notApplied };
}
const ids = (doc: Y.Doc) => listItemNodes(doc).map((n) => n.id);

it("a person's deletion while the record is in flight is never undone, cancel lost or not, and a mixed receipt still undoes the real removal", async () => {
  await withSync("remove-phantom", async (env) => {
    const peer = await env.agent();
    const g = await placed(env, peer, "syn-g"), p = await placed(env, peer, "syn-p");
    // the route commits p's record, then the person deletes p, and only then does the agent hear 200
    const route = undoRoute("remove-phantom", async (k) => {
      if (!k.inverse.removed.includes(p)) return;
      remove(env.browser, [p], LOCAL);
      await until(() => !ids(peer.doc).includes(p) && !env.stored().includes(p), "the person's deletion");
    });
    const ctx = env.ctxFor(peer, route.api);
    expect(await H.remove_nodes(ctx, { nodeIds: [g] })).toMatchObject({ removed: [g], undoRecorded: true });
    await expect(H.remove_nodes(ctx, { nodeIds: [p] })).rejects.toThrow("nothing was removed: these nodes changed on the canvas while the removal was being recorded, so they were left as they are; look at them again before you remove them");
    expect(ctx.budget.removals).toBe(1);
    expect(route.cancels).toEqual([2]); // sent, and lost: both records stay on the receipt
    expect(route.kept.map((k) => k.inverse.removed)).toEqual([[g], [p]]);
    // the agent writes again before the receipt is undone; it still never writes under p's record's client id
    const later = await placed(env, peer, "syn-later");
    await until(() => !env.stored().includes(g), "g's removal on the server");
    expect(holds(env.storedClocks(), route.kept[0]!.clocks)).toBe(true);
    expect(holds(env.storedClocks(), route.kept[1]!.clocks)).toBe(false);

    expect(undoReceipt(env, route.kept)).toEqual({ restored: [g], notApplied: [p] });
    await until(() => env.stored().includes(g) && ids(peer.doc).includes(g), "g's restore on the server");
    await pause(200);
    expect(env.stored().sort()).toEqual([g, later].sort()); // p stays deleted, as the person left it
    expect(ids(env.browser).sort()).toEqual([g, later].sort());
  });
}, 30_000);

it("a lost answer or a run that dies before its write reaches the server leaves nothing to undo; one that dies after it stays undoable", async () => {
  await withSync("remove-crash", async (env) => {
    const peer = await env.agent();
    const a = await placed(env, peer, "syn-a"), b = await placed(env, peer, "syn-b");
    const route = undoRoute("remove-crash", (k) => {
      if (k.inverse.removed.includes(a)) throw new Error("socket hang up"); // committed, but the answer is lost
    });

    // a: the record is kept, its answer lost; the agent removes nothing and has no change id to cancel
    await expect(H.remove_nodes(env.ctxFor(peer, route.api), { nodeIds: [a] })).rejects.toThrow("nothing was removed: the removal could not be recorded for undo (the Stash House web API is not reachable)");
    expect(route.cancels).toEqual([]);

    // b: the removal reaches the server, then the run dies before the flush answers
    const dying = { ...env.ctxFor(peer, route.api), flush: () => new Promise<void>(() => {}) };
    void H.remove_nodes(dying, { nodeIds: [b] });
    await until(() => !env.stored().includes(b), "b's removal on the server");
    peer.close();

    // c: a new run's peer; its connection dies after the record is answered, before its write leaves the process: the
    // write is never made, since an exact removal goes out only on a live connection, and its record is cancelled
    const peer2 = await env.agent();
    const c = await placed(env, peer2, "syn-c");
    const route2 = undoRoute("remove-crash", () => { peer2.provider.destroy(); });
    const lost = { ...env.ctxFor(peer2, route2.api), flush: async () => { throw new Error("the run stopped"); } };
    await expect(H.remove_nodes(lost, { nodeIds: [c] })).rejects.toThrow("nothing was removed: the connection to the canvas is not live; try again");
    expect(ids(peer2.doc)).toContain(c);
    expect(lost.budget.removals).toBe(0);
    expect(route2.cancels).toEqual([1]); // sent, and lost: the record stays on the receipt
    await pause(300);
    expect(env.stored().sort()).toEqual([a, c].sort());

    const receipt = [...route.kept, ...route2.kept];
    expect(receipt.map((k) => k.inverse.removed)).toEqual([[a], [b], [c]]);
    expect(receipt.map((k) => holds(env.storedClocks(), k.clocks))).toEqual([false, true, false]);
    expect(undoReceipt(env, receipt)).toEqual({ restored: [b], notApplied: [c, a] });
    await until(() => env.stored().includes(b), "b's restore on the server");
    await pause(200);
    expect(env.stored().sort()).toEqual([a, b, c].sort()); // b back, a and c never left, and nothing doubled
    expect(ids(env.browser).sort()).toEqual([a, b, c].sort());
  });
}, 30_000);

/** The agent's incoming messages wait until the returned release is called, as if the network held them. */
function holdIncoming(peer: CanvasPeer): () => void {
  const provider = peer.provider, held: MessageEvent[] = [], deliver = provider.onMessage.bind(provider);
  let holding = true;
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (holding) held.push(event); else deliver(event); } });
  return () => { holding = false; for (const e of held.splice(0)) deliver(e); };
}
const leftOf = (doc: Y.Doc, id: string) => get<{ left: number }>(doc, "artboards", id)?.left;

it.each(["deletes it", "moves it from 0 to 100"] as const)(
  "a person who %s first, seen by the server before the agent's removal but by the agent only after it, keeps their change: the removal is refused and its undo restores nothing",
  async (race) => {
    const canvasId = `remove-late-${race.split(" ")[0]}`;
    await withSync(canvasId, async (env) => {
      const peer = await env.agent();
      const a = await placed(env, peer, "syn-a");
      await until(() => leftOf(env.browser, a) === 0, "the card in the browser");
      const person = (d: Y.Doc) => (race === "deletes it" ? remove(d, [a], LOCAL) : moveBy(d, [a], 100, 0, LOCAL));
      const personKept = (d: Y.Doc) => (race === "deletes it" ? !ids(d).includes(a) : leftOf(d, a) === 100);

      // the person's change reaches the server, and reaches the agent only once its own removal has gone out
      let release = () => {};
      const route = undoRoute(canvasId, () => { setTimeout(release, 200); });
      release = holdIncoming(peer);
      person(env.browser);
      await until(() => personKept(env.browser) && env.stored().length === (race === "deletes it" ? 0 : 1), "the person's change on the server");
      expect(leftOf(peer.doc, a)).toBe(0); // the agent still sees the card as it was

      const ctx = env.ctxFor(peer, route.api), stale = peer.doc;
      await expect(H.remove_nodes(ctx, { nodeIds: [a] })).rejects.toThrow(
        "nothing was removed: the sync server refused a change because the canvas changed first (someone else removed, edited, moved, relinked or filled the entries it rests on) and kept that change; this run's copy of the canvas is reloaded on its next call, so look at the canvas again",
      );
      expect(ctx.budget.removals).toBe(0);
      expect(route.kept).toHaveLength(1);
      expect(route.cancels).toEqual([1]); // sent, and lost: the record stays on the receipt
      // the server never stored the removal's writer, so the receipt restores nothing over the person's change
      expect(holds(env.storedClocks(), route.kept[0]!.clocks)).toBe(false);
      expect(undoReceipt(env, route.kept)).toEqual({ restored: [], notApplied: [a] });
      await pause(300);
      for (const d of [env.browser, ctx.canvas!]) expect(personKept(d)).toBe(true);
      expect(env.stored().length).toBe(race === "deletes it" ? 0 : 1);
      expect(ctx.canvas).not.toBe(stale); // the run reads the copy reloaded from the server, not the one it removed from

      if (race === "moves it from 0 to 100") {
        // the reloaded agent sees the move, and a removal now is applied and undone at the person's position
        expect(leftOf(ctx.canvas!, a)).toBe(100);
        const again = undoRoute(canvasId);
        const next = env.ctxFor(peer, again.api);
        expect(await H.remove_nodes(next, { nodeIds: [a] })).toMatchObject({ removed: [a], undoRecorded: true });
        await until(() => env.stored().length === 0 && !ids(env.browser).includes(a), "the removal on the server");
        expect(undoReceipt(env, again.kept)).toEqual({ restored: [a], notApplied: [] });
        await until(() => leftOf(env.browser, a) === 100 && env.stored().includes(a), "the restore at 100");
      }
    });
  },
  30_000,
);

/** The rows of card `id` in `doc` ("open" or "done" each), or null when the card is not there. */
const rowsOf = (doc: Y.Doc, id: string) => { const c = getCard(doc, id); return c ? cardView(c).rows.map((r) => (r.done ? "done" : "open")) : null; };

it.each([
  ["deletes", []],
  ["checks", ["done"]],
] as const)("a person who %s a card's row first, seen by the agent only after its removal of the card, keeps that change; once the agent sees it, a removal goes through and its undo brings the card back as the person left it", async (change, after) => {
  await withSync(`remove-late-row-${change}`, async (env) => {
    const peer = await env.agent();
    const card = addCard(peer.doc, { cardKind: "checklist", title: "List", rows: [{ text: "one" }], x: 0, y: 0 }, `agent:${AGENT}`);
    await peer.flush();
    await until(() => equal(rowsOf(env.browser, card), ["open"]) && equal(env.storedDoc((d) => rowsOf(d, card)), ["open"]), "the card with its row on the server");
    const rowId = cardView(getCard(env.browser, card)!).rows[0]!.id;

    // the person's row change reaches the server, and reaches the agent only once its own removal has gone out
    let release = () => {};
    const route = undoRoute(`remove-late-row-${change}`, () => { setTimeout(release, 200); });
    release = holdIncoming(peer);
    if (change === "deletes") removeCardRow(env.browser, card, rowId, LOCAL);
    else setCardRow(env.browser, card, rowId, { done: true }, LOCAL);
    await until(() => equal(env.storedDoc((d) => rowsOf(d, card)), after), "the person's change on the server");
    expect(rowsOf(peer.doc, card)).toEqual(["open"]); // the agent still sees the row as it was

    const ctx = env.ctxFor(peer, route.api);
    await expect(H.remove_nodes(ctx, { nodeIds: [card] })).rejects.toThrow(
      "nothing was removed: the sync server refused a change because the canvas changed first (someone else removed, edited, moved, relinked or filled the entries it rests on) and kept that change; this run's copy of the canvas is reloaded on its next call, so look at the canvas again",
    );
    expect(ctx.budget.removals).toBe(0);
    expect(route.cancels).toEqual([1]); // sent, and lost: the record stays on the receipt
    expect(holds(env.storedClocks(), route.kept[0]!.clocks)).toBe(false);
    expect(undoReceipt(env, route.kept)).toEqual({ restored: [], notApplied: [card] });
    await pause(300);
    // the card stays as the person left it, on the server, in the browser and in the agent's reloaded copy
    expect(env.storedDoc((d) => rowsOf(d, card))).toEqual(after);
    expect(rowsOf(env.browser, card)).toEqual(after);
    expect(rowsOf(ctx.canvas!, card)).toEqual(after);

    // the agent now sees the person's change: its removal goes through, and undo brings the card back as they left it
    const again = undoRoute(`remove-late-row-${change}`);
    const next = env.ctxFor(peer, again.api);
    expect(await H.remove_nodes(next, { nodeIds: [card] })).toMatchObject({ removed: [card], undoRecorded: true });
    await until(() => env.storedDoc((d) => rowsOf(d, card)) === null && rowsOf(env.browser, card) === null, "the card's removal on the server");
    expect(undoReceipt(env, again.kept)).toEqual({ restored: [card], notApplied: [] });
    await until(() => equal(env.storedDoc((d) => rowsOf(d, card)), after) && equal(rowsOf(peer.doc, card), after), "the card back on the server, as the person left it");
    await pause(200);
    expect(rowsOf(env.browser, card)).toEqual(after);
  });
}, 30_000);

const STALE = "nothing was removed: the sync server refused a change because the canvas changed first (someone else removed, edited, moved, relinked or filled the entries it rests on) and kept that change; this run's copy of the canvas is reloaded on its next call, so look at the canvas again";

it("calls that wait behind a removal the sync server refuses, or outlast the reload it causes, write to the reloaded copy: what they report placed is on the server and in a fresh peer", async () => {
  await withSync("remove-queued", async (env) => {
    const peer = await env.agent();
    const a = await placed(env, peer, "syn-a");
    await until(() => leftOf(env.browser, a) === 0, "the card in the browser");

    // the person moves the card: the server has the move, the agent sees it only after its own removal has gone out,
    // and the removal's record is registered only once the other calls are waiting
    let register = () => {}, release = () => {};
    const registered = new Promise<void>((r) => { register = r; });
    const route = undoRoute("remove-queued", async () => { await registered; setTimeout(release, 200); });
    release = holdIncoming(peer);
    moveBy(env.browser, [a], 100, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, a)) === 100, "the person's move on the server");

    const ctx = env.ctxFor(peer, route.api), stale = peer.doc, library = ctx.api;
    let answerLookup = () => {};
    const lookup = new Promise<void>((r) => { answerLookup = r; });
    ctx.api = async (path, init) => {
      if (path === "/agent/research") return jsonRes(200, { item: { id: "syn-web", kind: "image", title: "Saved", cover: null } });
      if (path === "/items/syn-late") await lookup; // place_item's item lookup outlasts the reload
      return library(path, init);
    };
    const removal = H.remove_nodes(ctx, { nodeIds: [a] });
    await until(() => route.kept.length === 1, "the removal's record, not yet answered");
    const queued = H.place_assets(ctx, { items: [{ itemId: "syn-b", x: 300, y: 0 }] });
    const saved = H.save_web_asset(ctx, { url: "https://example.com/saved.png", placeOnCanvas: true });
    const late = H.place_item(ctx, { itemId: "syn-late", x: 600, y: 0 });
    await pause(200); // place_assets and save_web_asset wait behind the removal, place_item on its lookup
    register();
    await expect(removal).rejects.toThrow(STALE);
    expect(ctx.canvas).not.toBe(stale); // the refusal reloaded the copy
    answerLookup();

    const [assets, web, item] = (await Promise.all([queued, saved, late])) as [{ nodeIds: string[]; outcomes: { status: string }[] }, unknown, { nodeId: string }];
    const made = [assets.nodeIds[0]!, parseUntrusted(web).placed.nodeId as string, item.nodeId];
    expect(assets.outcomes.map((o) => o.status)).toEqual(["placed"]);
    expect(parseUntrusted(web).placed.alreadyPlaced).toBeUndefined();
    await until(() => made.every((id) => env.stored().includes(id)), "every reported placement on the server");
    expect(ids(stale)).toEqual([]); // nothing went to the copy the peer dropped (it holds only the refused removal)
    const fresh = await env.agent();
    expect(ids(fresh.doc).sort()).toEqual([a, ...made].sort());
    expect(leftOf(fresh.doc, a)).toBe(100);
    expect(ctx.budget.removals).toBe(0);

    // the dropped copy is confirmed by what the server holds: what it wrote before the refusal is there, and a change
    // written to it after the reload went nowhere and is never reported as saved
    await expect(peer.flush(stale)).resolves.toBeUndefined();
    agentPlaceItem(stale, { itemId: "syn-ghost", itemKind: "image", x: 900, y: 0 }, `agent:${AGENT}`);
    const ghost = peer.flush(stale);
    await expect(ghost).rejects.toBeInstanceOf(CanvasWriteRefused);
    await expect(ghost).rejects.toThrow("the change did not reach the canvas: the sync server refused a change because the canvas changed first (someone else removed, edited, moved, relinked or filled the entries it rests on) and kept that change; this run's copy of the canvas was reloaded, so look at the canvas again");
    await pause(200);
    expect(env.stored().sort()).toEqual([a, ...made].sort());
  });
}, 30_000);

it("a removal the sync server answers only after the flush gives up is reported as unknown, keeps its charge until the server's copy settles it, and then gives it back and cancels its record", async () => {
  await withSync("remove-slow-refusal", async (env) => {
    const peer = await env.agent({ timeoutMs: 1000 });
    const a = await placed(env, peer, "syn-a"), b = await placed(env, peer, "syn-b");
    await until(() => leftOf(env.browser, a) === 0, "the card in the browser");

    // the person's move reaches the server; the agent hears nothing, its removal's refusal included, until release
    const route = undoRoute("remove-slow-refusal");
    const release = holdIncoming(peer);
    moveBy(env.browser, [a], 100, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, a)) === 100, "the person's move on the server");

    const ctx = env.ctxFor(peer, route.api);
    ctx.config = { ...ctx.config, maxRemovals: 1 };
    await expect(H.remove_nodes(ctx, { nodeIds: [a] })).rejects.toThrow(
      "the removal was sent and recorded for undo, but the sync server has neither confirmed nor refused it (the sync server did not confirm the write), so it may not be on the canvas; look at the canvas before you remove anything else. Until the canvas shows whether it applied, it counts against this run's removals",
    );
    expect(ctx.budget.removals).toBe(1);
    expect(route.cancels).toEqual([]);
    // still unanswered: the next removal waits for the answer once more, then counts the open charge and says why
    await expect(H.remove_nodes(ctx, { nodeIds: [b] })).rejects.toThrow(
      "this run may remove at most 1 nodes (0 left); 1 of them is in a removal the sync server has not confirmed or refused yet, counted until the canvas shows whether it applied",
    );
    expect(route.cancels).toEqual([]);

    release(); // the refusal arrives, long after the flush gave up
    await until(() => !peer.live(), "the refusal at the agent");
    expect(await H.remove_nodes(ctx, { nodeIds: [b] })).toMatchObject({ removed: [b], undoRecorded: true });
    expect(route.cancels).toEqual([1]); // settled from the reloaded copy: never applied, so its record is cancelled
    expect(ctx.budget.removals).toBe(1); // b's alone
    await until(() => !env.stored().includes(b) && !ids(env.browser).includes(b), "b's removal on the server and in the browser");
    expect(env.storedDoc((d) => leftOf(d, a))).toBe(100); // the person's move stays
    expect(undoReceipt(env, route.kept)).toEqual({ restored: [b], notApplied: [a] });
    await until(() => env.stored().includes(b), "b's restore on the server");
  });
}, 30_000);

// Removals written straight to the canvas, with no undo record: a live panel's removal, and a paired outside agent's
// remove_nodes (deletion enabled here). The person moves the node first; the agent hears of it only after its own
// removal has gone out, so the server refuses that removal and keeps the move.
const DIRECT = [["a live panel's removal", "panel"], ["a paired agent's remove_nodes", "paired"]] as const;
type DirectPath = (typeof DIRECT)[number][1];
const MOVE = 321;
/** An agent node for `path`, stored by the server and seen by the browser: a pinned live panel, or an agent card. */
async function directTarget(env: Env, peer: CanvasPeer, ctx: ToolContext, path: DirectPath): Promise<string> {
  if (path === "paired") {
    ctx.config = { ...ctx.config, outsideAgent: true };
    return placed(env, peer, "syn-a");
  }
  const { panelId } = (await H.manage_live_panel(ctx, { action: "pin", title: "Panel", artifactId: "art_1", props: { n: 1 }, x: 420, y: 0 })) as { panelId: string };
  await until(() => leftOf(env.browser, panelId) !== undefined && env.storedDoc((d) => leftOf(d, panelId)) !== undefined, "the panel on the server");
  return panelId;
}
const removeDirect = (ctx: ToolContext, path: DirectPath, id: string) =>
  path === "panel" ? H.manage_live_panel(ctx, { action: "remove", panelId: id }) : H.remove_nodes(ctx, { nodeIds: [id] });
/** Swallows what the server sends the agent until `drop` closes the agent's socket: none of it ever arrives. */
function holdThenDrop(peer: CanvasPeer): () => Promise<void> {
  const provider = peer.provider, deliver = provider.onMessage.bind(provider);
  let passing = false;
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (passing) deliver(event); } });
  return async () => {
    const ws = (provider.configuration.websocketProvider as unknown as { webSocket: WebSocket | null }).webSocket;
    if (ws && ws.readyState !== WebSocket.CLOSED) await new Promise<void>((r) => { ws.addEventListener("close", () => r(), { once: true }); ws.close(); });
    passing = true; // a provider that reconnects hears the server again
  };
}
const REFUSED_DIRECT = "nothing was removed: the change did not reach the canvas: the sync server refused a change because the canvas changed first (someone else removed, edited, moved, relinked or filled the entries it rests on) and kept that change; this run's copy of the canvas was reloaded, so look at the canvas again";
const DROPPED_DIRECT = "nothing was removed: the change did not reach the canvas: the connection to the canvas dropped before the sync server confirmed a removal; this run's copy of the canvas was reloaded, so look at the canvas again";

it.each(DIRECT)("%s that the server refuses, with the connection dropped before the refusal arrives, is never resent after a reconnect: nothing is removed or charged, and the person's move stays", async (_name, path) => {
  await withSync(`direct-drop-${path}`, async (env) => {
    const peer = await env.agent();
    const ctx = env.ctxFor(peer, undoRoute(`direct-drop-${path}`).api);
    const id = await directTarget(env, peer, ctx, path), x0 = leftOf(peer.doc, id)!;
    await until(() => leftOf(env.browser, id) === x0, "the node in the browser");

    const drop = holdThenDrop(peer);
    moveBy(env.browser, [id], MOVE, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, id)) === x0 + MOVE, "the person's move on the server");
    expect(leftOf(peer.doc, id)).toBe(x0); // the agent still sees the node where it was

    const removing = removeDirect(ctx, path, id);
    await pause(300); // the removal went out and the server refused it; the refusal never arrives
    expect(env.storedDoc((d) => leftOf(d, id))).toBe(x0 + MOVE);
    await drop();
    await expect(removing).rejects.toThrow(DROPPED_DIRECT);
    expect(ctx.budget.removals).toBe(0);

    await pause(1500); // longer than the provider's reconnect delay: a reconnect would resend the removal by now
    expect(env.storedDoc((d) => leftOf(d, id))).toBe(x0 + MOVE);
    expect(leftOf(env.browser, id)).toBe(x0 + MOVE);
    expect(leftOf(ctx.canvas!, id)).toBe(x0 + MOVE); // the run reads the copy reloaded from the server
    const fresh = await env.agent();
    expect(leftOf(fresh.doc, id)).toBe(x0 + MOVE);
  });
}, 30_000);

it.each(DIRECT)("%s that the server refuses gives its charge back, so a legitimate removal still fits a budget of one, and that one stays charged", async (_name, path) => {
  await withSync(`direct-refused-${path}`, async (env) => {
    const peer = await env.agent();
    const ctx = env.ctxFor(peer, undoRoute(`direct-refused-${path}`).api);
    const id = await directTarget(env, peer, ctx, path), other = await placed(env, peer, "syn-b"), x0 = leftOf(peer.doc, id)!;
    ctx.config = { ...ctx.config, maxRemovals: 1 };
    await until(() => leftOf(env.browser, id) === x0, "the node in the browser");

    const release = holdIncoming(peer);
    moveBy(env.browser, [id], MOVE, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, id)) === x0 + MOVE, "the person's move on the server");
    const removing = removeDirect(ctx, path, id);
    await pause(300);
    release(); // the refusal arrives
    await expect(removing).rejects.toThrow(REFUSED_DIRECT);
    expect(ctx.budget.removals).toBe(0);
    await pause(300);
    for (const at of [env.storedDoc((d) => leftOf(d, id)), leftOf(env.browser, id), leftOf(ctx.canvas!, id)]) expect(at).toBe(x0 + MOVE);

    // stored, so charged: the next removal finds the budget spent
    expect(await H.remove_nodes(ctx, { nodeIds: [other] })).toMatchObject({ removed: [other] });
    expect(ctx.budget.removals).toBe(1);
    await until(() => !env.stored().includes(other) && !ids(env.browser).includes(other), "the removal on the server");
    await expect(removeDirect(ctx, path, id)).rejects.toThrow("this run may remove at most 1 nodes (0 left)");
    expect(env.storedDoc((d) => leftOf(d, id))).toBe(x0 + MOVE);
  });
}, 30_000);

it.each(DIRECT)("%s that the server answers only after the flush gives up stays charged as unknown until the server's copy shows it never applied", async (_name, path) => {
  await withSync(`direct-slow-${path}`, async (env) => {
    const peer = await env.agent({ timeoutMs: 1000 });
    const ctx = env.ctxFor(peer, undoRoute(`direct-slow-${path}`).api);
    const id = await directTarget(env, peer, ctx, path), other = await placed(env, peer, "syn-b"), x0 = leftOf(peer.doc, id)!;
    ctx.config = { ...ctx.config, maxRemovals: 1 };
    await until(() => leftOf(env.browser, id) === x0, "the node in the browser");

    const release = holdIncoming(peer);
    moveBy(env.browser, [id], MOVE, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, id)) === x0 + MOVE, "the person's move on the server");
    await expect(removeDirect(ctx, path, id)).rejects.toThrow(
      "the removal was sent, but the sync server has neither confirmed nor refused it (the sync server did not confirm the write), so it may not be on the canvas; look at the canvas before you remove anything else. Until the canvas shows whether it applied, it counts against this run's removals",
    );
    expect(ctx.budget.removals).toBe(1);
    await expect(H.remove_nodes(ctx, { nodeIds: [other] })).rejects.toThrow(
      "this run may remove at most 1 nodes (0 left); 1 of them is in a removal the sync server has not confirmed or refused yet, counted until the canvas shows whether it applied",
    );

    release(); // the refusal arrives, long after the flush gave up
    await until(() => !peer.live(), "the refusal at the agent");
    expect(await H.remove_nodes(ctx, { nodeIds: [other] })).toMatchObject({ removed: [other] });
    expect(ctx.budget.removals).toBe(1); // other's alone: the refused removal was settled from the reloaded copy
    await until(() => !env.stored().includes(other), "the removal on the server");
    expect(env.storedDoc((d) => leftOf(d, id))).toBe(x0 + MOVE);
  });
}, 30_000);

/**
 * Closes the agent's socket and holds the close event until the returned release: the agent still sees a live
 * connection, and what it writes meanwhile is never sent.
 */
function closeUnheard(peer: CanvasPeer): () => Promise<void> {
  const wp = peer.provider.configuration.websocketProvider as unknown as { emit(event: string, ...args: unknown[]): unknown; webSocket: WebSocket | null };
  const emit = wp.emit.bind(wp);
  let heard: unknown[] | null = null;
  Object.assign(wp, { emit: (event: string, ...args: unknown[]) => { if (event !== "close") return emit(event, ...args); heard = args; return undefined; } });
  wp.webSocket!.close();
  return async () => {
    await until(() => heard !== null, "the socket closed");
    delete (wp as { emit?: unknown }).emit;
    emit("close", ...heard!);
  };
}
const itemsOf = (doc: Y.Doc, itemId: string) => listItemNodes(doc).filter((n) => n.itemId === itemId).map((n) => n.id);

it.each(DIRECT)("%s the server stored keeps its charge when a later write to the same copy never leaves: a budget of one allows no second removal", async (_name, path) => {
  await withSync(`direct-late-write-${path}`, async (env) => {
    const peer = await env.agent();
    const ctx = env.ctxFor(peer, undoRoute(`direct-late-write-${path}`).api);
    const id = await directTarget(env, peer, ctx, path), other = await placed(env, peer, "syn-b");
    ctx.config = { ...ctx.config, maxRemovals: 1 };

    holdIncoming(peer); // the server's acknowledgements never reach the agent
    const removing = removeDirect(ctx, path, id);
    await until(() => env.storedDoc((d) => leftOf(d, id)) === undefined, "the removal stored on the server");
    // the socket closes, and a placement writes the same copy before the agent hears of it
    const copy = peer.doc, heard = closeUnheard(peer);
    const late = H.place_item(ctx, { itemId: "syn-late", x: 900, y: 0 });
    await until(() => itemsOf(copy, "syn-late").length === 1, "the placement in the agent's copy");
    await heard();

    await expect(removing).resolves.toMatchObject(path === "panel" ? { panelId: id, removed: true } : { removed: [id] });
    await expect(late).rejects.toThrow("the change did not reach the canvas: the connection to the canvas dropped before the sync server confirmed a removal; this run's copy of the canvas was reloaded, so look at the canvas again");
    expect(ctx.budget.removals).toBe(1);
    await expect(H.remove_nodes(ctx, { nodeIds: [other] })).rejects.toThrow("this run may remove at most 1 nodes (0 left)");
    await pause(300);
    expect(env.stored()).toEqual([other]);
    expect(leftOf(ctx.canvas!, id)).toBeUndefined();
  });
}, 30_000);

it.each(DIRECT)("a placement the server stored before %s it refuses is reported placed, so a retry never stores a second copy", async (_name, path) => {
  await withSync(`direct-early-write-${path}`, async (env) => {
    const peer = await env.agent();
    const ctx = env.ctxFor(peer, undoRoute(`direct-early-write-${path}`).api);
    const id = await directTarget(env, peer, ctx, path), x0 = leftOf(peer.doc, id)!;
    await until(() => leftOf(env.browser, id) === x0, "the node in the browser");

    const release = holdIncoming(peer);
    moveBy(env.browser, [id], MOVE, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, id)) === x0 + MOVE, "the person's move on the server");
    const placing = H.place_item(ctx, { itemId: "syn-late", x: 900, y: 0 });
    await until(() => env.storedDoc((d) => itemsOf(d, "syn-late")).length === 1, "the placement stored on the server");
    const removing = removeDirect(ctx, path, id);
    await pause(300); // the stale removal went out and the server refused it
    release();

    const placed1 = (await placing) as { nodeId: string };
    await expect(removing).rejects.toThrow(REFUSED_DIRECT);
    expect(ctx.budget.removals).toBe(0);
    expect(env.storedDoc((d) => itemsOf(d, "syn-late"))).toEqual([placed1.nodeId]);
    expect(itemsOf(ctx.canvas!, "syn-late")).toEqual([placed1.nodeId]);
    expect(env.storedDoc((d) => leftOf(d, id))).toBe(x0 + MOVE);
  });
}, 30_000);

it("a removal that waits behind one the server refuses removes from the reloaded copy: it goes through on one record, and only the refused one is cancelled", async () => {
  await withSync("remove-queued-removal", async (env) => {
    const peer = await env.agent();
    const a = await placed(env, peer, "syn-a"), b = await placed(env, peer, "syn-b");
    await until(() => leftOf(env.browser, a) === 0 && leftOf(env.browser, b) === 0, "the cards in the browser");

    // the person moves a; the agent hears of it only after its removal of a went out, and b's removal waits behind it
    let register = () => {}, release = () => {};
    const registered = new Promise<void>((r) => { register = r; });
    const route = undoRoute("remove-queued-removal", async (k) => { if (k.changeId === 1) { await registered; setTimeout(release, 200); } });
    release = holdIncoming(peer);
    moveBy(env.browser, [a], 100, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, a)) === 100, "the person's move on the server");

    const ctx = env.ctxFor(peer, route.api), stale = peer.doc;
    const first = H.remove_nodes(ctx, { nodeIds: [a] });
    await until(() => route.kept.length === 1, "a's record, not yet answered");
    const second = H.remove_nodes(ctx, { nodeIds: [b] });
    await pause(200);
    register();
    await expect(first).rejects.toThrow(STALE);
    expect(await second).toMatchObject({ removed: [b], undoRecorded: true });
    expect(ctx.canvas).not.toBe(stale);
    expect(route.kept.map((k) => k.inverse.removed)).toEqual([[a], [b]]);
    expect(route.cancels).toEqual([1]); // a's alone
    expect(ctx.budget.removals).toBe(1);
    await until(() => !env.stored().includes(b) && !ids(env.browser).includes(b), "b's removal on the server");
    expect(env.storedDoc((d) => leftOf(d, a))).toBe(100);
    expect(undoReceipt(env, route.kept)).toEqual({ restored: [b], notApplied: [a] });
  });
}, 30_000);

it("a clip whose make arrives after another call's refused removal reloaded the canvas links its frame on the reloaded copy: the make it reports is on the server", async () => {
  await withSync("clip-over-reload", async (env) => {
    const peer = await env.agent(), MAKE = "m_" + "c".repeat(32), route = undoRoute("clip-over-reload");
    let frameId: string | null = null, answer = () => {};
    const answered = new Promise<void>((r) => { answer = r; });
    const ctx = env.ctxFor(peer, async (path, init) => {
      const method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : null;
      if (method === "POST" && path === "/makes") {
        frameId = body.frameId;
        await answered; // the web API answers only after the reload
        return jsonRes(201, { make: { id: MAKE, rev: 0, canvasId: "clip-over-reload", frameId, makeType: "clip", title: body.title } });
      }
      if (method === "PUT" && path === `/makes/${MAKE}/clip`) return jsonRes(200, { make: { id: MAKE, rev: 1, canvasId: "clip-over-reload", frameId, makeType: "clip", title: "Clip" }, timeline: body.timeline, sources: {}, problems: [], job: null, output: null });
      if (method === "DELETE") return jsonRes(200, {});
      return route.api(path, init);
    });
    const panelId = await directTarget(env, peer, ctx, "panel"), x0 = leftOf(peer.doc, panelId)!;
    await until(() => leftOf(env.browser, panelId) === x0, "the panel in the browser");

    // the clip makes its frame and waits on the web API for its make
    const clip = H.make_clip(ctx, { presetId: "clip-wide", title: "Clip", segments: [{ itemId: "syn-clip", durationS: 2 }] } as never);
    await until(() => frameId !== null && env.storedDoc((d) => getFrame(d, frameId!)) !== undefined, "the clip's frame on the server");

    // meanwhile the person moves the panel, and the agent's stale removal of it is refused: the peer reloads the canvas
    const release = holdIncoming(peer);
    moveBy(env.browser, [panelId], MOVE, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, panelId)) === x0 + MOVE, "the person's move on the server");
    const stale = peer.doc, removing = removeDirect(ctx, "panel", panelId);
    await pause(300);
    release();
    await expect(removing).rejects.toThrow(REFUSED_DIRECT);
    expect(ctx.canvas).not.toBe(stale);

    answer();
    const out = parseUntrusted(await clip);
    expect(out).toMatchObject({ makeId: MAKE, frameId });
    expect(getFrame(ctx.canvas!, frameId!)?.makeId).toBe(MAKE);
    // reported, so on the server (confirmed before the tool answered) and, through it, in the person's browser
    expect(env.storedDoc((d) => getFrame(d, frameId!)?.makeId)).toBe(MAKE);
    await until(() => getFrame(env.browser, frameId!)?.makeId === MAKE, "the frame's make in the browser");
    expect(ctx.budget.maker?.nodes).toBe(2);
  });
}, 30_000);

/**
 * The agent's incoming messages wait; `next` hands over those up to and including the next acknowledgement. With
 * `answers`, the server's sync step 1 and step 2 still go through, so a call that reads the canvas as the server holds
 * it (latest) gets its answer while acknowledgements and other writers' updates wait.
 */
function holdAcks(peer: CanvasPeer, { answers = false } = {}): { next: () => void; held: () => number; release: () => void } {
  const provider = peer.provider, held: MessageEvent[] = [], deliver = provider.onMessage.bind(provider);
  let holding = true;
  // a message starts with the document name (one length byte for these short names), then its type
  const at = (e: MessageEvent) => { const bytes = new Uint8Array(e.data as ArrayBuffer); return [bytes[1 + bytes[0]!], bytes[2 + bytes[0]!]] as const; };
  const isAnswer = (e: MessageEvent) => { const [type, sub] = at(e); return type === MessageType.Sync && (sub === 0 || sub === 1); };
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (holding && !(answers && isAnswer(event))) held.push(event); else deliver(event); } });
  const isAck = (e: MessageEvent) => at(e)[0] === MessageType.SyncStatus;
  return {
    next: () => { for (;;) { const e = held.shift(); if (!e) throw new Error("no acknowledgement held"); deliver(e); if (isAck(e)) return; } },
    held: () => held.filter(isAck).length,
    release: () => { holding = false; for (const e of held.splice(0)) deliver(e); },
  };
}

it("a placement the server acknowledged is confirmed while another call's later one still waits for its acknowledgement, so neither is retried into a second copy", async () => {
  await withSync("ack-per-call", async (env) => {
    const peer = await env.agent({ timeoutMs: 1500 });
    const ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" }));
    await peer.flush(); // the peer's own sync is acknowledged: every acknowledgement from here is a placement's
    const acks = holdAcks(peer), done: string[] = [];
    const first = H.place_item(ctx, { itemId: "syn-a", x: 0, y: 0 }), second = H.place_item(ctx, { itemId: "syn-b", x: 600, y: 0 });
    for (const [p, name] of [[first, "syn-a"], [second, "syn-b"]] as const) p.then(() => done.push(name), () => done.push(name + " failed"));
    await until(() => env.storedDoc((d) => itemsOf(d, "syn-a").length + itemsOf(d, "syn-b").length) === 2, "both placements on the server");
    await pause(100);

    // the acknowledgements reach the agent one at a time: the first placement is confirmed while the second's is held
    while (!done.length) { acks.next(); await pause(50); }
    expect(done).toEqual(["syn-a"]);
    expect(acks.held()).toBeGreaterThan(0);
    acks.release();
    const [a, b] = (await Promise.all([first, second])) as { nodeId: string }[];
    expect(env.storedDoc((d) => [itemsOf(d, "syn-a"), itemsOf(d, "syn-b")])).toEqual([[a!.nodeId], [b!.nodeId]]);
    expect([itemsOf(ctx.canvas!, "syn-a"), itemsOf(ctx.canvas!, "syn-b")]).toEqual([[a!.nodeId], [b!.nodeId]]);
  });
}, 30_000);

it("a clip whose make arrives while a removal the server refuses is on its way links its frame on the reloaded copy, never on the copy the server drops: the make it reports is on the server", async () => {
  await withSync("clip-link-lost", async (env) => {
    const peer = await env.agent(), MAKE = "m_" + "d".repeat(32), route = undoRoute("clip-link-lost"), deleted: string[] = [];
    let frameId: string | null = null, answerMake = () => {}, answerPut = () => {};
    const makeAnswered = new Promise<void>((r) => { answerMake = r; }), putAnswered = new Promise<void>((r) => { answerPut = r; });
    const ctx = env.ctxFor(peer, async (path, init) => {
      const method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : null;
      if (method === "POST" && path === "/makes") {
        frameId = body.frameId;
        await makeAnswered;
        return jsonRes(201, { make: { id: MAKE, rev: 0, canvasId: "clip-link-lost", frameId, makeType: "clip", title: body.title } });
      }
      if (method === "PUT" && path === `/makes/${MAKE}/clip`) {
        await putAnswered;
        return jsonRes(200, { make: { id: MAKE, rev: 1, canvasId: "clip-link-lost", frameId, makeType: "clip", title: "Clip" }, timeline: body.timeline, sources: {}, problems: [], job: null, output: null });
      }
      if (method === "DELETE") { deleted.push(path); return jsonRes(200, {}); }
      return route.api(path, init);
    });
    const panelId = await directTarget(env, peer, ctx, "panel"), x0 = leftOf(peer.doc, panelId)!;
    await until(() => leftOf(env.browser, panelId) === x0, "the panel in the browser");

    // the clip makes its frame, which the server stores, and waits on the web API for its make
    const clip = H.make_clip(ctx, { presetId: "clip-wide", title: "Clip", segments: [{ itemId: "syn-clip", durationS: 2 }] } as never);
    await until(() => frameId !== null && !!env.storedDoc((d) => getFrame(d, frameId!)), "the clip's frame on the server");

    // the person moves the panel; the agent's stale removal of it goes out and the server refuses it. The make arrives
    // before the agent hears of the refusal: the clip reads the canvas as the server holds it before it links its frame,
    // so it writes nothing to the copy the server is about to drop, and links its frame on the reloaded one
    const release = holdIncoming(peer);
    moveBy(env.browser, [panelId], MOVE, 0, LOCAL);
    await until(() => env.storedDoc((d) => leftOf(d, panelId)) === x0 + MOVE, "the person's move on the server");
    const stale = peer.doc, removing = removeDirect(ctx, "panel", panelId);
    await pause(300);
    answerMake();
    await pause(300);
    expect(getFrame(stale, frameId!)?.makeId).toBeNull();
    release();
    await expect(removing).rejects.toThrow(REFUSED_DIRECT);
    expect(ctx.canvas).not.toBe(stale);

    answerPut();
    const out = parseUntrusted(await clip);
    expect(out).toMatchObject({ makeId: MAKE, frameId });
    expect(getFrame(stale, frameId!)?.makeId).toBeNull();
    expect(getFrame(ctx.canvas!, frameId!)?.makeId).toBe(MAKE);
    // reported, so on the server (confirmed before the tool answered) and, through it, in the person's browser
    expect(env.storedDoc((d) => getFrame(d, frameId!)?.makeId)).toBe(MAKE);
    await until(() => getFrame(env.browser, frameId!)?.makeId === MAKE, "the frame's make in the browser");
    expect(deleted).toEqual([]);
    expect(ctx.budget.maker?.nodes).toBe(2);
  });
}, 30_000);

it("a repeat of a placement the server acknowledged is confirmed by that placement while another call's later one still waits for its acknowledgement", async () => {
  await withSync("ack-repeat", async (env) => {
    const peer = await env.agent({ timeoutMs: 1500 });
    const ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" }));
    const op = { operationId: "op-a", items: [{ itemId: "syn-a", x: 0, y: 0 }] } as never;
    const first = (await H.place_assets(ctx, op)) as { nodeIds: string[] };
    await peer.flush(); // every acknowledgement from here is the next placement's
    // the repeat reads the canvas as the server holds it, before and after it judges its slots, so the server's sync
    // answers go through; the acknowledgements wait
    const acks = holdAcks(peer, { answers: true });
    let bDone = false;
    const second = H.place_item(ctx, { itemId: "syn-b", x: 600, y: 0 }).finally(() => { bDone = true; });
    await until(() => env.storedDoc((d) => itemsOf(d, "syn-b")).length === 1, "the second placement on the server");
    await pause(100);

    // the repeat writes nothing: it rests on the first placement alone, which the server acknowledged
    const repeat = (await H.place_assets(ctx, op)) as { nodeIds: string[]; outcomes: { status: string }[] };
    expect(repeat.outcomes.map((o) => o.status)).toEqual(["already_placed"]);
    expect(repeat.nodeIds).toEqual(first.nodeIds);
    expect(bDone).toBe(false);
    expect(acks.held()).toBeGreaterThan(0);
    acks.release();
    const b = (await second) as { nodeId: string };
    expect(env.storedDoc((d) => [itemsOf(d, "syn-a"), itemsOf(d, "syn-b")])).toEqual([first.nodeIds, [b.nodeId]]);
  });
}, 30_000);

/**
 * The server's broadcast of other writers' updates to the agent waits; everything else goes through, the acknowledgement
 * of the agent's own writes and the server's answers to its sync requests included.
 */
function holdBroadcasts(peer: CanvasPeer): () => void {
  const provider = peer.provider, held: MessageEvent[] = [], deliver = provider.onMessage.bind(provider);
  let holding = true;
  const isUpdate = (e: MessageEvent) => { const b = new Uint8Array(e.data as ArrayBuffer), at = 1 + b[0]!; return b[at] === MessageType.Sync && b[at + 1] === 2; };
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (holding && isUpdate(event)) held.push(event); else deliver(event); } });
  return () => { holding = false; for (const e of held.splice(0)) deliver(e); };
}

it("two peers that fill one slot at once with different items (same operation and key) report it once: the write the canvas kept is placed, the other is a slot_conflict", async () => {
  await withSync("slot-race", async (env) => {
    const one = await env.agent({ timeoutMs: 3000 }), two = await env.agent({ timeoutMs: 3000 });
    // Yjs keeps the higher client id's entry when two writers set one key at once
    const [low, high] = one.doc.clientID < two.doc.clientID ? [one, two] : [two, one];
    const api = async () => jsonRes(404, { error: "not found" });
    const entry = (itemId: string) => ({ operationId: "op-race", items: [{ itemId, key: "hero", x: 0, y: 0 }] }) as never;
    // the lower id hears of the other peer's placement late: the other peer fills the slot right after this call read
    // the canvas, so both write the slot while it is empty in their own copy
    const release = holdBroadcasts(low);
    try {
      const ctx = env.ctxFor(low, api), read = ctx.latest!;
      let slot: string | null = null;
      ctx.latest = async () => {
        await read();
        if (slot) return;
        const won = (await H.place_assets(env.ctxFor(high, api), entry("syn-b"))) as { nodeIds: string[]; outcomes: { status: string }[] };
        expect(won.outcomes.map((o) => o.status)).toEqual(["placed"]);
        slot = won.nodeIds[0]!;
        expect(get(low.doc, "artboards", slot)).toBeUndefined(); // not seen yet: the slot is empty in its copy
      };
      // A sync server that keeps a key with the first exact writer stored (lane 2, after e812d5f) refuses this write and
      // the peer reloads, so the call judges the slot again on the reloaded copy and finds it filled. One that lets Yjs
      // keep the higher client id stores it, and the call's recheck finds the slot taken at once.
      const lost = await H.place_assets(ctx, entry("syn-a")).then(() => null, (e: Error) => e);
      expect(lost?.message).toMatch(/^place_assets placed nothing on canvas slot-race: /);
      expect(JSON.parse(lost!.message.slice(lost!.message.indexOf(": ") + 2)).outcomes).toEqual([
        expect.objectContaining({ index: 0, itemId: "syn-a", status: "failed", code: "slot_conflict", retryable: false }),
      ]);
      // the canvas kept the higher id's write: syn-b at that id, syn-a nowhere
      expect(env.storedDoc((d) => [itemsOf(d, "syn-b"), itemsOf(d, "syn-a")])).toEqual([[slot], []]);
    } finally { release(); }
  });
}, 30_000);

it("a batch with one slot another peer filled first places its other entries and reports that one alone as a slot_conflict, even when the server refuses the batch's first write", async () => {
  await withSync("slot-race-mixed", async (env) => {
    const one = await env.agent({ timeoutMs: 3000 }), two = await env.agent({ timeoutMs: 3000 });
    const [low, high] = one.doc.clientID < two.doc.clientID ? [one, two] : [two, one];
    const api = async () => jsonRes(404, { error: "not found" });
    const release = holdBroadcasts(low);
    try {
      // the other peer fills hero right after this call read the canvas, and this call hears of it only later: it judges
      // hero free and writes both entries in one update, which the server refuses as a whole (the first exact writer
      // it stored keeps a key), so side's card is refused with it
      const ctx = env.ctxFor(low, api), read = ctx.latest!, stale = low.doc;
      let hero: string | null = null;
      ctx.latest = async () => {
        await read();
        if (hero) return;
        hero = ((await H.place_assets(env.ctxFor(high, api), { operationId: "op-mixed", items: [{ itemId: "syn-b", key: "hero", x: 0, y: 0 }] } as never)) as { nodeIds: string[] }).nodeIds[0]!;
        expect(get(low.doc, "artboards", hero)).toBeUndefined();
      };
      const out = (await H.place_assets(ctx, { operationId: "op-mixed", items: [{ itemId: "syn-a", key: "hero", x: 0, y: 0 }, { itemId: "syn-c", key: "side", x: 600, y: 0 }] } as never)) as { nodeIds: string[]; outcomes: { index: number; status: string; code?: string; retryable?: boolean; nodeId?: string }[] };
      expect(ctx.canvas).not.toBe(stale); // the refusal reloaded the copy
      expect(out.outcomes).toEqual([
        expect.objectContaining({ index: 0, itemId: "syn-a", status: "failed", code: "slot_conflict", retryable: false }),
        expect.objectContaining({ index: 1, itemId: "syn-c", status: "placed" }),
      ]);
      const side = out.outcomes[1]!.nodeId!;
      expect(out.nodeIds).toEqual([side]);
      // what the call reports placed is on the server; the contested key keeps the first writer's card
      expect(env.storedDoc((d) => [itemsOf(d, "syn-b"), itemsOf(d, "syn-a"), itemsOf(d, "syn-c")])).toEqual([[hero], [], [side]]);
    } finally { release(); }
  });
}, 30_000);

it.each([["after", true], ["before", false]] as const)("a placement that missed a person's deletion of its slot does not fill the slot again (second agent's client id sorts %s the first's): the call fails, and the slot stays empty", async (order, higher) => {
  await withSync(`slot-deleted-${order}`, async (env) => {
    const one = await env.agent({ timeoutMs: 3000 }), two = await env.agent({ timeoutMs: 3000 });
    const [low, high] = one.doc.clientID < two.doc.clientID ? [one, two] : [two, one];
    const [first, second] = higher ? [low, high] : [high, low];
    const api = async () => jsonRes(404, { error: "not found" });
    const entry = { operationId: "op-deleted", items: [{ itemId: "syn-a", key: "hero", x: 0, y: 0 }] } as never;
    // the second agent hears of the first's placement, and of the person's deletion, only late: both happen right after
    // its call read the canvas, so it writes the slot while the slot is empty in its copy
    const release = holdBroadcasts(second);
    try {
      const ctx = env.ctxFor(second, api), read = ctx.latest!;
      let slot: string | null = null;
      ctx.latest = async () => {
        await read();
        if (slot) return;
        const placed = (await H.place_assets(env.ctxFor(first, api), entry)) as { nodeIds: string[]; outcomes: { status: string }[] };
        expect(placed.outcomes.map((o) => o.status)).toEqual(["placed"]);
        slot = placed.nodeIds[0]!;
        await until(() => get(env.browser, "artboards", slot!) !== undefined, "the card in the browser");
        remove(env.browser, [slot], LOCAL);
        await until(() => env.storedDoc((d) => get(d, "artboards", slot!)) === undefined, "the person's deletion on the server");
        expect(get(second.doc, "artboards", slot)).toBeUndefined(); // neither seen: the slot is empty in its copy
      };
      const out = await H.place_assets(ctx, entry).then(() => null, (e: Error) => e);
      expect(out?.message).toMatch(/^place_assets placed nothing on canvas slot-deleted-/);
      expect(JSON.parse(out!.message.slice(out!.message.indexOf(": ") + 2)).outcomes).toEqual([
        expect.objectContaining({ index: 0, itemId: "syn-a", status: "failed", code: "slot_conflict", error: expect.stringContaining("was deleted from the canvas") }),
      ]);
      await pause(300);
      expect(env.storedDoc((d) => [get(d, "artboards", slot!), itemsOf(d, "syn-a")])).toEqual([undefined, []]);
      expect(itemsOf(env.browser, "syn-a")).toEqual([]);
    } finally { release(); }
  });
}, 30_000);

it("a clip whose frame a person links to another make while the clip waits, behind a reload, stops: no poster on that frame, its link kept, and the clip's own make left behind, named", async () => {
  await withSync("clip-link-changed", async (env) => {
    const peer = await env.agent(), MAKE = "m_" + "a".repeat(32), OTHER = "m_" + "b".repeat(32), route = undoRoute("clip-link-changed"), deleted: string[] = [];
    let frameId: string | null = null, answerPut = () => {};
    const putAnswered = new Promise<void>((r) => { answerPut = r; });
    const ctx = env.ctxFor(peer, async (path, init) => {
      const method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : null;
      if (method === "POST" && path === "/makes") { frameId = body.frameId; return jsonRes(201, { make: { id: MAKE, rev: 0, canvasId: "clip-link-changed", frameId, makeType: "clip", title: body.title } }); }
      if (method === "PUT" && path === `/makes/${MAKE}/clip`) {
        await putAnswered;
        return jsonRes(200, { make: { id: MAKE, rev: 1, canvasId: "clip-link-changed", frameId, makeType: "clip", title: "Clip" }, timeline: body.timeline, sources: {}, problems: [], job: null, output: null });
      }
      if (method === "DELETE") { deleted.push(path); return jsonRes(200, {}); }
      return route.api(path, init);
    });
    // the clip's first item has a poster, which the clip lays on its frame once the timeline is saved
    const library = ctx.api;
    ctx.api = async (path, init) => path === "/items/syn-clip"
      ? jsonRes(200, { item: { id: "syn-clip", kind: "image", title: "Clip", payload: { media: CLIP_MEDIA } } })
      : library(path, init);
    const panelId = await directTarget(env, peer, ctx, "panel"), x0 = leftOf(peer.doc, panelId)!;
    await until(() => leftOf(env.browser, panelId) === x0, "the panel in the browser");

    // the clip makes its frame, links its make, and waits on the web API for its timeline
    const clip = H.make_clip(ctx, { presetId: "clip-wide", title: "Clip", segments: [{ itemId: "syn-clip", durationS: 2 }] } as never);
    await until(() => frameId !== null && env.storedDoc((d) => getFrame(d, frameId!)?.makeId) === MAKE && getFrame(env.browser, frameId!)?.makeId === MAKE, "the clip's link on the server and in the browser");

    // the person links the frame to another make, and moves the panel; the agent's stale removal of it is refused,
    // so the peer reloads the canvas while the clip still waits
    const release = holdIncoming(peer);
    setFrameMake(env.browser, frameId!, OTHER, LOCAL);
    moveBy(env.browser, [panelId], MOVE, 0, LOCAL);
    await until(() => env.storedDoc((d) => [getFrame(d, frameId!)?.makeId, leftOf(d, panelId)]).join() === [OTHER, x0 + MOVE].join(), "the person's changes on the server");
    const stale = peer.doc, removing = removeDirect(ctx, "panel", panelId);
    await pause(300);
    release();
    await expect(removing).rejects.toThrow(REFUSED_DIRECT);
    expect(ctx.canvas).not.toBe(stale);

    answerPut();
    await expect(clip).rejects.toThrow(relinkLeft(frameId!, OTHER, MAKE));
    await pause(300);
    for (const read of [<T>(f: (d: Y.Doc) => T) => env.storedDoc(f), <T>(f: (d: Y.Doc) => T) => f(env.browser), <T>(f: (d: Y.Doc) => T) => f(ctx.canvas!)]) {
      expect(read((d) => getFrame(d, frameId!)?.makeId)).toBe(OTHER);
      expect(read((d) => frameChildren(d, frameId!).length)).toBe(0);
    }
    expect(deleted).toEqual([]); // a run's cleanup never deletes a make
  });
}, 30_000);

// A slot is judged on the canvas as the sync server holds it: before the call decides what is there, and again after
// its writes are confirmed, when only a live node of the entry's item counts as placed.
const SAVED = { id: "syn-web", kind: "image", title: "Saved", cover: null };
const saveCtx = (env: Env, peer: CanvasPeer) => {
  const ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" })), library = ctx.api;
  ctx.api = async (path, init) => (path === "/agent/research" ? jsonRes(200, { item: SAVED }) : library(path, init));
  return ctx;
};
const placeOnce = (operationId: string) => ({ operationId, items: [{ itemId: "syn-a", key: "hero", x: 0, y: 0 }] }) as never;
const outcomesOf = (e: Error | null) => JSON.parse(e!.message.slice(e!.message.indexOf(": ") + 2)).outcomes;
const DELETED = (key: string) => `the node for key ${key} was deleted from the canvas, so it is not placed again; use a new operationId for a new copy`;

it("a card the person deletes after the server acknowledged it, before the call reads the canvas again, is not reported placed", async () => {
  await withSync("deleted-after-ack", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 });
    const ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" }));
    await peer.flush();
    const acks = holdAcks(peer, { answers: true });
    const placing = H.place_assets(ctx, placeOnce("op-del")).then(() => null, (e: Error) => e);
    await until(() => env.storedDoc((d) => itemsOf(d, "syn-a")).length === 1, "the card on the server");
    const [slot] = env.storedDoc((d) => itemsOf(d, "syn-a"));
    await until(() => get(env.browser, "artboards", slot!) !== undefined, "the card in the browser");
    remove(env.browser, [slot!], LOCAL);
    await until(() => env.storedDoc((d) => itemsOf(d, "syn-a")).length === 0, "the person's deletion on the server");
    acks.release(); // the acknowledgement, then the read that brings the deletion
    const out = await placing;
    expect(out?.message).toMatch(/^place_assets placed nothing on canvas deleted-after-ack: /);
    expect(outcomesOf(out)).toEqual([expect.objectContaining({ status: "failed", code: "slot_conflict", error: DELETED("hero") })]);
    expect(itemsOf(ctx.canvas!, "syn-a")).toEqual([]);
  });
}, 30_000);

it("save_web_asset does not report a card the person deleted right after the server acknowledged it", async () => {
  await withSync("save-deleted-after-ack", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 });
    const ctx = saveCtx(env, peer);
    await peer.flush();
    const acks = holdAcks(peer, { answers: true });
    const saving = H.save_web_asset(ctx, { url: "https://example.com/saved.png", placeOnCanvas: true }).then(() => null, (e: Error) => e);
    await until(() => env.storedDoc((d) => itemsOf(d, SAVED.id)).length === 1, "the card on the server");
    const [card] = env.storedDoc((d) => itemsOf(d, SAVED.id));
    await until(() => get(env.browser, "artboards", card!) !== undefined, "the card in the browser");
    remove(env.browser, [card!], LOCAL);
    await until(() => env.storedDoc((d) => itemsOf(d, SAVED.id)).length === 0, "the person's deletion on the server");
    acks.release();
    const out = await saving;
    expect(out?.message).toBe(`save_web_asset saved item ${SAVED.id}, but its card ${card} on canvas save-deleted-after-ack was deleted right after it was placed; send the same call again to place one replacement`);
    // sent again, it places one replacement, which is on the server
    const again = parseUntrusted(await H.save_web_asset(ctx, { url: "https://example.com/saved.png", placeOnCanvas: true }));
    expect(again.placed.nodeId).not.toBe(card);
    expect(again.placed.alreadyPlaced).toBeUndefined();
    expect(env.storedDoc((d) => itemsOf(d, SAVED.id))).toEqual([again.placed.nodeId]);
  });
}, 30_000);

it("a repeat judges its slots on the server's canvas: a card the person deleted, whose deletion the agent has not heard of yet, is not reported already placed", async () => {
  await withSync("repeat-after-delete", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 });
    const ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" }));
    const first = (await H.place_assets(ctx, placeOnce("op-repeat"))) as { nodeIds: string[] };
    await until(() => get(env.browser, "artboards", first.nodeIds[0]!) !== undefined, "the card in the browser");
    const release = holdBroadcasts(peer);
    try {
      remove(env.browser, first.nodeIds, LOCAL);
      await until(() => env.storedDoc((d) => itemsOf(d, "syn-a")).length === 0, "the person's deletion on the server");
      expect(itemsOf(peer.doc, "syn-a")).toEqual(first.nodeIds); // the agent's copy has not heard of it
      const out = await H.place_assets(ctx, placeOnce("op-repeat")).then(() => null, (e: Error) => e);
      expect(out?.message).toMatch(/^place_assets placed nothing on canvas repeat-after-delete: /);
      expect(outcomesOf(out)).toEqual([expect.objectContaining({ status: "failed", code: "slot_conflict", error: DELETED("hero") })]);
      expect(env.storedDoc((d) => itemsOf(d, "syn-a"))).toEqual([]);
    } finally { release(); }
  });
}, 30_000);

it("a repeat save places the replacement when the person deleted the card, even before the agent heard of the deletion", async () => {
  await withSync("resave-after-delete", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 });
    const ctx = saveCtx(env, peer);
    const first = parseUntrusted(await H.save_web_asset(ctx, { url: "https://example.com/saved.png", placeOnCanvas: true }));
    const card = first.placed.nodeId as string;
    await until(() => get(env.browser, "artboards", card) !== undefined, "the card in the browser");
    const release = holdBroadcasts(peer);
    try {
      remove(env.browser, [card], LOCAL);
      await until(() => env.storedDoc((d) => itemsOf(d, SAVED.id)).length === 0, "the person's deletion on the server");
      expect(itemsOf(peer.doc, SAVED.id)).toEqual([card]);
      const again = parseUntrusted(await H.save_web_asset(ctx, { url: "https://example.com/saved.png", placeOnCanvas: true }));
      expect(again.placed.alreadyPlaced).toBeUndefined();
      expect(again.placed.nodeId).not.toBe(card);
      expect(env.storedDoc((d) => itemsOf(d, SAVED.id))).toEqual([again.placed.nodeId]);
    } finally { release(); }
  });
}, 30_000);

/**
 * The server's answers to the agent's reads of the canvas (sync step 2) and its broadcasts of other writers' updates
 * wait; acknowledgements and everything else go through. `first` hands over what waits up to the first answer.
 */
function holdAnswers(peer: CanvasPeer) {
  const provider = peer.provider, held: MessageEvent[] = [], deliver = provider.onMessage.bind(provider);
  let holding = true;
  const sub = (e: MessageEvent) => { const b = new Uint8Array(e.data as ArrayBuffer), at = 1 + b[0]!; return b[at] === MessageType.Sync ? b[at + 1]! : -1; };
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (holding && (sub(event) === 1 || sub(event) === 2)) held.push(event); else deliver(event); } });
  return {
    answers: () => held.filter((e) => sub(e) === 1).length,
    first: () => { for (;;) { const e = held.shift(); if (!e) throw new Error("no answer held"); deliver(e); if (sub(e) === 1) return; } },
    release: () => { holding = false; for (const e of held.splice(0)) deliver(e); },
  };
}
/**
 * The call's `n`-th read of the canvas overlaps another read on the same peer: the server answered that one before a
 * person's `change`, and its answer reaches the agent first. The rest, the answer to the call's own read included,
 * reaches it 300 ms later, by when a call that took the other read's answer for its own has acted on it.
 */
function overlapRead(peer: CanvasPeer, ctx: ToolContext, n: number, change: () => Promise<void>): { raced: () => boolean } {
  const read = ctx.latest!;
  let reads = 0, raced = false;
  ctx.latest = async () => {
    if (++reads !== n) return read();
    const hold = holdAnswers(peer);
    const other = peer.latest().then(() => {}, () => {}); // another call's read, still on its way
    await until(() => hold.answers() === 1, "the answer to the other read");
    await change();
    const mine = read();
    await until(() => hold.answers() === 2, "the answer to this call's read");
    hold.first();
    setTimeout(hold.release, 300);
    raced = true;
    await Promise.all([mine, other]);
  };
  return { raced: () => raced };
}
const deleteOnServer = (env: Env, itemId: string) => async () => {
  const cards = env.storedDoc((d) => itemsOf(d, itemId));
  await until(() => cards.every((id) => get(env.browser, "artboards", id) !== undefined), "the card in the browser");
  remove(env.browser, cards, LOCAL);
  await until(() => env.storedDoc((d) => itemsOf(d, itemId)).length === 0, "the person's deletion on the server");
};

it("a read of the canvas that overlaps another read takes only its own answer: a card the person deleted before the call's last read is not reported placed", async () => {
  await withSync("overlap-placed", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 });
    const ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" }));
    const race = overlapRead(peer, ctx, 2, deleteOnServer(env, "syn-a")); // the read after the server confirmed the card
    const out = await H.place_assets(ctx, placeOnce("op-overlap")).then(() => null, (e: Error) => e);
    expect(race.raced()).toBe(true);
    expect(out?.message).toMatch(/^place_assets placed nothing on canvas overlap-placed: /);
    expect(outcomesOf(out)).toEqual([expect.objectContaining({ status: "failed", code: "slot_conflict", error: DELETED("hero") })]);
    expect(env.storedDoc((d) => itemsOf(d, "syn-a"))).toEqual([]);
  });
}, 30_000);

it("a repeat whose last read overlaps another read does not report a card the person deleted as already placed", async () => {
  await withSync("overlap-repeat", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 });
    const ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" }));
    expect(((await H.place_assets(ctx, placeOnce("op-overlap-repeat"))) as { outcomes: { status: string }[] }).outcomes.map((o) => o.status)).toEqual(["placed"]);
    const race = overlapRead(peer, ctx, 2, deleteOnServer(env, "syn-a")); // the repeat finds the card, then reads again
    const out = await H.place_assets(ctx, placeOnce("op-overlap-repeat")).then(() => null, (e: Error) => e);
    expect(race.raced()).toBe(true);
    expect(out?.message).toMatch(/^place_assets placed nothing on canvas overlap-repeat: /);
    expect(outcomesOf(out)).toEqual([expect.objectContaining({ status: "failed", code: "slot_conflict", error: DELETED("hero") })]);
    expect(env.storedDoc((d) => itemsOf(d, "syn-a"))).toEqual([]);
  });
}, 30_000);

it("a repeat save whose last read overlaps another read does not report a card the person deleted as already placed", async () => {
  await withSync("overlap-resave", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 });
    const ctx = saveCtx(env, peer);
    const card = parseUntrusted(await H.save_web_asset(ctx, { url: "https://example.com/saved.png", placeOnCanvas: true })).placed.nodeId as string;
    const race = overlapRead(peer, ctx, 2, deleteOnServer(env, SAVED.id));
    const out = await H.save_web_asset(ctx, { url: "https://example.com/saved.png", placeOnCanvas: true }).then(() => null, (e: Error) => e);
    expect(race.raced()).toBe(true);
    expect(out?.message).toBe(`save_web_asset saved item ${SAVED.id}, but its card ${card} on canvas overlap-resave was deleted right after it was placed; send the same call again to place one replacement`);
    expect(env.storedDoc((d) => itemsOf(d, SAVED.id))).toEqual([]);
  });
}, 30_000);

// A maker call reads the canvas as the sync server holds it just before the writes that rest on what it found before it
// waited: a person's change made meanwhile stops it, even when the server's broadcast of that change has not reached the
// agent and nothing made the peer reload its copy. Its cleanup leaves the frame the person relinked, and its own make
// behind, named (a run's cleanup never deletes a make).
const relinkLeft = (frameId: string, other: string, make: string) =>
  `frame ${frameId} links make ${other} now: it changed while this call waited, so this call stopped and left the frame as it is. Cleanup was not complete: frame ${frameId} was left on the canvas: it links make ${other} now; make ${make} was left behind with no frame linking it.`;
function clipCall(env: Env, peer: CanvasPeer, canvasId: string, make: string, { poster = false } = {}) {
  const deleted: string[] = [];
  let frameId: string | null = null, answerPut = () => {};
  const putAnswered = new Promise<void>((r) => { answerPut = r; });
  const ctx = env.ctxFor(peer, async (path, init) => {
    const method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : null;
    if (method === "POST" && path === "/makes") { frameId = body.frameId; return jsonRes(201, { make: { id: make, rev: 0, canvasId, frameId, makeType: "clip", title: body.title } }); }
    if (method === "PUT" && path === `/makes/${make}/clip`) {
      await putAnswered;
      return jsonRes(200, { make: { id: make, rev: 1, canvasId, frameId, makeType: "clip", title: "Clip" }, timeline: body.timeline, sources: {}, problems: [], job: null, output: null });
    }
    if (method === "DELETE") { deleted.push(path); return jsonRes(200, {}); }
    return jsonRes(404, { error: "not found" });
  });
  // the clip's first item, with a poster the clip lays on its frame once the timeline is saved, or without one
  const library = ctx.api;
  ctx.api = async (path, init) => path === "/items/syn-clip"
    ? jsonRes(200, { item: { id: "syn-clip", kind: "image", title: "Clip", ...(poster ? { payload: { media: CLIP_MEDIA } } : {}) } })
    : library(path, init);
  const clip = H.make_clip(ctx, { presetId: "clip-wide", title: "Clip", segments: [{ itemId: "syn-clip", durationS: 2 }] } as never).then(parseUntrusted, (e: Error) => e);
  const linked = () => until(() => frameId !== null && env.storedDoc((d) => getFrame(d, frameId!)?.makeId) === make && getFrame(env.browser, frameId!)?.makeId === make, "the clip's link on the server and in the browser");
  return { ctx, clip, linked, answerPut, deleted, frame: () => frameId! };
}

it("a clip whose frame a person links to another make while the clip waits for its timeline stops before it lays its poster, even before the agent heard of the change and with no reload", async () => {
  await withSync("clip-relink-unheard", async (env) => {
    const peer = await env.agent(), MAKE = "m_" + "e".repeat(32), OTHER = "m_" + "f".repeat(32);
    const c = clipCall(env, peer, "clip-relink-unheard", MAKE, { poster: true });
    await c.linked();
    const copy = peer.doc, release = holdBroadcasts(peer);
    try {
      setFrameMake(env.browser, c.frame(), OTHER, LOCAL);
      await until(() => env.storedDoc((d) => getFrame(d, c.frame())?.makeId) === OTHER, "the person's link on the server");
      await pause(100);
      expect(getFrame(peer.doc, c.frame())?.makeId).toBe(MAKE); // the agent's copy has not heard of it
      c.answerPut();
      expect(((await c.clip) as Error).message).toBe(relinkLeft(c.frame(), OTHER, MAKE));
    } finally { release(); }
    await pause(300);
    expect(peer.doc).toBe(copy); // nothing was refused: the copy was never reloaded
    for (const read of [<T>(f: (d: Y.Doc) => T) => env.storedDoc(f), <T>(f: (d: Y.Doc) => T) => f(env.browser), <T>(f: (d: Y.Doc) => T) => f(peer.doc)]) {
      expect(read((d) => getFrame(d, c.frame())?.makeId)).toBe(OTHER);
      expect(read((d) => frameChildren(d, c.frame()).length)).toBe(0);
    }
    expect(c.deleted).toEqual([]);
  });
}, 30_000);

it("a clip whose frame a person deletes while the clip waits for its timeline fails, with no poster to lay, and leaves its make behind, named, even before the agent heard of the deletion", async () => {
  await withSync("clip-frame-deleted", async (env) => {
    const peer = await env.agent(), MAKE = "m_" + "9".repeat(32);
    const c = clipCall(env, peer, "clip-frame-deleted", MAKE);
    await c.linked();
    const release = holdBroadcasts(peer);
    try {
      remove(env.browser, [c.frame()], LOCAL);
      await until(() => !env.storedDoc((d) => getFrame(d, c.frame())), "the person's deletion on the server");
      await pause(100);
      expect(getFrame(peer.doc, c.frame())).toBeDefined(); // the agent's copy has not heard of it
      c.answerPut();
      expect(((await c.clip) as Error).message).toBe(`frame ${c.frame()} is not on the canvas: it was removed while this call waited, so this call stopped. Cleanup was not complete: make ${MAKE} was left behind with no frame linking it.`);
    } finally { release(); }
    expect(getFrame(peer.doc, c.frame())).toBeNull();
    expect(env.storedDoc((d) => getFrame(d, c.frame()))).toBeNull();
    expect(c.deleted).toEqual([]);
    expect(c.ctx.budget.maker?.nodes).toBe(0);
  });
}, 30_000);

it("a clip whose last read overlaps another read stops on a frame the person linked to another make before that read: no poster on it", async () => {
  await withSync("clip-overlap", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 }), MAKE = "m_" + "6".repeat(32), OTHER = "m_" + "5".repeat(32);
    const c = clipCall(env, peer, "clip-overlap", MAKE, { poster: true });
    await c.linked();
    const race = overlapRead(peer, c.ctx, 1, async () => { // the read after the timeline is saved, before the poster
      setFrameMake(env.browser, c.frame(), OTHER, LOCAL);
      await until(() => env.storedDoc((d) => getFrame(d, c.frame())?.makeId) === OTHER, "the person's link on the server");
    });
    c.answerPut();
    expect(((await c.clip) as Error).message).toBe(relinkLeft(c.frame(), OTHER, MAKE));
    expect(race.raced()).toBe(true);
    await pause(300);
    for (const read of [<T>(f: (d: Y.Doc) => T) => env.storedDoc(f), <T>(f: (d: Y.Doc) => T) => f(env.browser), <T>(f: (d: Y.Doc) => T) => f(peer.doc)]) {
      expect(read((d) => getFrame(d, c.frame())?.makeId)).toBe(OTHER);
      expect(read((d) => frameChildren(d, c.frame()).length)).toBe(0);
    }
    expect(c.deleted).toEqual([]);
  });
}, 30_000);

it("render_motion starts no render when a person links the frame to another make while it reads the make's render state, even before the agent heard of the change", async () => {
  await withSync("motion-relink-unheard", async (env) => {
    const peer = await env.agent(), MAKE = "m_" + "8".repeat(32), OTHER = "m_" + "7".repeat(32), by = `agent:${AGENT}` as const;
    const frameId = createFrame(peer.doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, by);
    setFrameMake(peer.doc, frameId, MAKE, by);
    await peer.flush();
    await until(() => getFrame(env.browser, frameId)?.makeId === MAKE, "the motion frame in the browser");
    const posted: string[] = [];
    let reading = false, answerRead = () => {};
    const readAnswered = new Promise<void>((r) => { answerRead = r; });
    const state = { job: null, outputJobId: null, output: null, fingerprint: "abcd1234" };
    const ctx = env.ctxFor(peer, async (path, init) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && path === `/makes/${MAKE}`) return jsonRes(200, { make: { id: MAKE, canvasId: "motion-relink-unheard", frameId, makeType: "motion", title: "Promo", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" } });
      if (method === "GET" && path === `/makes/${MAKE}/motion/render`) { reading = true; await readAnswered; return jsonRes(200, state); }
      if (method === "POST") { posted.push(path); return jsonRes(200, { ...state, job: { id: "r_" + "1".repeat(32), makeId: MAKE, status: "running", progress: 0, error: null, createdAt: "t", updatedAt: "t" } }); }
      return jsonRes(404, { error: "not found" });
    });
    const rendering = H.render_motion(ctx, { frameId } as never).then(parseUntrusted, (e: Error) => e);
    await until(() => reading, "the read of the make's render state");
    const release = holdBroadcasts(peer);
    try {
      setFrameMake(env.browser, frameId, OTHER, LOCAL);
      await until(() => env.storedDoc((d) => getFrame(d, frameId)?.makeId) === OTHER, "the person's link on the server");
      await pause(100);
      expect(getFrame(peer.doc, frameId)?.makeId).toBe(MAKE); // the agent's copy has not heard of it
      answerRead();
      expect(((await rendering) as Error).message).toBe(`frame ${frameId} links make ${OTHER} now: it changed while this call waited, so this call stopped and left the frame as it is`);
    } finally { release(); }
    expect(posted).toEqual([]);
    expect(ctx.budget.maker?.renders ?? 0).toBe(0);
    expect(env.storedDoc((d) => getFrame(d, frameId)?.makeId)).toBe(OTHER);
  });
}, 30_000);


it("a clip whose frame a person relinks right after the clip's last read, before the agent heard of it, lays no poster there: the sync server refuses the poster, and the clip stops", async () => {
  await withSync("clip-relink-after-read", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 }), MAKE = "m_" + "4".repeat(32), OTHER = "m_" + "3".repeat(32);
    const c = clipCall(env, peer, "clip-relink-after-read", MAKE, { poster: true });
    await c.linked();
    const copy = peer.doc, read = c.ctx.latest!;
    let release: (() => void) | null = null;
    // the read after the timeline is saved checks the link; the person relinks the frame right after it, and the agent
    // hears of that only later, so it lays its poster on a frame that, on the server, links another make
    c.ctx.latest = async () => {
      await read();
      if (release) return;
      release = holdBroadcasts(peer);
      setFrameMake(env.browser, c.frame(), OTHER, LOCAL);
      await until(() => env.storedDoc((d) => getFrame(d, c.frame())?.makeId) === OTHER, "the person's link on the server");
      expect(getFrame(peer.doc, c.frame())?.makeId).toBe(MAKE); // not heard of yet
    };
    c.answerPut();
    try {
      expect(((await c.clip) as Error).message).toBe(relinkLeft(c.frame(), OTHER, MAKE));
    } finally { (release as (() => void) | null)?.(); }
    expect(c.ctx.canvas).not.toBe(copy); // the server refused the poster, and the peer reloaded
    await pause(300);
    for (const look of [<T>(f: (d: Y.Doc) => T) => env.storedDoc(f), <T>(f: (d: Y.Doc) => T) => f(env.browser), <T>(f: (d: Y.Doc) => T) => f(c.ctx.canvas!)]) {
      expect(look((d) => getFrame(d, c.frame())?.makeId)).toBe(OTHER);
      expect(look((d) => frameChildren(d, c.frame()).length)).toBe(0);
    }
    expect(c.deleted).toEqual([]);
  });
}, 30_000);

it("a clip whose frame a person moves right after the clip's last read, before the agent heard of it, lays no poster there and leaves the frame where the person put it: the sync server refuses the poster, and the cleanup takes nothing back", async () => {
  await withSync("clip-moved-after-read", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 }), MAKE = "m_" + "2".repeat(32);
    const c = clipCall(env, peer, "clip-moved-after-read", MAKE, { poster: true });
    await c.linked();
    const copy = peer.doc, read = c.ctx.latest!, x0 = leftOf(peer.doc, c.frame())!;
    let release: (() => void) | null = null;
    // the read after the timeline is saved finds the frame as the clip left it; the person moves it 250 px right after
    // that read, and the agent hears of the move only later, so it lays its poster on a frame that moved on the server
    c.ctx.latest = async () => {
      await read();
      if (release) return;
      release = holdBroadcasts(peer);
      moveBy(env.browser, [c.frame()], 250, 0, LOCAL);
      await until(() => env.storedDoc((d) => leftOf(d, c.frame())) === x0 + 250, "the person's move on the server");
      expect(leftOf(peer.doc, c.frame())).toBe(x0); // not heard of yet
    };
    c.answerPut();
    let err: Error;
    try { err = (await c.clip) as Error; } finally { (release as (() => void) | null)?.(); }
    // the server refused the poster and kept the move; the cleanup leaves the moved frame, and the clip's make with it
    expect(err.message).toMatch(/^the change did not reach the canvas: the sync server refused a change because the canvas changed first/);
    expect(err.message).toContain(`. Cleanup was not complete: frame ${c.frame()} was left on the canvas: someone else changed it while this call ran; make ${MAKE} was left behind: frame ${c.frame()} links it.`);
    expect(c.ctx.canvas).not.toBe(copy); // the peer reloaded after the refusal
    await pause(300);
    for (const look of [<T>(f: (d: Y.Doc) => T) => env.storedDoc(f), <T>(f: (d: Y.Doc) => T) => f(env.browser), <T>(f: (d: Y.Doc) => T) => f(c.ctx.canvas!)]) {
      expect(look((d) => [leftOf(d, c.frame()), getFrame(d, c.frame())?.makeId, frameChildren(d, c.frame()).length])).toEqual([x0 + 250, MAKE, 0]);
    }
    expect(c.deleted).toEqual([]);
    expect(c.ctx.budget.maker?.nodes).toBe(2); // the frame stays on the canvas
  });
}, 30_000);

type Placement = { nodeIds: string[]; outcomes: { index: number; status: string; code?: string; retryable?: boolean; nodeId?: string; x?: number; y?: number }[]; placed: { nodeId: string; x: number; y: number }[]; retry?: unknown };

it("a batch the server refuses twice reports each entry as the server's canvas holds it: a slot another peer filled with the same entry is already placed, and a free one fails alone as retryable", async () => {
  await withSync("slot-race-twice", async (env) => {
    const one = await env.agent({ timeoutMs: 3000 }), two = await env.agent({ timeoutMs: 3000 });
    const [low, high] = one.doc.clientID < two.doc.clientID ? [one, two] : [two, one];
    const api = async () => jsonRes(404, { error: "not found" });
    const entry = (itemId: string, key: string, x: number) => ({ operationId: "op-twice", items: [{ itemId, key, x, y: 0 }] }) as never;
    const ctx = env.ctxFor(low, api), read = ctx.latest!, releases: (() => void)[] = [];
    let reads = 0, hero: string | null = null, side: string | null = null;
    // the other peer fills a slot of this batch right after each of its first two reads, and this call hears of it only
    // later: the first try writes hero over the other peer's card, the second side, and the server refuses both
    ctx.latest = async () => {
      await read();
      reads++;
      if (reads > 2) return;
      releases.push(holdBroadcasts(low));
      const out = (await H.place_assets(env.ctxFor(high, api), reads === 1 ? entry("syn-b", "hero", 0) : entry("syn-c", "side", 600))) as Placement;
      if (reads === 1) hero = out.nodeIds[0]!; else side = out.nodeIds[0]!;
      expect(get(low.doc, "artboards", out.nodeIds[0]!)).toBeUndefined(); // not heard of yet
    };
    try {
      const batch = { operationId: "op-twice", items: [{ itemId: "syn-a", key: "hero", x: 0, y: 0 }, { itemId: "syn-c", key: "side", x: 600, y: 0 }, { itemId: "syn-d", key: "tail", x: 1200, y: 0 }] } as never;
      const out = (await H.place_assets(ctx, batch)) as Placement;
      expect(reads).toBe(3); // the first try, the second, and the read of the canvas after the second refusal
      expect(out.outcomes).toEqual([
        expect.objectContaining({ index: 0, itemId: "syn-a", status: "failed", code: "slot_conflict", retryable: false }),
        expect.objectContaining({ index: 1, itemId: "syn-c", status: "already_placed", nodeId: side }),
        expect.objectContaining({ index: 2, itemId: "syn-d", status: "failed", code: "slot_conflict", retryable: true, error: expect.stringContaining("key tail is still free, so send retry back to place it") }),
      ]);
      expect(out.nodeIds).toEqual([side]);
      expect(out.retry).toEqual(expect.objectContaining({ operationId: "op-twice", items: [expect.objectContaining({ itemId: "syn-d", key: "tail" })] }));
      expect(env.storedDoc((d) => [itemsOf(d, "syn-b"), itemsOf(d, "syn-a"), itemsOf(d, "syn-c"), itemsOf(d, "syn-d")])).toEqual([[hero], [], [side], []]);
      // the retry places the free one, and only it
      const again = (await H.place_assets(ctx, out.retry as never)) as Placement;
      expect(again.outcomes).toEqual([expect.objectContaining({ itemId: "syn-d", status: "placed" })]);
      expect(env.storedDoc((d) => itemsOf(d, "syn-d"))).toEqual(again.nodeIds);
    } finally { for (const r of releases) r(); }
  });
}, 30_000);

it("a batch the server refuses as invalid is not placed again: each entry it wrote fails as invalid_item, not as a retryable slot conflict", async () => {
  await withSync("slot-invalid", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 }), ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" })), read = ctx.latest!;
    let reads = 0;
    ctx.latest = async () => { reads++; await read(); };
    const batch = { operationId: "op-invalid", items: [{ itemId: "syn-a", key: "hero", x: 0, y: 0 }, { itemId: "syn-gone", key: "side", x: 600, y: 0 }] } as never;
    const err = await H.place_assets(ctx, batch).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(/^place_assets placed nothing on canvas slot-invalid; the sync server refused its placements as invalid: /);
    const outcomes = (JSON.parse(err!.message.slice(err!.message.indexOf(": {") + 2)) as Placement & { retry?: unknown });
    expect(outcomes.outcomes).toEqual([0, 1].map((index) => expect.objectContaining({
      index, status: "failed", code: "invalid_item", retryable: false, error: expect.stringContaining("refused this call's placements as invalid, as one batch"),
    })));
    expect(outcomes.retry).toBeUndefined();
    expect(reads).toBe(2); // one try (its read of the slots) and the read after the refusal: no second try
    expect(env.storedDoc((d) => [itemsOf(d, "syn-a"), itemsOf(d, "syn-gone")])).toEqual([[], []]);
  });
}, 30_000);

it("reports each card where the server's canvas holds it once it confirmed the call: a card the person moved before the call read the canvas again is reported where the person put it", async () => {
  await withSync("placed-moved", async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 }), ctx = env.ctxFor(peer, async () => jsonRes(404, { error: "not found" })), read = ctx.latest!;
    let reads = 0, from: number | undefined;
    // the read after the server confirmed the placement: the person moves the card first
    ctx.latest = async () => {
      if (++reads === 2) {
        await until(() => itemsOf(env.browser, "syn-a").length === 1, "the card in the browser");
        const id = itemsOf(env.browser, "syn-a")[0]!;
        from = leftOf(env.browser, id);
        moveBy(env.browser, [id], 250, 40, LOCAL);
        await until(() => env.storedDoc((d) => leftOf(d, id)) === from! + 250, "the person's move on the server");
      }
      await read();
    };
    const out = (await H.place_assets(ctx, { operationId: "op-moved", items: [{ itemId: "syn-a", key: "hero", x: 0, y: 0 }] } as never)) as Placement;
    const id = out.nodeIds[0]!, at = env.storedDoc((d) => get<{ left: number; top: number }>(d, "artboards", id)!);
    expect(at.left).toBe(from! + 250);
    expect(out.outcomes).toEqual([expect.objectContaining({ status: "placed", nodeId: id, x: at.left, y: at.top })]);
    expect(out.placed).toEqual([expect.objectContaining({ nodeId: id, x: at.left, y: at.top })]);
  });
}, 30_000);

// A brand kit or an ad whose new frame a person restyles while the call waits for the web API (the #4 review of 8b00c76,
// blocker 2). The call checks for other people's changes to the frame before it lays its plan there, which would set
// the frame's background and so erase the person's: it writes nothing to the frame, and its cleanup leaves the frame
// with the person's background and its own make behind, named. The kit's write would have been refused (409) too.
const BRAND_SPEC = { name: "Ember", palette: [{ name: "Background", hex: "#f5f2ec", role: "background" }, { name: "Text", hex: "#111111", role: "text" }], typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, assets: [], voice: [], sourceItemIds: [] };
const AD_SPEC = { templateId: "overlay", headline: "Hi", colors: { background: "#111111", text: "#fdfdfd", accent: "#ff5500", onAccent: "#111111" }, font: { family: "Geist", fontItemId: null } };
const SWATCH = (slot: string) => ({ slot, type: "swatch", hex: "#f5f2ec", label: "Background", swatchRole: "background", x: 10, y: 10, width: 300, height: 60 });
function kitCall(env: Env, peer: CanvasPeer, canvasId: string, make: string, tool: "make_brand_kit" | "compose_ad") {
  const posted: string[] = [], deleted: string[] = [];
  let frameId: string | null = null, answer = () => {};
  const answered = new Promise<void>((r) => { answer = r; });
  const ctx = env.ctxFor(peer, async (path, init) => {
    const method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : null;
    if (method === "POST" && path === "/makes") { frameId = body.frameId; return jsonRes(201, { make: { id: make, canvasId, frameId, makeType: body.makeType, title: body.title, status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" } }); }
    if (method === "POST" && path === `/makes/${make}/brand-kit`) {
      posted.push(body.action);
      if (body.action === "write") return jsonRes(409, { error: "the kit changed since you opened it", rev: 2 });
      await answered;
      return jsonRes(200, body.action === "derive"
        ? { makeId: make, rev: 1, spec: BRAND_SPEC, madeFrom: [], plan: [SWATCH("brand.bg")], notes: [] }
        : { makeId: make, spec: AD_SPEC, madeFrom: [], plan: [SWATCH("ad.bg")], notes: [] });
    }
    if (method === "DELETE") { deleted.push(path); return jsonRes(200, {}); }
    return jsonRes(404, { error: "not found" });
  });
  const run = (tool === "make_brand_kit" ? H.make_brand_kit(ctx, { name: "Ember", palette: ["#111111", "#f5f2ec"] } as never) : H.compose_ad(ctx, { presetId: "ad-square", headline: "Hi" } as never)).then(parseUntrusted, (e: Error) => e);
  const linked = () => until(() => frameId !== null && env.storedDoc((d) => getFrame(d, frameId!)?.makeId) === make && getFrame(env.browser, frameId!)?.makeId === make, "the frame's link on the server and in the browser");
  return { ctx, run, linked, answer, posted, deleted, frame: () => frameId! };
}

it.each(["make_brand_kit", "compose_ad"] as const)("%s writes no plan over a frame a person restyled while it waited for the web API, and its cleanup leaves the frame with the person's background", async (tool) => {
  const canvasId = `kit-restyled-${tool.replace(/_/g, "-")}`;
  await withSync(canvasId, async (env) => {
    const peer = await env.agent({ timeoutMs: 3000 }), MAKE = "m_" + "d".repeat(32);
    const c = kitCall(env, peer, canvasId, MAKE, tool);
    await c.linked();
    setStyle(env.browser, [c.frame()], { background: "#123456" }, LOCAL);
    await until(() => env.storedDoc((d) => getFrame(d, c.frame())?.background) === "#123456", "the person's background on the server");
    c.answer();
    const err = await c.run;
    expect(err).toBeInstanceOf(Error);
    const f = c.frame();
    expect((err as Error).message).toBe(`frame ${f} was changed by someone else while this call waited, so this call wrote nothing more to it. Cleanup was not complete: frame ${f} was left on the canvas: someone else changed it while this call ran; make ${MAKE} was left behind: frame ${f} links it.`);
    await pause(300);
    for (const read of [<T>(r: (d: Y.Doc) => T) => env.storedDoc(r), <T>(r: (d: Y.Doc) => T) => r(env.browser), <T>(r: (d: Y.Doc) => T) => r(peer.doc)]) {
      expect(read((d) => [getFrame(d, f)?.background, getFrame(d, f)?.makeId, frameChildren(d, f).length])).toEqual(["#123456", MAKE, 0]);
    }
    expect(c.posted).toEqual([tool === "make_brand_kit" ? "derive" : "compose-ad"]); // no kit write after it
    expect(c.deleted).toEqual([]);
  });
}, 30_000);
