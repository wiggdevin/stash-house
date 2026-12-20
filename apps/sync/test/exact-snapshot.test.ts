import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addText, canvasDocName, createCanvasDoc, createFrame, createUndoManager, groupNodes, ops, remove, removeNodesAutonomously, restoreRemovedNodes,
  setBounds, setLocked, type NodeRemovalInverse,
} from "@stash/doc";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { EXACT_RESTORES, exactBaseMessage, exactWriteProblem, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON, type SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, settled, setDefaultOrigins, until } from "./harness";

// Review of a082946. An exact writer's base is now the snapshot of the canvas it wrote on (its state vector and its
// deletions), and the server checks each exact write against it in updates and in sync step 2 alike, without relying on
// what it remembers of the canvas (that is lost on a restart):
// 1. an offline removal sent in sync step 2 is checked like an update, so a frame locked meanwhile refuses it;
// 2. a write next to or inside a value removed after its base, or a removal after its base of anything it depends on,
//    refuses it after a restart too;
// 3. (see merge-refit.test.ts for the offline person) an exact restore keeps the group's box as the record holds it;
// 4. a deletion that advanced no clock (an ordinary Undo) is in a base taken after it, so it does not refuse a write
//    planned on the current canvas.

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const U = "local-user" as const, A = "agent:remover" as const, R = "server" as const;
const REMOVALS = "?stash_exact=removals", RESTORES = "?stash_exact=restores";
const own = { ownerAutonomy: true } as const;
const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc;
const sv = (d: Y.Doc) => Y.encodeStateVector(d);
const clone = (d: Y.Doc) => { const c = createCanvasDoc(); Y.applyUpdate(c, Y.encodeStateAsUpdate(d)); return c; };
const art = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;
const width = (d: Y.Doc, id: string) => (d.getMap("sections").get(id) as Y.Map<unknown> | undefined)?.get("width");
const clockOf = (d: Y.Doc, client: number) => Y.decodeStateVector(sv(d)).get(client) ?? 0;
function holds(doc: Y.Doc, of: Y.Doc): boolean {
  const have = Y.decodeStateVector(sv(doc));
  for (const [c, clock] of Y.decodeStateVector(sv(of))) if ((have.get(c) ?? 0) < clock) return false;
  return true;
}
async function restart(s: SyncServerHandle, dbPath: string, canvasId: string, providers: HocuspocusProvider[]) {
  for (const p of providers) p.destroy();
  await s.stop();
  const again = await h.start({ dbPath });
  return { again, fresh: await h.synced(again.port, canvasId) };
}
/** A write planned on a copy of `canvas`: the snapshot it was made on, the update, and the copy with it applied. */
function plan(canvas: Y.Doc, write: (d: Y.Doc) => void) {
  const copy = clone(canvas), base = Y.snapshot(copy), out: Uint8Array[] = [];
  copy.on("update", (u: Uint8Array) => out.push(u));
  write(copy);
  return { base, update: Y.mergeUpdates(out), planned: copy };
}
type Plan = ReturnType<typeof plan>;
const restorePlan = (canvas: Y.Doc, inv: NodeRemovalInverse) => plan(canvas, (d) => expect(restoreRemovedNodes(d, inv, R).status).toBe("restored"));
const removalPlan = (canvas: Y.Doc, ids: string[]) => plan(canvas, (d) => { removeNodesAutonomously(d, ids, A, own); });
/** An exact peer that syncs, then sends the plan's base and the plan as an update. */
async function sendAsUpdate(s: SyncServerHandle, canvasId: string, query: string, p: Plan) {
  const peer = await h.synced(s.port, canvasId, { query });
  peer.provider.sendStateless(exactBaseMessage(p.base));
  Y.applyUpdate(peer.doc, p.update);
  return peer;
}
/** An exact peer that holds the plan before it connects: it goes out in sync step 2, right after the base. */
function sendInStepTwo(s: SyncServerHandle, canvasId: string, query: string, p: Plan, opts: { base?: false } = {}) {
  const peer = h.connect(s.port, canvasId, { query, doc: clone(p.planned) });
  const deliver = peer.provider.onMessage.bind(peer.provider);
  let sent = opts.base === false;
  Object.assign(peer.provider, { onMessage: (event: MessageEvent) => { if (!sent) { sent = true; peer.provider.sendStateless(exactBaseMessage(p.base)); } deliver(event); } });
  return peer;
}
/** The peer saw `reason`, nothing of it reached the server, and the canvas is `before`. */
async function refused(s: SyncServerHandle, name: string, peer: ReturnType<typeof h.connect>, reason: string, before: Uint8Array) {
  await until(() => peer.closes.includes(reason), `the refusal (${reason}) at the peer`);
  peer.provider.destroy(); // an exact peer replans; it never resends a refused write
  expect(sv(liveDoc(s, name))).toEqual(before);
  expect(clockOf(liveDoc(s, name), peer.doc.clientID)).toBe(0);
}
/** The agent peer's exact removal through its provider, stored. */
async function agentRemoves(s: SyncServerHandle, canvasId: string, name: string, person: Y.Doc, ids: string[]) {
  const agent = await h.synced(s.port, canvasId, { query: REMOVALS });
  await until(() => holds(agent.doc, person), "the canvas at the agent");
  agent.provider.sendStateless(exactBaseMessage(Y.snapshot(agent.doc)));
  const out = removeNodesAutonomously(agent.doc, ids, A, own);
  await until(() => settled(agent.provider) && holds(liveDoc(s, name), agent.doc), "the removal stored");
  expect(agent.closes).toEqual([]);
  agent.provider.destroy();
  return out;
}

describe("finding 1: an exact removal in sync step 2 is checked against its base", { timeout: 40_000 }, () => {
  it.each(["stale", "fresh"] as const)("an offline layer removal whose frame a person locked meanwhile (%s)", async (kind) => {
    const dbPath = h.tempDb(), canvasId = `step2-removal-${kind}`, name = canvasDocName("personal", canvasId), s = await h.start({ dbPath });
    const person = await h.synced(s.port, canvasId);
    const f = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, U);
    const l = addText(person.doc, { frameId: f, text: "Layer", width: 200, height: 50 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the frame stored");
    const p = removalPlan(liveDoc(s, name), [l]); // the agent's doc, offline from here
    expect(art(p.planned, l)).toBeUndefined();
    if (kind === "stale") {
      setLocked(person.doc, [f], true, U);
      await until(() => settled(person.provider) && art(liveDoc(s, name), f)?.locked === true, "the lock stored");
    }
    const before = sv(liveDoc(s, name));
    const agent = sendInStepTwo(s, canvasId, REMOVALS, p);
    if (kind === "stale") {
      await refused(s, name, agent, STALE_REMOVAL_REASON, before);
    } else {
      await until(() => settled(agent.provider) && art(liveDoc(s, name), l) === undefined, "the removal stored");
      expect(agent.closes).toEqual([]);
    }
    const { fresh } = await restart(s, dbPath, canvasId, [person.provider, agent.provider]);
    expect(art(fresh.doc, l) === undefined).toBe(kind === "fresh");
    expect(art(fresh.doc, f)?.locked === true).toBe(kind === "stale");
  });

  it("an offline removal of a node a person removed first, sent in sync step 2 with its base: refused", async () => {
    const s = await h.start(), canvasId = "step2-removal-first", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the item stored");
    const p = removalPlan(liveDoc(s, name), [x]);
    remove(person.doc, [x], U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), x) === undefined, "the person's removal stored");
    const before = sv(liveDoc(s, name));
    await refused(s, name, sendInStepTwo(s, canvasId, REMOVALS, p), STALE_REMOVAL_REASON, before);
  });

  it("refuses an exact removal in sync step 2 without its base, and lets an exact peer reconnect with nothing new", async () => {
    const s = await h.start(), canvasId = "step2-removal-bare", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the item stored");
    const p = removalPlan(liveDoc(s, name), [x]), before = sv(liveDoc(s, name));
    await refused(s, name, sendInStepTwo(s, canvasId, REMOVALS, p, { base: false }), STALE_REMOVAL_REASON, before);
    expect(art(liveDoc(s, name), x)).toBeDefined();
    // A copy of the stored canvas, deletions included, sends nothing new in its step 2: no base needed, nothing refused.
    const quiet = await h.synced(s.port, canvasId, { query: REMOVALS, doc: clone(liveDoc(s, name)) });
    await pause(300);
    expect(quiet.closes).toEqual([]);
    expect(sv(liveDoc(s, name))).toEqual(before);
  });
});

describe("finding 2: a write beside or under something removed after its base is refused, also after a restart", { timeout: 40_000 }, () => {
  it.each(["update", "step 2"] as const)("a group restore whose surviving right member a person removed, delivered after a restart (%s)", async (via) => {
    const dbPath = h.tempDb(), canvasId = `restore-gone-member-${via.replace(" ", "")}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(person.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(person.doc, [x, z], "G", U);
    expect(width(person.doc, g)).toBe(1336);
    const { inverse } = await agentRemoves(s, canvasId, name, person.doc, [g]);
    await until(() => width(person.doc, g) === undefined, "the removal at the person");
    const p = restorePlan(liveDoc(s, name), inverse); // the undo route plans; its send is delayed past a restart
    expect(width(p.planned, g)).toBe(1336);
    remove(person.doc, [z], U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), z) === undefined, "the member's removal stored");

    const { again, fresh } = await restart(s, dbPath, canvasId, [person.provider]);
    const before = sv(liveDoc(again, name));
    const undo = via === "update" ? await sendAsUpdate(again, canvasId, RESTORES, p) : sendInStepTwo(again, canvasId, RESTORES, p);
    await refused(again, name, undo, RESTORE_REFUSED_REASON, before);
    const gone = (d: Y.Doc) => width(d, g) === undefined && art(d, z) === undefined && art(d, x)?.parentId === null;
    expect(gone(liveDoc(again, name))).toBe(true);
    const third = await restart(again, dbPath, canvasId, [fresh.provider]);
    expect(gone(third.fresh.doc)).toBe(true);
  });

  it.each(["update", "step 2"] as const)("an out of date group removal after a person removed its frame's widest layer, delivered after a restart (%s)", async (via) => {
    const dbPath = h.tempDb(), canvasId = `remove-gone-layer-${via.replace(" ", "")}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const f = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, U);
    const wide = addText(person.doc, { frameId: f, text: "Wide", width: 400, height: 50 }, U);
    addText(person.doc, { frameId: f, text: "Narrow", width: 100, height: 50 }, U);
    const g = groupNodes(person.doc, [x, f], "G", U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the group stored");
    const p = removalPlan(liveDoc(s, name), [g]); // the agent's removal, planned and delayed
    expect(width(p.planned, g)).toBeUndefined();
    remove(person.doc, [wide], U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), wide) === undefined, "the layer's removal stored");

    const { again, fresh } = await restart(s, dbPath, canvasId, [person.provider]);
    const before = sv(liveDoc(again, name));
    const agent = via === "update" ? await sendAsUpdate(again, canvasId, REMOVALS, p) : sendInStepTwo(again, canvasId, REMOVALS, p);
    await refused(again, name, agent, STALE_REMOVAL_REASON, before);
    const kept = (d: Y.Doc) => width(d, g) !== undefined && art(d, f)?.parentId === g && art(d, x)?.parentId === g && art(d, wide) === undefined;
    expect(kept(liveDoc(again, name))).toBe(true);
    const third = await restart(again, dbPath, canvasId, [fresh.provider]);
    expect(kept(third.fresh.doc)).toBe(true);
  });

  it.each(["without", "with"] as const)("an item restored into a group a person removed (%s a restart)", async (restarted) => {
    const dbPath = h.tempDb(), canvasId = `restore-into-gone-${restarted}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(person.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(person.doc, [x, z], "G", U);
    const { inverse } = await agentRemoves(s, canvasId, name, person.doc, [z]);
    await until(() => art(person.doc, z) === undefined, "the removal at the person");
    const p = restorePlan(liveDoc(s, name), inverse);
    expect(art(p.planned, z)).toMatchObject({ parentId: g });
    remove(person.doc, [g], U);
    await until(() => settled(person.provider) && width(liveDoc(s, name), g) === undefined, "the group's removal stored");

    const server = restarted === "with" ? (await restart(s, dbPath, canvasId, [person.provider])).again : s;
    const before = sv(liveDoc(server, name));
    await refused(server, name, await sendAsUpdate(server, canvasId, RESTORES, p), RESTORE_REFUSED_REASON, before);
    expect(art(liveDoc(server, name), z)).toBeUndefined();
    expect(readStoredDoc(server.db, name, (d) => art(d, z) === undefined && width(d, g) === undefined)).toBe(true);
  });
});

describe("finding 2, controls: what the server does not know it refuses, and a fresh plan passes", { timeout: 40_000 }, () => {
  it("a removal elsewhere after the base: stored in the same session; after a restart the old plan is refused and a new one stored", async () => {
    const dbPath = h.tempDb(), canvasId = "restore-unrelated-removal", name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const w = ops.placeItem(person.doc, { itemId: "w", itemKind: "image", x: 5000, y: 0 }, U);
    const v = ops.placeItem(person.doc, { itemId: "v", itemKind: "image", x: 9000, y: 0 }, U);
    const { inverse } = await agentRemoves(s, canvasId, name, person.doc, [x]);
    const first = restorePlan(liveDoc(s, name), inverse);
    remove(person.doc, [w], U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), w) === undefined, "the unrelated removal stored");
    const undo = await sendAsUpdate(s, canvasId, RESTORES, first);
    await until(() => settled(undo.provider) && art(liveDoc(s, name), x) !== undefined, "the restore stored");
    await pause(300);
    expect(undo.closes).toEqual([]);

    // Again after a restart: the server no longer knows where V was, so it counts V's removal against an older plan.
    const again2 = await agentRemoves(s, canvasId, name, person.doc, [x]);
    const second = restorePlan(liveDoc(s, name), again2.inverse);
    remove(person.doc, [v], U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), v) === undefined, "the second unrelated removal stored");
    const { again, fresh } = await restart(s, dbPath, canvasId, [person.provider, undo.provider]);
    await refused(again, name, await sendAsUpdate(again, canvasId, RESTORES, second), RESTORE_REFUSED_REASON, sv(liveDoc(again, name)));
    const replanned = await sendAsUpdate(again, canvasId, RESTORES, restorePlan(liveDoc(again, name), again2.inverse));
    await until(() => settled(replanned.provider) && art(liveDoc(again, name), x) !== undefined, "the replanned restore stored");
    expect(replanned.closes).toEqual([]);
    await until(() => art(fresh.doc, x) !== undefined, "the restore at a peer");
  });

  it("a write next to a value deleted after its base by a deletion that advanced no clock: refused; planned after it: passes", () => {
    const doc = createCanvasDoc(), x = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const node = (d: Y.Doc) => d.getMap("artboards").get(x) as Y.Map<unknown>;
    node(doc).set("note", "a"); // raw writes: the server check alone is under test
    const write = (d: Y.Doc) => node(d).set("note", "b");
    const stale = plan(doc, write), clock = clockOf(doc, doc.clientID);
    node(doc).delete("note");
    expect(clockOf(doc, doc.clientID)).toBe(clock);
    expect(exactWriteProblem(doc, stale.update, stale.base, EXACT_RESTORES)).toBe(`artboards/${x} at note was removed or replaced here after the state this restore was made on`);
    const fresh = plan(doc, write);
    expect(exactWriteProblem(doc, fresh.update, fresh.base, EXACT_RESTORES)).toBeNull();
  });
});

describe("finding 3: an exact restore keeps a group's box as the record holds it", { timeout: 40_000 }, () => {
  it.each([1300, 50])("a group sized by hand to %i: its right member removed, a restart, the member restored exactly", async (size) => {
    const dbPath = h.tempDb(), canvasId = `restore-member-hand-${size}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(person.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(person.doc, [x, z], "G", U);
    expect(width(person.doc, g)).toBe(1336);
    setBounds(person.doc, g, { width: size }, U);
    await until(() => settled(person.provider) && width(liveDoc(s, name), g) === size, "the hand size stored");
    const { inverse } = await agentRemoves(s, canvasId, name, person.doc, [z]);

    const { again, fresh } = await restart(s, dbPath, canvasId, [person.provider]);
    const p = restorePlan(fresh.doc, inverse);
    expect(width(p.planned, g)).toBe(size);
    const undo = await sendAsUpdate(again, canvasId, RESTORES, p);
    await until(() => settled(undo.provider) && art(liveDoc(again, name), z) !== undefined, "the restore stored");
    await pause(300);
    expect(undo.closes).toEqual([]);
    expect(width(liveDoc(again, name), g)).toBe(size);
    expect(readStoredDoc(again.db, name, (d) => width(d, g))).toBe(size);

    const third = await restart(again, dbPath, canvasId, [fresh.provider, undo.provider]);
    expect(width(third.fresh.doc, g)).toBe(size);
    expect(art(third.fresh.doc, z)).toMatchObject({ left: 1000, parentId: g });
    const replay = clone(third.fresh.doc), at = sv(replay);
    expect(restoreRemovedNodes(replay, inverse, R)).toMatchObject({ status: "already-restored" });
    expect(sv(replay)).toEqual(at);
  });
});

describe("finding 4: an ordinary Undo's deletion is in a base taken after it", { timeout: 40_000 }, () => {
  /** Frame F with layers L1 and L2; the agent removed L1; the person added a temporary text layer and undid it. */
  async function afterUndo(s: SyncServerHandle, canvasId: string, name: string) {
    const person = await h.synced(s.port, canvasId);
    const f = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, U);
    const l1 = addText(person.doc, { frameId: f, text: "One", width: 200, height: 50 }, U);
    const l2 = addText(person.doc, { frameId: f, text: "Two", width: 200, height: 50 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the frame stored");
    const { inverse } = await agentRemoves(s, canvasId, name, person.doc, [l1]);
    await until(() => art(person.doc, l1) === undefined, "the removal at the person");
    const um = createUndoManager(person.doc, U);
    const temp = addText(person.doc, { frameId: f, text: "Temporary", width: 120, height: 40 }, U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), temp) !== undefined, "the temporary layer stored");
    const clock = clockOf(person.doc, person.doc.clientID);
    um.undo();
    await until(() => settled(person.provider) && art(liveDoc(s, name), temp) === undefined, "the undo stored");
    expect(clockOf(person.doc, person.doc.clientID)).toBe(clock); // a deletion only: no clock advanced
    return { person, f, l1, l2, temp, inverse };
  }

  it("a sibling layer's restore planned on the stored canvas is stored", async () => {
    const s = await h.start(), canvasId = "undo-then-restore", name = canvasDocName("personal", canvasId);
    const t = await afterUndo(s, canvasId, name);
    const undo = await sendAsUpdate(s, canvasId, RESTORES, restorePlan(liveDoc(s, name), t.inverse));
    await until(() => settled(undo.provider) && art(liveDoc(s, name), t.l1) !== undefined, "the restore stored");
    await pause(300);
    expect(undo.closes).toEqual([]);
    expect(art(liveDoc(s, name), t.l1)).toMatchObject({ parentId: t.f });
  });

  it("a frame removal planned on the stored canvas is stored", async () => {
    const s = await h.start(), canvasId = "undo-then-remove", name = canvasDocName("personal", canvasId);
    const t = await afterUndo(s, canvasId, name);
    const agent = await sendAsUpdate(s, canvasId, REMOVALS, removalPlan(liveDoc(s, name), [t.f]));
    await until(() => settled(agent.provider) && art(liveDoc(s, name), t.f) === undefined, "the removal stored");
    await pause(300);
    expect(agent.closes).toEqual([]);
    expect(art(liveDoc(s, name), t.l2)).toBeUndefined();
  });
});
