import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  canvasDocName, createCanvasDoc, createSection, createUndoManager, groupNodes, moveBy, ops, previewRestoreRemovedNodes, removeNodesAutonomously, rename, RESTORE_BASIS_KEY,
  restoreRemovedNodes,
  setBounds, setGroup, setLocked, setParent,
} from "@stash/doc";
import { basisNamedBy, type SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, setDefaultOrigins, settled, until } from "./harness";

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const U = "local-user" as const, A = "agent:owner" as const;
type Edit = "move X to -4000" | "put Y at 5000 in the group";
type Order = "restore first" | "edit first";
const RACES: [Edit, Order][] = [
  ["move X to -4000", "restore first"], ["move X to -4000", "edit first"],
  ["put Y at 5000 in the group", "restore first"], ["put Y at 5000 in the group", "edit first"],
];
const width = (d: Y.Doc, id: string) => (d.getMap("sections").get(id) as Y.Map<unknown> | undefined)?.get("width");
const node = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;
const client = (id: number, from?: Y.Doc) => { const d = createCanvasDoc(); d.clientID = id; if (from) Y.applyUpdate(d, Y.encodeStateAsUpdate(from)); return d; };
const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc | undefined;
/** The server's document holds every change `doc` holds. */
function holds(s: SyncServerHandle, name: string, doc: Y.Doc): boolean {
  const live = liveDoc(s, name);
  if (!live) return false;
  const have = Y.decodeStateVector(Y.encodeStateVector(live));
  for (const [c, clock] of Y.decodeStateVector(Y.encodeStateVector(doc))) if ((have.get(c) ?? 0) < clock) return false;
  return true;
}
/** Sends `doc` through its own provider and waits for the server's acknowledgement and for the server to hold it. */
async function deliver(s: SyncServerHandle, canvasId: string, doc: Y.Doc) {
  const p = h.connect(s.port, canvasId, { doc });
  await until(() => settled(p.provider) && holds(s, canvasDocName("personal", canvasId), doc), "delivered and acknowledged");
  return p;
}

/**
 * Client 50 builds G (X at 0, Z at 1000, 1336 wide) with Y outside at 5000 and removes Z, through the provider. Then,
 * each offline, client 50 restores Z while client 40 makes `edit`, and each delta goes through its own provider in
 * `order`. Each peer fit the group to the members it saw; the merge keeps the restore's 1336 box keys.
 */
async function raceThroughSync(s: SyncServerHandle, canvasId: string, edit: Edit, order: Order) {
  const name = canvasDocName("personal", canvasId), d50 = client(50);
  const seed = await h.synced(s.port, canvasId, { doc: d50 });
  const x = ops.placeItem(d50, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
  const z = ops.placeItem(d50, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
  const y = ops.placeItem(d50, { itemId: "y", itemKind: "image", x: 5000, y: 0 }, U);
  const g = groupNodes(d50, [x, z], "G", U);
  expect(width(d50, g)).toBe(1336);
  const inv = removeNodesAutonomously(d50, [z], A, { ownerAutonomy: true }).inverse;
  expect(width(d50, g)).toBe(336);
  await until(() => settled(seed.provider) && holds(s, name, d50), "base and removal stored");
  seed.provider.destroy();
  const observer = h.connect(s.port, canvasId, { query: "?stash_access=observe" });
  await until(() => observer.provider.isSynced && width(observer.doc, g) === 336, "observer sync");

  const d40 = client(40, d50);
  expect(restoreRemovedNodes(d50, inv, U).status).toBe("restored");
  if (edit === "move X to -4000") moveBy(d40, [x], -4000, 0, U);
  else setGroup(d40, [y], g, U);
  const zData = JSON.stringify(node(d50, z));
  const [first, second] = order === "restore first" ? [d50, d40] : [d40, d50];
  const p1 = await deliver(s, canvasId, first), p2 = await deliver(s, canvasId, second);
  return { name, x, y, z, g, d50, d40, zData, observer, providers: [p1.provider, p2.provider] };
}
/** X where client 40 left it, Y in the group only when client 40 put it there, Z exactly as client 50 restored it. */
function peerChangesKept(t: Awaited<ReturnType<typeof raceThroughSync>>, d: Y.Doc, edit: Edit) {
  expect(node(d, t.x)).toMatchObject({ left: edit === "move X to -4000" ? -4000 : 0, parentId: t.g });
  expect(node(d, t.y)?.parentId).toBe(edit === "put Y at 5000 in the group" ? t.g : null);
  expect(JSON.stringify(node(d, t.z))).toBe(t.zData);
}

describe("sync server refits a group whose merged box misses its members", { timeout: 70_000 }, () => {
  it.each(RACES)("stores, sends and keeps across a restart the fitted box (%s, %s)", async (edit, order) => {
    const dbPath = h.tempDb(), canvasId = `refit-${edit.split(" ")[0]}-${order.split(" ")[0]}`;
    const s = await h.start({ dbPath });
    const t = await raceThroughSync(s, canvasId, edit, order);
    // Stored before the server acknowledged the second peer's delta: no manual call and no further edit.
    expect(readStoredDoc(s.db, t.name, (d) => width(d, t.g))).toBe(5336);
    await until(() => width(t.d50, t.g) === 5336 && width(t.d40, t.g) === 5336 && width(t.observer.doc, t.g) === 5336, "fitted box at every peer");
    expect(width(liveDoc(s, t.name)!, t.g)).toBe(5336);
    for (const d of [t.d50, t.d40, t.observer.doc]) peerChangesKept(t, d, edit);
    readStoredDoc(s.db, t.name, (d) => peerChangesKept(t, d, edit));

    for (const p of [...t.providers, t.observer.provider]) p.destroy();
    await s.stop();
    expect(readStoredDoc(dbPath, t.name, (d) => width(d, t.g))).toBe(5336);
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(width(fresh.doc, t.g)).toBe(5336);
    peerChangesKept(t, fresh.doc, edit);
  });

  // Review of 3fd5b15, finding 2: with the only group removed, the canvas has no auto-fit group before the restore's
  // update arrives, and the server skipped the repair whenever that was so.
  it.each(["restore first", "edit first"] as const)("refits the only group, put back by an undo while a peer moves its ungrouped member (%s)", async (order) => {
    const dbPath = h.tempDb(), canvasId = `refit-only-${order.split(" ")[0]}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), d50 = client(50);
    const seed = await h.synced(s.port, canvasId, { doc: d50 });
    const x = ops.placeItem(d50, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(d50, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(d50, [x, z], "G", U);
    expect(width(d50, g)).toBe(1336);
    const inv = removeNodesAutonomously(d50, [g], A, { ownerAutonomy: true }).inverse;
    expect(d50.getMap("sections").size).toBe(0);
    await until(() => settled(seed.provider) && holds(s, name, d50), "base and removal stored");
    seed.provider.destroy();
    const observer = h.connect(s.port, canvasId, { query: "?stash_access=observe" });
    await until(() => observer.provider.isSynced && node(observer.doc, x) !== undefined, "observer sync");

    const d40 = client(40, d50);
    expect(restoreRemovedNodes(d50, inv, U).status).toBe("restored");
    moveBy(d40, [x], -4000, 0, U);
    const [first, second] = order === "restore first" ? [d50, d40] : [d40, d50];
    const p1 = await deliver(s, canvasId, first), p2 = await deliver(s, canvasId, second);
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(5336);
    await until(() => width(d50, g) === 5336 && width(d40, g) === 5336 && width(observer.doc, g) === 5336, "fitted box at every peer");
    for (const d of [d50, d40, observer.doc]) {
      expect(node(d, x)).toMatchObject({ left: -4000, parentId: g });
      expect(node(d, z)).toMatchObject({ left: 1000, parentId: g });
    }

    for (const p of [p1.provider, p2.provider, observer.provider]) p.destroy();
    await s.stop();
    expect(readStoredDoc(dbPath, name, (d) => width(d, g))).toBe(5336);
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(width(fresh.doc, g)).toBe(5336);
    // A replay of the record is not "already restored": the group is not as the restore left it.
    const replay = client(80, fresh.doc), sv = Y.encodeStateVector(replay);
    expect(previewRestoreRemovedNodes(replay, inv)).toMatchObject({ status: "refused" });
    expect(restoreRemovedNodes(replay, inv, U)).toMatchObject({ status: "refused", conflicts: expect.arrayContaining([expect.objectContaining({ code: "group-changed", id: g })]) });
    expect(Y.encodeStateVector(replay)).toEqual(sv);
  });

  it("keeps a group box set by hand while its members stay where they are, and writes nothing for an observer", async () => {
    const s = await h.start(), canvasId = "refit-hand", name = canvasDocName("personal", canvasId);
    const a = await h.synced(s.port, canvasId, { doc: client(60) });
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(a.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(a.doc, [x, z], "G", U);
    setBounds(a.doc, g, { width: 50 }, U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "hand size stored");
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(50);
    const observer = h.connect(s.port, canvasId, { query: "?stash_access=observe" });
    await until(() => observer.provider.isSynced && width(observer.doc, g) === 50, "observer sync");
    const rows = (s.db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE name = ?").get(name) as { n: number }).n;
    observer.provider.destroy();
    expect((s.db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE name = ?").get(name) as { n: number }).n).toBe(rows);
    // A member move through the ops refits the group on the peer itself, as before.
    moveBy(a.doc, [x], -4000, 0, U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "move stored");
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(5336);
  });

  // Review of a1ec84c, finding 4: the server refit a group that an uncontested undo put back, so a size the person set by
  // hand was lost, and a replay of the record then found the group changed (node-exists).
  it.each([1300, 50])("keeps a group sized by hand to %i through an uncontested removal and restore, across a restart", async (size) => {
    const dbPath = h.tempDb(), canvasId = `refit-hand-undo-${size}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath });
    const a = await h.synced(s.port, canvasId, { doc: client(61) });
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(a.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(a.doc, [x, z], "G", U);
    expect(width(a.doc, g)).toBe(1336);
    setBounds(a.doc, g, { width: size }, U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "hand size stored");
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);

    const inv = removeNodesAutonomously(a.doc, [g], A, { ownerAutonomy: true }).inverse;
    await until(() => settled(a.provider) && holds(s, name, a.doc) && width(liveDoc(s, name)!, g) === undefined, "removal stored");
    expect(restoreRemovedNodes(a.doc, inv, U).status).toBe("restored");
    expect(width(a.doc, g)).toBe(size);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "restore stored");
    expect(width(liveDoc(s, name)!, g)).toBe(size);
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);
    expect(width(a.doc, g)).toBe(size);

    a.provider.destroy();
    await s.stop();
    expect(readStoredDoc(dbPath, name, (d) => width(d, g))).toBe(size);
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(width(fresh.doc, g)).toBe(size);
    expect(node(fresh.doc, x)).toMatchObject({ left: 0, parentId: g });
    expect(node(fresh.doc, z)).toMatchObject({ left: 1000, parentId: g });
    // The retry an interrupted undo makes, on the stored canvas: already restored, and it writes nothing.
    const replay = client(81, fresh.doc), sv = Y.encodeStateVector(replay);
    expect(previewRestoreRemovedNodes(replay, inv)).toEqual({ status: "already-restored" });
    expect(restoreRemovedNodes(replay, inv, U)).toMatchObject({ status: "already-restored" });
    expect(Y.encodeStateVector(replay)).toEqual(sv);
  });

  // Review of a082946, finding 3: the server took a group that arrived with a size set by hand as one whose members
  // changed, and refit it. A group is now refit only when it holds a change its writer had not seen (main never refits).
  it.each([1300, 50])("keeps the size an offline person gave a group they made of another person's items, through the reconnect and a restart (%i)", async (size) => {
    const dbPath = h.tempDb(), canvasId = `refit-offline-hand-${size}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), a = await h.synced(s.port, canvasId, { doc: client(62) });
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(a.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the items stored");
    const offline = client(63, a.doc);
    rename(a.doc, x, "X", U); // meanwhile: a change in the group that does not touch its fit
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the rename stored");
    const g = groupNodes(offline, [x, z], "G", U);
    expect(width(offline, g)).toBe(1336);
    setBounds(offline, g, { width: size }, U);
    const b = await deliver(s, canvasId, offline);
    await until(() => width(a.doc, g) === size, "the group at the other person");
    await pause(300);
    expect(width(liveDoc(s, name)!, g)).toBe(size);
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);
    expect(width(offline, g)).toBe(size);
    for (const p of [a.provider, b.provider]) p.destroy();
    await s.stop();
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(width(fresh.doc, g)).toBe(size);
  });

  it.each([1300, 50])("keeps the size another person gave a group through a third peer's removal and the person's undo (%i)", async (size) => {
    const s = await h.start(), canvasId = `refit-online-hand-${size}`, name = canvasDocName("personal", canvasId);
    const a = await h.synced(s.port, canvasId, { doc: client(64) });
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(a.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(a.doc, [x, z], "G", U);
    moveBy(a.doc, [x], 10, 0, U); // a change in the group that nothing the person writes later points at
    setBounds(a.doc, g, { width: size }, U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the hand size stored");
    a.provider.destroy();
    const person = await h.synced(s.port, canvasId, { doc: client(65) }); // a fresh page: it holds nothing until synced
    expect(width(person.doc, g)).toBe(size);
    const other = await h.synced(s.port, canvasId, { doc: client(66) });
    await until(() => width(other.doc, g) === size, "the group at the other peer");
    const inv = removeNodesAutonomously(other.doc, [g], A, { ownerAutonomy: true }).inverse;
    await until(() => settled(other.provider) && width(person.doc, g) === undefined, "the removal at the person");
    expect(restoreRemovedNodes(person.doc, inv, U).status).toBe("restored");
    await until(() => settled(person.provider) && holds(s, name, person.doc), "the undo stored");
    await pause(300);
    expect(width(liveDoc(s, name)!, g)).toBe(size);
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);
    expect(width(other.doc, g)).toBe(size);
  });

  // Review of e812d5f, finding 1: the person synced before the other person moved a member and sized the group, and
  // got both as updates. The server took the move as one the person had not seen, refit the group the person's undo put
  // back and lost the size, so a replay of the record found the group changed. What a writer saw is now read from what
  // its writes depend on (each write references the last values its writer held, and those theirs).
  it.each([1300, 50])("keeps the size a person saw another person give a group, through a third peer's removal and the person's undo (%i)", async (size) => {
    const dbPath = h.tempDb(), canvasId = `refit-seen-hand-${size}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), a = await h.synced(s.port, canvasId, { doc: client(67) });
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(a.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(a.doc, [x, z], "G", U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the group stored");
    const person = await h.synced(s.port, canvasId, { doc: client(68) });
    expect(width(person.doc, g)).toBe(1336);
    moveBy(a.doc, [x], 10, 0, U);
    setBounds(a.doc, g, { width: size }, U);
    await until(() => settled(a.provider) && node(person.doc, x)?.left === 10 && width(person.doc, g) === size, "the move and the size at the person");
    const other = await h.synced(s.port, canvasId, { doc: client(69) });
    expect(width(other.doc, g)).toBe(size);
    const inv = removeNodesAutonomously(other.doc, [g], A, { ownerAutonomy: true }).inverse;
    await until(() => settled(other.provider) && width(person.doc, g) === undefined, "the removal at the person");
    expect(restoreRemovedNodes(person.doc, inv, U).status).toBe("restored");
    await until(() => settled(person.provider) && holds(s, name, person.doc), "the undo stored");
    await pause(300);
    expect(width(liveDoc(s, name)!, g)).toBe(size);
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);
    for (const d of [a.doc, person.doc, other.doc]) expect(width(d, g)).toBe(size);

    for (const p of [a.provider, person.provider, other.provider]) p.destroy();
    await s.stop();
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(width(fresh.doc, g)).toBe(size);
    expect(node(fresh.doc, x)).toMatchObject({ left: 10, parentId: g });
    const replay = client(83, fresh.doc), sv = Y.encodeStateVector(replay);
    expect(previewRestoreRemovedNodes(replay, inv)).toEqual({ status: "already-restored" });
    expect(restoreRemovedNodes(replay, inv, U)).toMatchObject({ status: "already-restored" });
    expect(Y.encodeStateVector(replay)).toEqual(sv);
  });

  // Review of a0f53ab, finding 1. A third peer's rename at the same moment as A's move and size: both write the canvas
  // meta, and Yjs keeps the third peer's value (the higher client id), so the person's undo writes its meta next to that
  // one and its structs no longer point at A's. The restore now names the state it was made on.
  it.each([[1300, "first"], [50, "first"], [1300, "earlier"], [50, "earlier"]] as const)("keeps the size a person saw, when a third peer renamed something as the size was set (%i, %s restore on the canvas)", async (size, which) => {
    const dbPath = h.tempDb(), canvasId = `refit-seen-concurrent-${size}-${which}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath }), a = await h.synced(s.port, canvasId, { doc: client(67) });
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(a.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const u = ops.placeItem(a.doc, { itemId: "u", itemKind: "image", x: 8000, y: 0 }, U);
    if (which === "earlier") { // the person's restore then sets a meta key already in use: Yjs sends it with its origin only
      const w = ops.placeItem(a.doc, { itemId: "w", itemKind: "image", x: 12000, y: 0 }, U);
      expect(restoreRemovedNodes(a.doc, removeNodesAutonomously(a.doc, [w], A, { ownerAutonomy: true }).inverse, U).status).toBe("restored");
    }
    const g = groupNodes(a.doc, [x, z], "G", U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the group stored");
    const person = await h.synced(s.port, canvasId, { doc: client(68) }), other = await h.synced(s.port, canvasId, { doc: client(90) });
    expect(width(person.doc, g)).toBe(1336);
    expect(node(other.doc, u)).toBeDefined();
    // At once: neither has the other's write when it makes its own.
    moveBy(a.doc, [x], 10, 0, U);
    setBounds(a.doc, g, { width: size }, U);
    rename(other.doc, u, "U", U);
    expect(node(other.doc, x)?.left).toBe(0);
    await until(() => settled(a.provider) && settled(other.provider) && holds(s, name, a.doc) && holds(s, name, other.doc), "both writes stored");
    await until(() => node(person.doc, x)?.left === 10 && width(person.doc, g) === size && node(person.doc, u)?.name === "U", "both writes at the person");
    await until(() => width(other.doc, g) === size, "the size at the third peer");
    const inv = removeNodesAutonomously(other.doc, [g], A, { ownerAutonomy: true }).inverse;
    await until(() => settled(other.provider) && width(person.doc, g) === undefined, "the removal at the person");
    expect(restoreRemovedNodes(person.doc, inv, U).status).toBe("restored");
    await until(() => settled(person.provider) && holds(s, name, person.doc), "the undo stored");
    await pause(300);
    expect(width(liveDoc(s, name)!, g)).toBe(size);
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);
    for (const d of [a.doc, person.doc, other.doc]) expect(width(d, g)).toBe(size);

    for (const p of [a.provider, person.provider, other.provider]) p.destroy();
    await s.stop();
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(width(fresh.doc, g)).toBe(size);
    expect(node(fresh.doc, x)).toMatchObject({ left: 10, parentId: g });
    const replay = client(83, fresh.doc), sv = Y.encodeStateVector(replay);
    expect(previewRestoreRemovedNodes(replay, inv)).toEqual({ status: "already-restored" });
    expect(restoreRemovedNodes(replay, inv, U)).toMatchObject({ status: "already-restored" });
    expect(Y.encodeStateVector(replay)).toEqual(sv);
  });

  // What the restore names covers restores. Any other write still counts as held what its structs depend on: here the
  // person's write points only at a third peer's rename, which was made after A's size reached that peer.
  it.each([1300, 50])("keeps the size a person saw through a third peer's later write, when the person takes a member out without a refit (%i)", async (size) => {
    const s = await h.start(), canvasId = `refit-seen-through-${size}`, name = canvasDocName("personal", canvasId);
    const a = await h.synced(s.port, canvasId, { doc: client(67) });
    const [x, y, z] = [0, 500, 1000].map((left, i) => ops.placeItem(a.doc, { itemId: "xyz"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string, string];
    const u = ops.placeItem(a.doc, { itemId: "u", itemKind: "image", x: 8000, y: 0 }, U);
    const g = groupNodes(a.doc, [x, y, z], "G", U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the group stored");
    const person = await h.synced(s.port, canvasId, { doc: client(68) }), other = await h.synced(s.port, canvasId, { doc: client(90) });
    moveBy(a.doc, [x], 10, 0, U);
    setBounds(a.doc, g, { width: size }, U);
    await until(() => settled(a.provider) && width(other.doc, g) === size && width(person.doc, g) === size, "the size at both peers");
    rename(other.doc, u, "U", U);
    await until(() => settled(other.provider) && node(person.doc, u)?.name === "U", "the rename at the person");
    setParent(person.doc, [y], null, U); // no refit: the box stays as the person saw it
    expect(width(person.doc, g)).toBe(size);
    await until(() => settled(person.provider) && holds(s, name, person.doc), "the person's write stored");
    await pause(300);
    expect(width(liveDoc(s, name)!, g)).toBe(size);
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(size);
    for (const d of [a.doc, person.doc, other.doc]) expect(width(d, g)).toBe(size);
  });

  it("reads the state a restore names, at a fresh or a used meta key and for each restore one update carries, bounded by the canvas", () => {
    const canvas = client(1), sv = (d: Y.Doc) => Object.fromEntries(Y.decodeStateVector(Y.encodeStateVector(d)));
    const x = ops.placeItem(canvas, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const v = ops.placeItem(canvas, { itemId: "v", itemKind: "image", x: 5000, y: 0 }, U);
    const removed = (ids: string[]) => removeNodesAutonomously(canvas, ids, A, { ownerAutonomy: true }).inverse;
    const one = removed([x]), first = sv(canvas);
    const writer = client(2, canvas), out: Uint8Array[] = [];
    writer.on("update", (u: Uint8Array, origin: unknown) => { if (origin !== "remote") out.push(u); });
    expect(restoreRemovedNodes(writer, one, U).status).toBe("restored");
    const two = removed([v]), second = sv(canvas);
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(canvas), "remote");
    expect(restoreRemovedNodes(writer, two, U).status).toBe("restored"); // the meta key is in use now
    expect(out).toHaveLength(2);
    const named = (d: Y.Doc, update: Uint8Array) => Object.fromEntries(basisNamedBy(d, update));
    expect(named(canvas, out[0]!)).toEqual(first);
    // Both in one update: the second is read through the first; client 2's own writes are not on the canvas yet.
    expect(named(canvas, Y.mergeUpdates(out))).toEqual(second);
    const after = client(3, canvas);
    Y.applyUpdate(after, out[0]!);
    expect(named(after, out[1]!)).toEqual(sv(after));
    // A plain write names nothing, nor does a value that is not a state vector; a state past the canvas is cut to it.
    const plain = client(4, canvas), more: Uint8Array[] = [];
    plain.on("update", (u: Uint8Array) => more.push(u));
    ops.placeItem(plain, { itemId: "p", itemKind: "image", x: 0, y: 4000 }, U);
    plain.transact(() => plain.getMap("meta").set(RESTORE_BASIS_KEY, "not a state vector"));
    plain.transact(() => plain.getMap("meta").set(RESTORE_BASIS_KEY, Buffer.from(Y.encodeStateVector(new Map([[77, 40], [1, 1e6]]))).toString("base64")));
    expect(named(canvas, more[0]!)).toEqual({});
    expect(named(canvas, more[1]!)).toEqual({});
    expect(named(canvas, Y.mergeUpdates(more))).toEqual(second);
  });

  it("never refits a locked group, even when a peer's raw write leaves a member outside it", async () => {
    const s = await h.start(), canvasId = "refit-locked", name = canvasDocName("personal", canvasId);
    const a = await h.synced(s.port, canvasId, { doc: client(70) });
    const x = ops.placeItem(a.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U);
    const z = ops.placeItem(a.doc, { itemId: "z", itemKind: "image", x: 1000, y: 0 }, U);
    const g = groupNodes(a.doc, [x, z], "G", U);
    setLocked(a.doc, [g], true, U);
    a.doc.transact(() => (a.doc.getMap("artboards").get(x) as Y.Map<unknown>).set("left", -4000), U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "raw move stored");
    readStoredDoc(s.db, name, (d) => { expect(width(d, g)).toBe(1336); expect(node(d, x)?.left).toBe(-4000); });
  });
});

// Review of 268742e: a person's ordinary Undo of adding a member writes nothing that points at the size another person
// set since (Yjs Undo does not write the canvas meta), so the server took that size as unseen and refit the group, which
// main never does. An Undo or Redo through createUndoManager (the canvas page's) now names the state it is taken on, and
// a change to a group's own box is never by itself a reason to refit that group. The second rule is what keeps the size
// for a page from before this change, whose plain Y.UndoManager names nothing.
type Page = "this page" | "an older page";
const undoOn = (d: Y.Doc, page: Page): Y.UndoManager => page === "this page"
  ? createUndoManager(d, U)
  : new Y.UndoManager([d.getMap("artboards"), d.getMap("sections")], { trackedOrigins: new Set([U]), captureTimeout: 500 });
/** A at 70 makes G of X and Z (1336 wide), with Y at 500 outside it; B at 71 joins, and adds Y to G with an Undo manager. */
async function addedByB(s: SyncServerHandle, canvasId: string, page: Page) {
  const name = canvasDocName("personal", canvasId), a = await h.synced(s.port, canvasId, { doc: client(70) });
  const [x, y, z] = [0, 500, 1000].map((left, i) => ops.placeItem(a.doc, { itemId: "xyz"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string, string];
  const g = groupNodes(a.doc, [x, z], "G", U);
  await until(() => settled(a.provider) && holds(s, name, a.doc), "the group stored");
  const b = await h.synced(s.port, canvasId, { doc: client(71) }), undo = undoOn(b.doc, page);
  h.track(() => undo.destroy());
  setGroup(b.doc, [y], g, U);
  expect(width(b.doc, g)).toBe(1336); // Y sits inside the box, so adding it writes no box key
  await until(() => settled(b.provider) && holds(s, name, b.doc) && node(a.doc, y)?.parentId === g, "B's add at A");
  return { name, a, b, undo, x, y, z, g };
}
/** The width at the server, in its store and at every peer, once B's last write is stored. */
async function widthsAfter(s: SyncServerHandle, name: string, g: string, docs: Y.Doc[], what: string) {
  await until(() => docs.every((d) => holds(s, name, d)), what);
  await pause(300);
  return { live: width(liveDoc(s, name)!, g), stored: readStoredDoc(s.db, name, (d) => width(d, g)), peers: docs.map((d) => width(d, g)) };
}

describe("review of 268742e: an ordinary Undo keeps a size another person set", { timeout: 70_000 }, () => {
  it.each([[1300, "this page"], [50, "this page"], [1300, "an older page"], [50, "an older page"]] as const)("keeps %i through a person's Undo and Redo of adding a member (%s)", async (size, page) => {
    const dbPath = h.tempDb(), canvasId = `undo-hand-${size}-${page.split(" ")[0]}`;
    const s = await h.start({ dbPath }), t = await addedByB(s, canvasId, page);
    setBounds(t.a.doc, t.g, { width: size }, U);
    await until(() => settled(t.a.provider) && width(t.b.doc, t.g) === size, "the size at B");
    expect(t.undo.undo()).not.toBeNull();
    expect(node(t.b.doc, t.y)?.parentId ?? null).toBeNull();
    expect(width(t.b.doc, t.g)).toBe(size);
    expect(await widthsAfter(s, t.name, t.g, [t.a.doc, t.b.doc], "the undo stored")).toEqual({ live: size, stored: size, peers: [size, size] });
    expect(t.undo.redo()).not.toBeNull();
    expect(node(t.b.doc, t.y)?.parentId).toBe(t.g);
    expect(await widthsAfter(s, t.name, t.g, [t.a.doc, t.b.doc], "the redo stored")).toEqual({ live: size, stored: size, peers: [size, size] });

    for (const p of [t.a.provider, t.b.provider]) p.destroy();
    await s.stop();
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(width(fresh.doc, t.g)).toBe(size);
    expect(node(fresh.doc, t.y)?.parentId).toBe(t.g);
  });

  // The same with a member move before the size: the move is a change to the group's members, so only the state an
  // Undo names shows the server that B had it. An older page names none, so the server fits the group there (1326),
  // as it did before; every peer and the store agree on that box.
  it.each([[1300, "this page"], [50, "this page"], [1300, "an older page"], [50, "an older page"]] as const)("after a member move and a size of %i, a person's Undo of adding a member keeps what they saw (%s)", async (size, page) => {
    const s = await h.start(), t = await addedByB(s, `undo-moved-hand-${size}-${page.split(" ")[0]}`, page);
    moveBy(t.a.doc, [t.x], 10, 0, U);
    setBounds(t.a.doc, t.g, { width: size }, U);
    await until(() => settled(t.a.provider) && node(t.b.doc, t.x)?.left === 10 && width(t.b.doc, t.g) === size, "the move and the size at B");
    expect(t.undo.undo()).not.toBeNull();
    expect(width(t.b.doc, t.g)).toBe(size);
    const want = page === "this page" ? size : 1326;
    expect(await widthsAfter(s, t.name, t.g, [t.a.doc, t.b.doc], "the undo stored")).toEqual({ live: want, stored: want, peers: [want, want] });
  });

  // What still counts in a group's own entry: the group made, or its fit settings. Here a peer's raw write turns on auto-fit
  // (box unchanged) while a person, who saw it off, moves a member out of the box: the move writes no box, and the merge
  // keeps an auto-fit box that misses the member, so the server fits it.
  it("still fits a group whose auto-fit another peer turned on, when a person who saw it off moves a member out", async () => {
    const s = await h.start(), canvasId = "refit-autofit-on", name = canvasDocName("personal", canvasId);
    const a = await h.synced(s.port, canvasId, { doc: client(72) });
    const [x, z] = [0, 1000].map((left, i) => ops.placeItem(a.doc, { itemId: "xz"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string];
    const g = createSection(a.doc, { left: -100, top: -100, width: 2000, height: 1000, name: "S" }, U);
    setGroup(a.doc, [x, z], g, U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the section stored");
    const person = client(73, a.doc); // offline: it has the section with auto-fit off
    moveBy(person, [x], -4000, 0, U);
    expect(width(person, g)).toBe(2000);
    a.doc.transact(() => (a.doc.getMap("sections").get(g) as Y.Map<unknown>).set("autoFitEnabled", true), U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "auto-fit on, stored");
    expect(readStoredDoc(s.db, name, (d) => width(d, g))).toBe(2000);
    const p = await deliver(s, canvasId, person);
    expect(await widthsAfter(s, name, g, [a.doc, person], "the move stored")).toEqual({ live: 5336, stored: 5336, peers: [5336, 5336] });
    p.provider.destroy();
  });

  // Warning A, mixed versions: a restore from a page before a3426e5 names no state. In the rename race of a0f53ab's
  // finding 1, nothing it writes points at A's move, so the server fits the group (1326) as it did before; the store and
  // every peer agree on that box. A page with a3426e5 keeps the size (the finding 1 cases above).
  it.each([1300, 50])("an older page's restore in the rename race gets the fitted box everywhere (%i)", async (size) => {
    const s = await h.start(), canvasId = `refit-older-restore-${size}`, name = canvasDocName("personal", canvasId);
    const a = await h.synced(s.port, canvasId, { doc: client(67) });
    const [x, z, u] = [0, 1000, 8000].map((left, i) => ops.placeItem(a.doc, { itemId: "xzu"[i]!, itemKind: "image", x: left, y: 0 }, U)) as [string, string, string];
    const g = groupNodes(a.doc, [x, z], "G", U);
    await until(() => settled(a.provider) && holds(s, name, a.doc), "the group stored");
    const person = await h.synced(s.port, canvasId, { doc: client(68) }), other = await h.synced(s.port, canvasId, { doc: client(90) });
    moveBy(a.doc, [x], 10, 0, U);
    setBounds(a.doc, g, { width: size }, U);
    rename(other.doc, u, "U", U);
    expect(node(other.doc, x)?.left).toBe(0);
    await until(() => settled(a.provider) && settled(other.provider) && holds(s, name, a.doc) && holds(s, name, other.doc), "both writes stored");
    await until(() => node(person.doc, x)?.left === 10 && width(person.doc, g) === size && width(other.doc, g) === size, "both writes at both peers");
    const inv = removeNodesAutonomously(other.doc, [g], A, { ownerAutonomy: true }).inverse;
    await until(() => settled(other.provider) && width(person.doc, g) === undefined, "the removal at the person");
    let status = "";
    person.doc.transact(() => { // the same restore, as a page before a3426e5 writes it: without the state it was made on
      status = restoreRemovedNodes(person.doc, inv, U).status;
      person.doc.getMap("meta").delete(RESTORE_BASIS_KEY);
    }, U);
    expect(status).toBe("restored");
    expect(person.doc.getMap("meta").has(RESTORE_BASIS_KEY)).toBe(false);
    expect(await widthsAfter(s, name, g, [a.doc, person.doc, other.doc], "the undo stored")).toEqual({ live: 1326, stored: 1326, peers: [1326, 1326, 1326] });
  });
});
