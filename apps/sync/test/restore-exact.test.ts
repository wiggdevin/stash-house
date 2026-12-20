import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addText, canvasDocName, createCanvasDoc, createFrame, groupNodes, moveBy, ops, previewRestoreRemovedNodes, remove, removeNodesAutonomously,
  restoreRemovedNodes, setBounds, type NodeRemovalInverse,
} from "@stash/doc";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { exactBaseMessage, RESTORE_REFUSED_REASON, type SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, settled, setDefaultOrigins, until } from "./harness";

// The undo route's canvas peer (?stash_exact=restores) plans a restore on a copy of the canvas and sends it later. Review
// of #5 (finding 3): a peer that restored and removed the same node, or moved the restored layer's frame, before the
// restore arrived saw it accepted, and the node came back. The server now checks every restore against the state it was
// planned on (exactBaseMessage, sent right before it): a key it sets a node at that holds anything newer, or a change to
// anything the restored nodes depend on (their parents and ancestors, the members, layers and parts under the top one),
// refuses it with 4409 "Canvas restore refused" and stores nothing, in an update and in sync step 2 alike.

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
/** `doc` holds every change `of` holds. */
function holds(doc: Y.Doc, of: Y.Doc): boolean {
  const have = Y.decodeStateVector(sv(doc));
  for (const [c, clock] of Y.decodeStateVector(sv(of))) if ((have.get(c) ?? 0) < clock) return false;
  return true;
}

/** The undo route's plan: the restore made on a copy of `canvas`, and the state it was made on. */
function planRestore(canvas: Y.Doc, inv: NodeRemovalInverse) {
  const copy = clone(canvas), base = Y.snapshot(copy), out: Uint8Array[] = [];
  copy.on("update", (u: Uint8Array) => out.push(u));
  expect(restoreRemovedNodes(copy, inv, R).status).toBe("restored");
  return { base, update: Y.mergeUpdates(out), restored: copy };
}
type Plan = ReturnType<typeof planRestore>;
/** The undo peer: a fresh connection that syncs, then sends the plan's base (unless left out) and the restore. */
async function sendRestore(s: SyncServerHandle, canvasId: string, plan: Plan, opts: { base?: false } = {}) {
  const undo = await h.synced(s.port, canvasId, { query: RESTORES });
  if (opts.base !== false) undo.provider.sendStateless(exactBaseMessage(plan.base));
  Y.applyUpdate(undo.doc, plan.update);
  return undo;
}
/** The base goes out before the provider answers the server's first message, so it precedes the sync step 2 reply. */
function baseBeforeReplies(provider: HocuspocusProvider, base: Y.Snapshot) {
  const deliver = provider.onMessage.bind(provider);
  let sent = false;
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (!sent) { sent = true; provider.sendStateless(exactBaseMessage(base)); } deliver(event); } });
}

/** Item X and frame F with text layer L, made by the person; the agent's exact removal of `which`, stored. */
async function removedByAgent(s: SyncServerHandle, canvasId: string, which: "x" | "l") {
  const name = canvasDocName("personal", canvasId), person = await h.synced(s.port, canvasId);
  const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const f = createFrame(person.doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, U);
  const l = addText(person.doc, { frameId: f, text: "Layer", width: 200, height: 50 }, U);
  const agent = await h.synced(s.port, canvasId, { query: REMOVALS });
  await until(() => settled(person.provider) && holds(agent.doc, person.doc), "the canvas at the agent");
  const target = which === "x" ? x : l;
  agent.provider.sendStateless(exactBaseMessage(Y.snapshot(agent.doc)));
  const out = removeNodesAutonomously(agent.doc, [target], A, own);
  expect(out.removed).toEqual([target]);
  await until(() => settled(agent.provider) && art(liveDoc(s, name), target) === undefined && art(person.doc, target) === undefined, "the removal stored");
  expect(agent.closes).toEqual([]);
  agent.provider.destroy();
  return { name, person, x, f, l, target, inv: out.inverse };
}
/** The undo peer saw its restore refused, nothing of it reached the server, and the canvas is `before`. */
async function refused(s: SyncServerHandle, name: string, undo: Awaited<ReturnType<typeof sendRestore>>, before: Uint8Array) {
  await until(() => undo.closes.includes(RESTORE_REFUSED_REASON), "the refusal at the undo peer");
  undo.provider.destroy(); // the undo peer replans; it never resends a refused restore
  expect(sv(liveDoc(s, name))).toEqual(before);
  expect(clockOf(liveDoc(s, name), undo.doc.clientID)).toBe(0);
}
/** Stops the server and starts it again on the same database; a fresh peer's copy of the canvas. */
async function restart(s: SyncServerHandle, dbPath: string, canvasId: string, providers: HocuspocusProvider[]) {
  for (const p of providers) p.destroy();
  await s.stop();
  const again = await h.start({ dbPath });
  return { again, fresh: await h.synced(again.port, canvasId) };
}

describe("sync server checks the undo peer's restores against the state they were planned on", { timeout: 40_000 }, () => {
  it("a peer that restored and removed the node again before the restore arrived: refused, the node stays removed across a restart", async () => {
    const dbPath = h.tempDb(), canvasId = "restore-again", s = await h.start({ dbPath });
    const t = await removedByAgent(s, canvasId, "x");
    const plan = planRestore(liveDoc(s, t.name), t.inv); // the route plans, then its send is delayed

    expect(restoreRemovedNodes(t.person.doc, t.inv, U).status).toBe("restored");
    remove(t.person.doc, [t.x], U);
    await until(() => settled(t.person.provider) && holds(liveDoc(s, t.name), t.person.doc), "the person's restore and removal stored");
    expect(art(liveDoc(s, t.name), t.x)).toBeUndefined();
    const before = sv(liveDoc(s, t.name));

    const undo = await sendRestore(s, canvasId, plan);
    await refused(s, t.name, undo, before);
    expect(art(liveDoc(s, t.name), t.x)).toBeUndefined();
    expect(readStoredDoc(s.db, t.name, (d) => art(d, t.x))).toBeUndefined();
    await pause(300);
    expect(art(t.person.doc, t.x)).toBeUndefined();

    const { fresh } = await restart(s, dbPath, canvasId, [t.person.provider]);
    expect(art(fresh.doc, t.x)).toBeUndefined();
    expect(readStoredDoc(dbPath, t.name, (d) => art(d, t.x))).toBeUndefined();
  });

  it("a frame the person moved before the restore of its layer arrived: refused, the frame where the person left it, across a restart", async () => {
    const dbPath = h.tempDb(), canvasId = "restore-parent", s = await h.start({ dbPath });
    const t = await removedByAgent(s, canvasId, "l");
    const plan = planRestore(liveDoc(s, t.name), t.inv);
    expect(art(plan.restored, t.l)).toMatchObject({ parentId: t.f });

    moveBy(t.person.doc, [t.f], 300, 0, U);
    const moved = art(t.person.doc, t.f)!.left;
    await until(() => settled(t.person.provider) && art(liveDoc(s, t.name), t.f)?.left === moved, "the move stored");
    const before = sv(liveDoc(s, t.name));

    const undo = await sendRestore(s, canvasId, plan);
    await refused(s, t.name, undo, before);
    const kept = (d: Y.Doc) => art(d, t.l) === undefined && art(d, t.f)?.left === moved;
    expect(kept(liveDoc(s, t.name))).toBe(true);
    expect(readStoredDoc(s.db, t.name, kept)).toBe(true);
    const { fresh } = await restart(s, dbPath, canvasId, [t.person.provider]);
    expect(kept(fresh.doc)).toBe(true);
  });

  it("a restore sent without its base is refused; with it, a restore planned on the current canvas is stored, kept across a restart, and a replay writes nothing", async () => {
    const dbPath = h.tempDb(), canvasId = "restore-fresh", s = await h.start({ dbPath });
    const t = await removedByAgent(s, canvasId, "l");
    moveBy(t.person.doc, [t.x], 50, 0, U); // a change elsewhere on the canvas does not make the restore stale
    await until(() => settled(t.person.provider) && holds(liveDoc(s, t.name), t.person.doc), "the unrelated move stored");
    const plan = planRestore(liveDoc(s, t.name), t.inv), before = sv(liveDoc(s, t.name));

    const bare = await sendRestore(s, canvasId, plan, { base: false });
    await refused(s, t.name, bare, before);
    expect(art(liveDoc(s, t.name), t.l)).toBeUndefined();

    const undo = await sendRestore(s, canvasId, plan);
    await until(() => settled(undo.provider) && art(liveDoc(s, t.name), t.l) !== undefined, "the restore stored");
    expect(undo.closes).toEqual([]);
    const layer = JSON.stringify(art(plan.restored, t.l));
    expect(JSON.stringify(art(liveDoc(s, t.name), t.l))).toBe(layer);
    expect(readStoredDoc(s.db, t.name, (d) => JSON.stringify(art(d, t.l)))).toBe(layer);
    // The acknowledgement lost: the same restore comes again in a reconnect's sync step 2, and changes nothing.
    const stored = sv(liveDoc(s, t.name));
    const resend = await h.synced(s.port, canvasId, { query: RESTORES, doc: clone(undo.doc) });
    await pause(300);
    expect(resend.closes).toEqual([]);
    expect(sv(liveDoc(s, t.name))).toEqual(stored);

    const { fresh } = await restart(s, dbPath, canvasId, [t.person.provider, undo.provider, resend.provider]);
    expect(JSON.stringify(art(fresh.doc, t.l))).toBe(layer);
    const replay = clone(fresh.doc), at = sv(replay);
    expect(previewRestoreRemovedNodes(replay, t.inv)).toEqual({ status: "already-restored" });
    expect(restoreRemovedNodes(replay, t.inv, R)).toMatchObject({ status: "already-restored" });
    expect(sv(replay)).toEqual(at);
  });

  it.each(["stale", "fresh"] as const)("checks a restore that arrives in sync step 2 as well (%s)", async (kind) => {
    const dbPath = h.tempDb(), canvasId = `restore-step2-${kind}`, s = await h.start({ dbPath });
    const t = await removedByAgent(s, canvasId, "x");
    const plan = planRestore(liveDoc(s, t.name), t.inv);
    if (kind === "stale") {
      expect(restoreRemovedNodes(t.person.doc, t.inv, U).status).toBe("restored");
      remove(t.person.doc, [t.x], U);
      await until(() => settled(t.person.provider) && holds(liveDoc(s, t.name), t.person.doc), "the person's restore and removal stored");
    }
    const before = sv(liveDoc(s, t.name));
    // The undo peer holds the restore before it connects: it goes out in the reply to the server's sync step 1.
    const undo = h.connect(s.port, canvasId, { query: RESTORES, doc: clone(plan.restored) });
    baseBeforeReplies(undo.provider, plan.base);
    if (kind === "stale") {
      await refused(s, t.name, undo, before);
      expect(art(liveDoc(s, t.name), t.x)).toBeUndefined();
      expect(readStoredDoc(s.db, t.name, (d) => art(d, t.x))).toBeUndefined();
    } else {
      await until(() => settled(undo.provider) && art(liveDoc(s, t.name), t.x) !== undefined, "the restore stored");
      expect(undo.closes).toEqual([]);
      expect(readStoredDoc(s.db, t.name, (d) => art(d, t.x))).toMatchObject({ left: 0, parentId: null });
    }
    const { fresh } = await restart(s, dbPath, canvasId, [t.person.provider, undo.provider]);
    expect(art(fresh.doc, t.x) === undefined).toBe(kind === "stale");
  });

  it("refuses a restore in sync step 2 that comes without its base", async () => {
    const s = await h.start(), canvasId = "restore-step2-bare";
    const t = await removedByAgent(s, canvasId, "x");
    const plan = planRestore(liveDoc(s, t.name), t.inv), before = sv(liveDoc(s, t.name));
    const undo = h.connect(s.port, canvasId, { query: RESTORES, doc: clone(plan.restored) });
    await refused(s, t.name, undo, before);
    expect(readStoredDoc(s.db, t.name, (d) => art(d, t.x))).toBeUndefined();
  });

  // Review of a1ec84c, finding 4, through the undo peer after a restart (the server's history of the canvas is gone):
  // the group the restore puts back keeps the size the person gave it.
  it.each([1300, 50])("keeps a group sized by hand to %i through a removal, a restart and an exact restore", async (size) => {
    const dbPath = h.tempDb(), canvasId = `restore-hand-${size}`, s = await h.start({ dbPath }), name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(person.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(person.doc, [x, z], "G", U);
    expect(width(person.doc, g)).toBe(1336);
    setBounds(person.doc, g, { width: size }, U);
    const agent = await h.synced(s.port, canvasId, { query: REMOVALS });
    await until(() => settled(person.provider) && width(agent.doc, g) === size, "the hand size at the agent");
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);
    agent.provider.sendStateless(exactBaseMessage(Y.snapshot(agent.doc)));
    const inv = removeNodesAutonomously(agent.doc, [g], A, own).inverse;
    await until(() => settled(agent.provider) && width(liveDoc(s, name), g) === undefined, "the removal stored");

    const { again, fresh } = await restart(s, dbPath, canvasId, [person.provider, agent.provider]);
    const plan = planRestore(fresh.doc, inv);
    expect(width(plan.restored, g)).toBe(size);
    const undo = await sendRestore(again, canvasId, plan);
    await until(() => settled(undo.provider) && width(liveDoc(again, name), g) !== undefined, "the restore stored");
    await pause(300);
    expect(undo.closes).toEqual([]);
    expect(width(liveDoc(again, name), g)).toBe(size);
    expect(readStoredDoc(again.db, name, (d) => width(d, g))).toBe(size);

    const third = await restart(again, dbPath, canvasId, [fresh.provider, undo.provider]);
    expect(width(third.fresh.doc, g)).toBe(size);
    const replay = clone(third.fresh.doc), at = sv(replay);
    expect(restoreRemovedNodes(replay, inv, R)).toMatchObject({ status: "already-restored" });
    expect(sv(replay)).toEqual(at);
  });
});
