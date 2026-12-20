import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addText, agentPlaceItemOnce, canvasDocName, createCanvasDoc, createFrame, createUndoManager, EXACT_BASE_PREFIX, groupNodes, ops,
  previewRestoreRemovedNodes, remove, removeNodesAutonomously, restoreRemovedNodes, setBounds, setGroup, setLocked, setParent, uuidv7, type NodeRemovalInverse,
} from "@stash/doc";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import {
  EXACT_REMOVALS, EXACT_RESTORES, ExactBase, exactBaseMessage, exactWriteProblem, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON,
  type SyncServerHandle,
} from "../src/server";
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
/** A write planned on a copy of `canvas` (by `clientID`): the snapshot it was made on, the update, and the copy with it applied. */
function plan(canvas: Y.Doc, write: (d: Y.Doc) => void, clientID?: number) {
  const copy = createCanvasDoc();
  if (clientID !== undefined) copy.clientID = clientID;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(canvas));
  const base = Y.snapshot(copy), out: Uint8Array[] = [];
  copy.on("update", (u: Uint8Array) => out.push(u));
  write(copy);
  return { base, update: Y.mergeUpdates(out), planned: copy };
}
type Plan = ReturnType<typeof plan>;
const restorePlan = (canvas: Y.Doc, inv: NodeRemovalInverse) => plan(canvas, (d) => expect(restoreRemovedNodes(d, inv, R).status).toBe("restored"));
const removalPlan = (canvas: Y.Doc, ids: string[]) => plan(canvas, (d) => { removeNodesAutonomously(d, ids, A, own); });
/**
 * An exact peer that syncs, then sends the plan's base and the plan as an update. `raw` sends the update's bytes as they
 * are, as a peer would send a write whose dependencies its own document lacks (applied there, it would wait unsent).
 */
async function sendAsUpdate(s: SyncServerHandle, canvasId: string, query: string, p: Plan, opts: { raw?: true } = {}) {
  const peer = await h.synced(s.port, canvasId, { query });
  peer.provider.sendStateless(exactBaseMessage(p.base));
  if (opts.raw) (peer.provider as unknown as { documentUpdateHandler(u: Uint8Array, o: unknown): void }).documentUpdateHandler(p.update, null);
  else Y.applyUpdate(peer.doc, p.update);
  return peer;
}
/**
 * An exact peer that holds the plan before it connects (or holds `doc`): it goes out in sync step 2, right after the
 * base. `base` false sends none; a string is sent in its place.
 */
function sendInStepTwo(s: SyncServerHandle, canvasId: string, query: string, p: Plan, opts: { base?: false | string; doc?: Y.Doc } = {}) {
  const peer = h.connect(s.port, canvasId, { query, doc: opts.doc ?? clone(p.planned) });
  const deliver = peer.provider.onMessage.bind(peer.provider);
  let sent = opts.base === false;
  Object.assign(peer.provider, {
    onMessage: (event: MessageEvent) => {
      if (!sent) { sent = true; peer.provider.sendStateless(typeof opts.base === "string" ? opts.base : exactBaseMessage(p.base)); }
      deliver(event);
    },
  });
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
  // The Undo itself deletes only. A page from before the review of 268742e (a plain Y.UndoManager) writes nothing else, so
  // no clock advances; this page's Undo first names the state it is taken on (one meta value) in its own transaction.
  type Page = "an older page" | "this page";
  const PAGES: Page[] = ["an older page", "this page"];
  /** Frame F with layers L1 and L2; the agent removed L1; the person added a temporary text layer and undid it. */
  async function afterUndo(s: SyncServerHandle, canvasId: string, name: string, page: Page) {
    const person = await h.synced(s.port, canvasId);
    const f = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, U);
    const l1 = addText(person.doc, { frameId: f, text: "One", width: 200, height: 50 }, U);
    const l2 = addText(person.doc, { frameId: f, text: "Two", width: 200, height: 50 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the frame stored");
    const { inverse } = await agentRemoves(s, canvasId, name, person.doc, [l1]);
    await until(() => art(person.doc, l1) === undefined, "the removal at the person");
    const um = page === "this page"
      ? createUndoManager(person.doc, U)
      : new Y.UndoManager([person.doc.getMap("artboards"), person.doc.getMap("sections")], { trackedOrigins: new Set([U]), captureTimeout: 500 });
    h.track(() => um.destroy());
    const temp = addText(person.doc, { frameId: f, text: "Temporary", width: 120, height: 40 }, U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), temp) !== undefined, "the temporary layer stored");
    const clock = clockOf(person.doc, person.doc.clientID), steps: Uint8Array[] = [];
    person.doc.on("update", (u: Uint8Array, origin: unknown) => { if (origin === um) steps.push(u); });
    um.undo();
    await until(() => settled(person.provider) && art(liveDoc(s, name), temp) === undefined, "the undo stored");
    expect(steps).toHaveLength(1);
    expect(Y.decodeUpdate(steps[0]!).structs).toEqual([]); // the Undo's own transaction: a deletion only
    expect(clockOf(person.doc, person.doc.clientID)).toBe(page === "this page" ? clock + 1 : clock); // only the named state advanced one
    return { person, f, l1, l2, temp, inverse };
  }

  it.each(PAGES)("a sibling layer's restore planned on the stored canvas is stored (Undo on %s)", async (page) => {
    const s = await h.start(), canvasId = `undo-then-restore-${page.split(" ")[0]}`, name = canvasDocName("personal", canvasId);
    const t = await afterUndo(s, canvasId, name, page);
    const undo = await sendAsUpdate(s, canvasId, RESTORES, restorePlan(liveDoc(s, name), t.inverse));
    await until(() => settled(undo.provider) && art(liveDoc(s, name), t.l1) !== undefined, "the restore stored");
    await pause(300);
    expect(undo.closes).toEqual([]);
    expect(art(liveDoc(s, name), t.l1)).toMatchObject({ parentId: t.f });
  });

  it.each(PAGES)("a frame removal planned on the stored canvas is stored (Undo on %s)", async (page) => {
    const s = await h.start(), canvasId = `undo-then-remove-${page.split(" ")[0]}`, name = canvasDocName("personal", canvasId);
    const t = await afterUndo(s, canvasId, name, page);
    const agent = await sendAsUpdate(s, canvasId, REMOVALS, removalPlan(liveDoc(s, name), [t.f]));
    await until(() => settled(agent.provider) && art(liveDoc(s, name), t.f) === undefined, "the removal stored");
    await pause(300);
    expect(agent.closes).toEqual([]);
    expect(art(liveDoc(s, name), t.l2)).toBeUndefined();
  });
});

// Review of e812d5f. 2: a resumed sync step 2 carries every deletion its writer ever saw, so without a valid base the
// server cannot tell a removal the writer saw from one made after it; it is refused, not narrowed. 3: a write depends on
// every parent up its chain. 4: a base must be one of this canvas, and an exact write must not depend on what this canvas
// lacks; both are checked before anything is stored.
const rowsOf = (s: SyncServerHandle, name: string) => (s.db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE name = ?").get(name) as { n: number }).n;
const pendingIn = (d: Y.Doc) => d.store.pendingStructs !== null || d.store.pendingDs !== null;
/** A valid snapshot that names a client this canvas never saw. */
const foreignBase = () => Y.createSnapshot(Y.createDeleteSet(), new Map([[9, 12]]));

describe("review of e812d5f, finding 2: a resumed sync step 2 needs a valid base to say which deletions are news", { timeout: 40_000 }, () => {
  it.each(["no base", "an unreadable base", "a base of another canvas"] as const)(
    "an offline agent removal of a node a person removed first, resumed with %s: refused, its clock not stored", async (kind) => {
      const dbPath = h.tempDb(), canvasId = `step2-unclassified-${kind.split(" ").at(-1)}`, name = canvasDocName("personal", canvasId);
      const s = await h.start({ dbPath }), person = await h.synced(s.port, canvasId);
      const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
      const w = ops.placeItem(person.doc, { itemId: "w", itemKind: "image", x: 5000, y: 0 }, U);
      await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the items stored");
      const p = removalPlan(liveDoc(s, name), [x]), writer = p.planned.clientID;
      expect(clockOf(p.planned, writer)).toBeGreaterThan(0);
      remove(person.doc, [x], U);
      await until(() => settled(person.provider) && art(liveDoc(s, name), x) === undefined, "the person's removal stored");
      const before = sv(liveDoc(s, name)), rows = rowsOf(s, name);
      const base = kind === "no base" ? false : kind === "an unreadable base" ? EXACT_BASE_PREFIX + "!!!!" : exactBaseMessage(foreignBase());
      await refused(s, name, sendInStepTwo(s, canvasId, REMOVALS, p, { base }), STALE_REMOVAL_REASON, before);
      expect(clockOf(liveDoc(s, name), writer)).toBe(0);
      expect(rowsOf(s, name)).toBe(rows);
      expect(art(liveDoc(s, name), w)).toBeDefined();
      const { fresh } = await restart(s, dbPath, canvasId, [person.provider]);
      expect(clockOf(fresh.doc, writer)).toBe(0);
    });

  // Every op replaces the canvas meta values, so a writer's step 2 always deletes some value already deleted here.
  it.each(["with", "without"] as const)("an offline edit resumed in sync step 2 (%s its base): stored only with one", async (withBase) => {
    const s = await h.start(), canvasId = `step2-edit-${withBase}`, name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    ops.placeItem(person.doc, { itemId: "v", itemKind: "image", x: 9000, y: 0 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the canvas stored");
    expect(Y.snapshot(liveDoc(s, name)).ds.clients.size).toBeGreaterThan(0);
    const p = plan(liveDoc(s, name), (d) => ops.moveNodes(d, [x], 40, 0, A)), before = sv(liveDoc(s, name));
    const agent = sendInStepTwo(s, canvasId, REMOVALS, p, withBase === "with" ? {} : { base: false });
    if (withBase === "without") return refused(s, name, agent, STALE_REMOVAL_REASON, before);
    await until(() => settled(agent.provider) && art(liveDoc(s, name), x)?.left === 40, "the move stored");
    await pause(300);
    expect(agent.closes).toEqual([]);
  });
});

describe("review of e812d5f, finding 3: a write depends on every parent up its chain", { timeout: 40_000 }, () => {
  const kits = (id: string) => ({ id, kind: id === "kit" ? ("design-kit" as const) : ("image" as const) });
  /** A design kit and five parts, each attached to the one before: the last one sits under four parts and the kit. */
  async function partChain(s: SyncServerHandle, canvasId: string, name: string) {
    const person = await h.synced(s.port, canvasId);
    const chain = [ops.placeItem(person.doc, { itemId: "kit", itemKind: "design-kit", x: 0, y: 0 }, U)];
    for (const part of ["palette", "prompt", "typefaces[0]", "assets[0]", "assets[1]"])
      chain.push(ops.placeItem(person.doc, { itemId: "kit", itemKind: "design-kit", part, parentId: chain.at(-1)!, x: 1600 * chain.length, y: 0 }, U));
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the chain stored");
    return { person, kit: chain[0]!, leaf: chain.at(-1)!, chain };
  }
  const leafRemoval = (canvas: Y.Doc, leaf: string) => {
    let inverse!: NodeRemovalInverse;
    const p = plan(canvas, (d) => { inverse = removeNodesAutonomously(d, [leaf], A, own).inverse; });
    return { ...p, inverse };
  };

  it.each(["update", "step 2"] as const)("a leaf removal planned before a person locked the outermost of its five parents: refused (%s)", async (via) => {
    const s = await h.start({ resolveItem: kits }), canvasId = `chain-lock-${via.replace(" ", "")}`, name = canvasDocName("personal", canvasId);
    const t = await partChain(s, canvasId, name);
    const p = leafRemoval(liveDoc(s, name), t.leaf);
    expect(art(p.planned, t.leaf)).toBeUndefined();
    expect(p.inverse.containers.map((c) => c.id)).toEqual(expect.arrayContaining(t.chain.slice(0, -1)));
    setLocked(t.person.doc, [t.kit], true, U);
    await until(() => settled(t.person.provider) && art(liveDoc(s, name), t.kit)?.locked === true, "the lock stored");
    // What the refusal prevents: with the removal stored, its record could no longer be undone.
    const merged = clone(liveDoc(s, name));
    Y.applyUpdate(merged, p.update);
    expect(previewRestoreRemovedNodes(merged, p.inverse)).toMatchObject({ status: "refused", conflicts: [{ code: "parent-locked", id: t.leaf, detail: `${t.kit} was locked after the removal` }] });
    const before = sv(liveDoc(s, name));
    const agent = via === "update" ? await sendAsUpdate(s, canvasId, REMOVALS, p) : sendInStepTwo(s, canvasId, REMOVALS, p);
    await refused(s, name, agent, STALE_REMOVAL_REASON, before);
    expect(art(liveDoc(s, name), t.leaf)).toBeDefined();
    // Planned on the locked canvas, the same removal is stored, and its record undoes it.
    const again = leafRemoval(liveDoc(s, name), t.leaf), fresh = await sendAsUpdate(s, canvasId, REMOVALS, again);
    await until(() => settled(fresh.provider) && art(liveDoc(s, name), t.leaf) === undefined, "the replanned removal stored");
    expect(fresh.closes).toEqual([]);
    expect(previewRestoreRemovedNodes(clone(liveDoc(s, name)), again.inverse)).toMatchObject({ status: "ready" });
  });
});

describe("review of e812d5f, finding 4: an exact write is checked against this canvas only", { timeout: 40_000 }, () => {
  it.each(["update", "step 2"] as const)("canvas A's base and restore sent to canvas B: refused, and B neither stores nor holds any of it (%s)", async (via) => {
    const s = await h.start(), idA = `bound-a-${via.replace(" ", "")}`, idB = `bound-b-${via.replace(" ", "")}`;
    const nameA = canvasDocName("personal", idA), nameB = canvasDocName("personal", idB);
    const a = await h.synced(s.port, idA);
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(a.provider) && holds(liveDoc(s, nameA), a.doc), "canvas A stored");
    const { inverse } = await agentRemoves(s, idA, nameA, a.doc, [x]);
    const p = restorePlan(liveDoc(s, nameA), inverse);
    const b = await h.synced(s.port, idB);
    ops.placeItem(b.doc, { itemId: "y", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(b.provider) && holds(liveDoc(s, nameB), b.doc), "canvas B stored");
    const before = sv(liveDoc(s, nameB)), rows = rowsOf(s, nameB);
    const holding = createCanvasDoc();
    Y.applyUpdate(holding, p.update);
    expect(pendingIn(holding)).toBe(true); // the restore depends on canvas A
    const undo = via === "update" ? await sendAsUpdate(s, idB, RESTORES, p, { raw: true }) : sendInStepTwo(s, idB, RESTORES, p, { doc: holding });
    await refused(s, nameB, undo, RESTORE_REFUSED_REASON, before);
    expect(pendingIn(liveDoc(s, nameB))).toBe(false);
    expect(rowsOf(s, nameB)).toBe(rows);
    expect(art(liveDoc(s, nameB), x)).toBeUndefined();
    expect(readStoredDoc(s.db, nameB, (d) => pendingIn(d) || art(d, x) !== undefined)).toBe(false);
    expect(art(liveDoc(s, nameA), x)).toBeUndefined();
  });

  it("refuses a base that holds clocks this canvas does not, and a write that depends on what this canvas lacks, before any other check", () => {
    const doc = createCanvasDoc(), x = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const node = (d: Y.Doc) => d.getMap("artboards").get(x) as Y.Map<unknown>;
    const write = (d: Y.Doc) => node(d).set("note", "b"); // raw writes: the server check alone is under test
    const fresh = plan(doc, write);
    expect(exactWriteProblem(doc, fresh.update, fresh.base, EXACT_RESTORES)).toBeNull();
    const extra = Y.createSnapshot(fresh.base.ds, new Map([...fresh.base.sv, [9, 12]]));
    expect(exactWriteProblem(doc, fresh.update, extra, EXACT_RESTORES)).toBe("the state this restore was made on holds changes this canvas does not");
    // A base is from before its write: one that holds the write itself (taken after it) is not.
    expect(exactWriteProblem(doc, fresh.update, Y.snapshot(fresh.planned), EXACT_RESTORES)).toBe("the state this restore was made on holds changes this canvas does not");
    const deleted = Y.createDeleteSet();
    deleted.clients.set(doc.clientID, [{ clock: clockOf(doc, doc.clientID), len: 1 }] as never);
    expect(exactWriteProblem(doc, fresh.update, Y.createSnapshot(deleted, fresh.base.sv), EXACT_RESTORES)).toBe("the state this restore was made on holds changes this canvas does not");
    const ahead = clone(doc);
    node(ahead).set("note", "a"); // never sent: the next write depends on it
    const later = plan(ahead, write);
    expect(exactWriteProblem(doc, later.update, Y.snapshot(doc), EXACT_RESTORES)).toBe("this restore depends on changes this canvas does not hold");
    expect(exactWriteProblem(doc, later.update, Y.snapshot(doc), EXACT_REMOVALS)).toBe("this removal depends on changes this canvas does not hold");
    const gap = clone(doc), out: Uint8Array[] = [];
    node(gap).set("tag", "c"); // never sent either: the next write starts past a clock of its writer this canvas lacks
    gap.on("update", (u: Uint8Array) => out.push(u));
    node(gap).set("label", "d");
    expect(exactWriteProblem(doc, out[0]!, Y.snapshot(doc), EXACT_REMOVALS)).toBe("this removal depends on changes this canvas does not hold");
  });
});

// Lane 6's ask for #4 (blocker 1 of the #4 review at db7ef59): two agent peers that place into one stable slot each write
// its key as empty. Yjs keeps the higher client id's node and hides the other without a deletion either writer made, so a
// placement already reported as made could vanish. An exact write that sets a canvas key whose live node here it does not
// build on is now refused, whichever node Yjs would keep, so the first one stored keeps the slot.
describe("two exact writers fill one canvas key: the first one stored keeps it", { timeout: 40_000 }, () => {
  it.each([[90, 91], [91, 90]] as const)("the later placement into a slot is refused (first client %i, then %i)", async (first, second) => {
    const s = await h.start(), canvasId = `slot-${first}-${second}`, name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the canvas stored");
    const slot = uuidv7(), canvas = liveDoc(s, name);
    const place = (itemId: string, clientID: number) => plan(canvas, (d) => { agentPlaceItemOnce(d, slot, { itemId, itemKind: "image", x: 4000, y: 0 }, A); }, clientID);
    const a = place("a", first), b = place("b", second);
    const one = await sendAsUpdate(s, canvasId, REMOVALS, a, { raw: true });
    await until(() => settled(one.provider) && art(liveDoc(s, name), slot)?.itemId === "a", "the first placement stored");
    expect(one.closes).toEqual([]);
    const before = sv(liveDoc(s, name));
    await refused(s, name, await sendAsUpdate(s, canvasId, REMOVALS, b, { raw: true }), STALE_REMOVAL_REASON, before);
    expect(art(liveDoc(s, name), slot)).toMatchObject({ itemId: "a" });
    expect(readStoredDoc(s.db, name, (d) => art(d, slot)?.itemId)).toBe("a");
    await until(() => art(person.doc, slot)?.itemId === "a", "the slot at the person");
  });

  it("lets an exact write set a key it builds on, and refuses one that does not, whichever client id is higher", () => {
    const doc = createCanvasDoc(), x = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const reset = (d: Y.Doc) => { const m = new Y.Map<unknown>(); d.getMap("artboards").set(x, m); m.set("id", x); }; // raw: the check alone
    const over = plan(doc, reset);
    expect(exactWriteProblem(doc, over.update, over.base, EXACT_RESTORES)).toBeNull();
    for (const clientID of [1, 2 ** 31]) {
      const blank = createCanvasDoc();
      blank.clientID = clientID;
      const out: Uint8Array[] = [];
      blank.on("update", (u: Uint8Array) => out.push(u));
      reset(blank); // never saw x: it writes the key as empty
      expect(exactWriteProblem(doc, Y.mergeUpdates(out), Y.snapshot(createCanvasDoc()), EXACT_RESTORES)).toBe(`artboards/${x} holds a node this restore did not see`);
    }
  });
});

// Review of a0f53ab. 2: a node that left a group after the base still counts in what the write depends on: the box the
// writer fitted, and the record it leaves, counted it. 3: an exact write that sets a canvas key must build on the key's
// latest value, a node removed there included, so a slot a person emptied after an agent filled it stays empty.
describe("review of a0f53ab, finding 2: a member that left the group after the base refuses the write", { timeout: 40_000 }, () => {
  it.each([["update", "live"], ["step 2", "live"], ["update", "restart"], ["step 2", "restart"]] as const)(
    "an agent removal of Z planned before a person took Y out of the group: refused (%s, %s)", async (via, when) => {
      const dbPath = h.tempDb(), canvasId = `member-left-${via.replace(" ", "")}-${when}`, name = canvasDocName("personal", canvasId);
      let s = await h.start({ dbPath });
      const person = await h.synced(s.port, canvasId);
      const [x, y, z] = [0, 500, 1000].map((left, i) => ops.placeItem(person.doc, { itemId: "xyz"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string, string];
      const g = groupNodes(person.doc, [x, y, z], "G", U);
      await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the group stored");
      expect(width(liveDoc(s, name), g)).toBe(1336);
      let inverse!: NodeRemovalInverse;
      const p = plan(liveDoc(s, name), (d) => { inverse = removeNodesAutonomously(d, [z], A, own).inverse; });
      expect(width(p.planned, g)).toBe(836); // fitted to X and Y, as the agent saw them
      setGroup(person.doc, [y], null, U);
      await until(() => settled(person.provider) && (art(liveDoc(s, name), y)?.parentId ?? null) === null, "Y taken out stored");
      expect(width(liveDoc(s, name), g)).toBe(1336); // X and Z still span it, so the box is not written
      if (when === "restart") s = (await restart(s, dbPath, canvasId, [person.provider])).again;
      // What the refusal prevents: stored, the removal leaves G 836 wide around X alone, and its record cannot be undone.
      const merged = clone(liveDoc(s, name));
      Y.applyUpdate(merged, p.update);
      expect(width(merged, g)).toBe(836);
      expect(previewRestoreRemovedNodes(merged, inverse)).toMatchObject({ status: "refused", conflicts: expect.arrayContaining([expect.objectContaining({ code: "group-changed", id: g })]) });
      const before = sv(liveDoc(s, name));
      const agent = via === "update" ? await sendAsUpdate(s, canvasId, REMOVALS, p) : sendInStepTwo(s, canvasId, REMOVALS, p);
      await refused(s, name, agent, STALE_REMOVAL_REASON, before);
      expect(art(liveDoc(s, name), z)).toBeDefined();
      expect(width(liveDoc(s, name), g)).toBe(1336);
      // Planned on the canvas as it is now, the same removal is stored, and its record undoes it.
      let again!: NodeRemovalInverse;
      const q = plan(liveDoc(s, name), (d) => { again = removeNodesAutonomously(d, [z], A, own).inverse; });
      const fresh = await sendAsUpdate(s, canvasId, REMOVALS, q);
      await until(() => settled(fresh.provider) && art(liveDoc(s, name), z) === undefined, "the replanned removal stored");
      expect(fresh.closes).toEqual([]);
      expect(width(liveDoc(s, name), g)).toBe(336);
      expect(previewRestoreRemovedNodes(clone(liveDoc(s, name)), again)).toMatchObject({ status: "ready" });
    });

  it("an agent removal of Z planned before a person took Y out of the group and then deleted it: refused", async () => {
    const s = await h.start(), canvasId = "member-left-removed", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const [x, y, z] = [0, 500, 1000].map((left, i) => ops.placeItem(person.doc, { itemId: "xyz"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string, string];
    const g = groupNodes(person.doc, [x, y, z], "G", U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the group stored");
    const p = plan(liveDoc(s, name), (d) => { removeNodesAutonomously(d, [z], A, own); });
    setGroup(person.doc, [y], null, U);
    remove(person.doc, [y], U); // out of the group first, so at its removal it sat in none
    await until(() => settled(person.provider) && art(liveDoc(s, name), y) === undefined, "Y taken out and deleted, stored");
    expect(width(liveDoc(s, name), g)).toBe(1336);
    const merged = clone(liveDoc(s, name));
    Y.applyUpdate(merged, p.update);
    expect(width(merged, g)).toBe(836); // what the refusal prevents: a box fitted to a member that is gone
    const before = sv(liveDoc(s, name));
    await refused(s, name, await sendAsUpdate(s, canvasId, REMOVALS, p), STALE_REMOVAL_REASON, before);
    expect(art(liveDoc(s, name), z)).toBeDefined();
  });

  it.each(["live", "restart"] as const)("a node that left another group after the base: stored live; after a restart, where it was is unknown, so refused until replanned (%s)", async (when) => {
    const dbPath = h.tempDb(), canvasId = `member-left-elsewhere-${when}`, name = canvasDocName("personal", canvasId);
    let s = await h.start({ dbPath });
    const person = await h.synced(s.port, canvasId);
    const [x, y, z, p1, q] = [0, 500, 1000, 5000, 5500].map((left, i) => ops.placeItem(person.doc, { itemId: "xyzpq"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string, string, string, string];
    const g = groupNodes(person.doc, [x, y, z], "G", U), other = groupNodes(person.doc, [p1, q], "H", U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the groups stored");
    const p = plan(liveDoc(s, name), (d) => { removeNodesAutonomously(d, [z], A, own); });
    setGroup(person.doc, [q], null, U);
    await until(() => settled(person.provider) && (art(liveDoc(s, name), q)?.parentId ?? null) === null, "Q taken out of H stored");
    expect(width(liveDoc(s, name), other)).toBe(336);
    if (when === "restart") {
      s = (await restart(s, dbPath, canvasId, [person.provider])).again;
      await refused(s, name, await sendAsUpdate(s, canvasId, REMOVALS, p), STALE_REMOVAL_REASON, sv(liveDoc(s, name)));
      const q2 = plan(liveDoc(s, name), (d) => { removeNodesAutonomously(d, [z], A, own); });
      const fresh = await sendAsUpdate(s, canvasId, REMOVALS, q2);
      await until(() => settled(fresh.provider) && art(liveDoc(s, name), z) === undefined, "the replanned removal stored");
      expect(fresh.closes).toEqual([]);
      return;
    }
    const agent = await sendAsUpdate(s, canvasId, REMOVALS, p);
    await until(() => settled(agent.provider) && art(liveDoc(s, name), z) === undefined, "the removal stored");
    expect(agent.closes).toEqual([]);
    expect(width(liveDoc(s, name), g)).toBe(836);
  });

  it("an exact restore planned before a member left the group: refused", async () => {
    const s = await h.start(), canvasId = "member-left-restore", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const [x, y, z] = [0, 500, 1000].map((left, i) => ops.placeItem(person.doc, { itemId: "xyz"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string, string];
    const g = groupNodes(person.doc, [x, y, z], "G", U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the group stored");
    const { inverse } = await agentRemoves(s, canvasId, name, person.doc, [z]);
    expect(width(liveDoc(s, name), g)).toBe(836);
    const p = restorePlan(liveDoc(s, name), inverse);
    expect(width(p.planned, g)).toBe(1336);
    await until(() => art(person.doc, z) === undefined, "the removal at the person");
    setParent(person.doc, [y], null, U); // a move out that leaves the box as it was
    await until(() => settled(person.provider) && (art(liveDoc(s, name), y)?.parentId ?? null) === null, "Y taken out stored");
    expect(width(liveDoc(s, name), g)).toBe(836);
    // Planned now, the restore is refused: the members it puts the box back around are not the ones the record holds.
    expect(previewRestoreRemovedNodes(clone(liveDoc(s, name)), inverse)).toMatchObject({ status: "refused", conflicts: expect.arrayContaining([expect.objectContaining({ code: "group-changed", id: g })]) });
    const before = sv(liveDoc(s, name));
    await refused(s, name, await sendAsUpdate(s, canvasId, RESTORES, p), RESTORE_REFUSED_REASON, before);
    expect(art(liveDoc(s, name), z)).toBeUndefined();
  });
});

describe("review of a0f53ab, finding 3: a slot a person emptied stays empty", { timeout: 40_000 }, () => {
  it.each([[90, 91], [91, 90]] as const)("a delayed placement into a slot whose node a person deleted: refused (first client %i, then %i)", async (first, second) => {
    const s = await h.start(), canvasId = `slot-emptied-${first}-${second}`, name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    await until(() => settled(person.provider) && holds(liveDoc(s, name), person.doc), "the canvas stored");
    const slot = uuidv7(), canvas = clone(liveDoc(s, name));
    const place = (itemId: string, clientID: number) => plan(canvas, (d) => { agentPlaceItemOnce(d, slot, { itemId, itemKind: "image", x: 4000, y: 0 }, A); }, clientID);
    // Both planned on the canvas before either placement: the second agent has not heard of the first one's.
    const a = place("a", first), b = place("b", second);
    const one = await sendAsUpdate(s, canvasId, REMOVALS, a, { raw: true });
    await until(() => settled(one.provider) && art(liveDoc(s, name), slot)?.itemId === "a", "the first placement stored");
    expect(one.closes).toEqual([]);
    await until(() => art(person.doc, slot)?.itemId === "a", "the placement at the person");
    remove(person.doc, [slot], U);
    await until(() => settled(person.provider) && art(liveDoc(s, name), slot) === undefined, "the person's deletion stored");
    const before = sv(liveDoc(s, name));
    await refused(s, name, await sendAsUpdate(s, canvasId, REMOVALS, b, { raw: true }), STALE_REMOVAL_REASON, before);
    expect(art(liveDoc(s, name), slot)).toBeUndefined();
    expect(readStoredDoc(s.db, name, (d) => art(d, slot))).toBeUndefined();
    await pause(200);
    expect(art(person.doc, slot)).toBeUndefined();
  });

  it("lets an exact write set a key on top of its latest removed node, and refuses one that does not, whichever client id is higher", () => {
    const doc = createCanvasDoc(), x = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    remove(doc, [x], U);
    const reset = (d: Y.Doc) => { const m = new Y.Map<unknown>(); d.getMap("artboards").set(x, m); m.set("id", x); }; // raw: the check alone
    const over = plan(doc, reset); // holds the removal: built on the removed node, as a restore of it is
    expect(exactWriteProblem(doc, over.update, over.base, EXACT_RESTORES)).toBeNull();
    for (const clientID of [1, 2 ** 31]) {
      const blank = createCanvasDoc();
      blank.clientID = clientID;
      const out: Uint8Array[] = [];
      blank.on("update", (u: Uint8Array) => out.push(u));
      reset(blank); // never saw x: it writes the key as empty
      expect(exactWriteProblem(doc, Y.mergeUpdates(out), Y.snapshot(createCanvasDoc()), EXACT_REMOVALS)).toBe(`artboards/${x} was removed here after the state this removal was made on`);
    }
    // Built on an older removed node: the key was filled and emptied again since.
    const older = plan(doc, reset);
    reset(doc);
    doc.getMap("artboards").delete(x);
    expect(exactWriteProblem(doc, older.update, older.base, EXACT_RESTORES)).toBe(`artboards/${x} was removed here after the state this restore was made on`);
  });
});

// Review of 268742e, warning B: the base's deletion ranges were read one by one for every node an exact write asks about,
// so a large canvas with a base of as many ranges took quadratic time inside the sync handler. They are now merged once
// and searched by halves; the answers must be the ones the walk gave, for ranges in any order, overlapping or touching.
describe("review of 268742e, warning B: a base's deletions are searched, with the same answers", () => {
  /** The walk of 268742e, over the ranges as given (sorted, never merged). */
  const walked = (ranges: { clock: number; len: number }[], from: number, to: number) => {
    const out: { clock: number; len: number }[] = [];
    let at = from;
    for (const r of [...ranges].sort((a, b) => a.clock - b.clock)) {
      if (r.clock + r.len <= at) continue;
      if (r.clock >= to) break;
      if (r.clock > at) out.push({ clock: at, len: r.clock - at });
      at = Math.max(at, r.clock + r.len);
      if (at >= to) break;
    }
    if (at < to) out.push({ clock: at, len: to - at });
    return out;
  };
  const clocksOf = (parts: { clock: number; len: number }[]) => parts.flatMap((r) => Array.from({ length: r.len }, (_, i) => r.clock + i));
  it("gives the live parts of any span, and which clocks the writer held live, as the walk did", () => {
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let round = 0; round < 40; round++) {
      const ranges = Array.from({ length: 1 + rnd(30) }, () => ({ clock: rnd(400), len: rnd(5) === 0 ? 0 : 1 + rnd(25) }));
      const ds = Y.createDeleteSet();
      ds.clients.set(3, ranges.map((r) => ({ ...r })) as never);
      const base = new ExactBase(Y.createSnapshot(ds, new Map([[3, 420], [4, 10]])));
      for (let q = 0; q < 60; q++) {
        const from = rnd(440), to = from + 1 + rnd(60);
        const parts = base.liveParts(3, from, to);
        expect(clocksOf(parts)).toEqual(clocksOf(walked(ranges, from, to)));
        expect(parts.every((r, i) => r.len > 0 && (i === 0 || r.clock > parts[i - 1]!.clock + parts[i - 1]!.len))).toBe(true); // in order, apart
      }
      for (let clock = 0; clock < 430; clock++) {
        const live = clock < 420 && walked(ranges, clock, clock + 1).length === 1;
        expect(base.heldLive(Y.createID(3, clock))).toBe(live);
      }
      expect(base.liveParts(4, 0, 10)).toEqual([{ clock: 0, len: 10 }]);
      expect((ds.clients.get(3) as { clock: number; len: number }[]).map((d) => ({ ...d }))).toEqual(ranges); // the snapshot is left as it was
    }
  });
});
