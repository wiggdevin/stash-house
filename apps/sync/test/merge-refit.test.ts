import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  canvasDocName, createCanvasDoc, groupNodes, moveBy, ops, removeNodesAutonomously, restoreRemovedNodes, setBounds, setGroup, setLocked,
} from "@stash/doc";
import type { SyncServerHandle } from "../src/server";
import { createHarness, readStoredDoc, setDefaultOrigins, settled, until } from "./harness";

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
