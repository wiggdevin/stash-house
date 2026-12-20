import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  EXACT_BASE_PREFIX, EXACT_CONFIRMED_PREFIX, EXACT_PARAM, EXACT_REFUSED_CODE, EXACT_REMOVALS, EXACT_RESTORES, RESTORE_REFUSED_REASON,
  RESTORE_BASIS_KEY, STALE_REMOVAL_REASON, createCanvasDoc, exactBaseMessage, exactConfirmedMessage, placeItem, readExactBase, readExactConfirmed,
  readRestoreBasis, remove, removeNodesAutonomously, restoreBasis, restoreRemovedNodes, snapshotBefore,
} from "../src/index.ts";
import { U } from "./helpers.ts";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("the sync server's exact-write strings", () => {
  it("keeps the values peers and the server agree on", () => {
    expect([EXACT_PARAM, EXACT_REMOVALS, EXACT_RESTORES, EXACT_BASE_PREFIX, EXACT_CONFIRMED_PREFIX])
      .toEqual(["stash_exact", "removals", "restores", "stash_exact_snapshot:", "stash_exact_ok:"]);
    expect([EXACT_REFUSED_CODE, STALE_REMOVAL_REASON, RESTORE_REFUSED_REASON]).toEqual([4409, "Canvas removal refused", "Canvas restore refused"]);
  });

  it("round-trips a snapshot, deletions included, through the base message as standard base64, and reads nothing else", () => {
    const doc = createCanvasDoc();
    const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    placeItem(doc, { itemId: "b", itemKind: "image", x: 0, y: 0 }, U);
    remove(doc, [a], U);
    const snap = Y.snapshot(doc), msg = exactBaseMessage(snap);
    expect(snap.ds.clients.size).toBe(1);
    expect(msg).toBe(EXACT_BASE_PREFIX + b64(Y.encodeSnapshot(snap)));
    expect(Y.equalSnapshots(readExactBase(msg)!, snap)).toBe(true);
    const empty = Y.snapshot(createCanvasDoc());
    expect(Y.equalSnapshots(readExactBase(exactBaseMessage(empty))!, empty)).toBe(true);
    const oldBase = "stash_exact_base:" + b64(Y.encodeStateVector(doc)); // the state-vector base of a082946
    for (const bad of ["", EXACT_BASE_PREFIX, EXACT_BASE_PREFIX + "!!!!", EXACT_BASE_PREFIX + "AQ=", oldBase, EXACT_BASE_PREFIX + b64(Y.encodeStateVector(doc)),
      EXACT_BASE_PREFIX + "/w==", "other:" + b64(Y.encodeSnapshot(snap))])
      expect(readExactBase(bad), bad).toBeNull();
  });

  // Review of e812d5f, warning B: a deletion leaves no clock, so a snapshot's deletions must lie inside its own state vector;
  // one that names a deletion past it (client 9 at clock 12 with an empty state vector) is not a state any document held.
  it("reads a snapshot only when its deletions lie inside its own state vector", () => {
    const snap = (ds: [number, number, number][], sv: [number, number][]) => {
      const d = Y.createDeleteSet();
      for (const [client, clock, len] of ds) d.clients.set(client, [...(d.clients.get(client) ?? []), { clock, len }] as never);
      return exactBaseMessage(Y.createSnapshot(d, new Map(sv)));
    };
    expect(readExactBase(snap([[9, 12, 1]], [[9, 13]]))).not.toBeNull();
    expect(readExactBase(snap([[9, 0, 13]], [[9, 13], [4, 2]]))).not.toBeNull();
    for (const [ds, sv] of [
      [[[9, 12, 1]], []], [[[9, 12, 1]], [[9, 12]]], [[[9, 12, 2]], [[9, 13]]], [[[9, 0, 1]], [[8, 5]]], [[[9, 0, 1], [9, 20, 1]], [[9, 13]]],
    ] as [[number, number, number][], [number, number][]][])
      expect(readExactBase(snap(ds, sv)), JSON.stringify([ds, sv])).toBeNull();
  });

  it("snapshotBefore gives the snapshot a transaction started from, without its own deletions", () => {
    const doc = createCanvasDoc();
    const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    const b = placeItem(doc, { itemId: "b", itemKind: "image", x: 0, y: 0 }, U);
    remove(doc, [a], U);
    const before = Y.snapshot(doc), seen: Y.Snapshot[] = [];
    doc.on("afterTransaction", (tr: Y.Transaction) => { seen.push(snapshotBefore(tr)); });
    doc.on("update", (_u: Uint8Array, _o: unknown, _d: Y.Doc, tr: Y.Transaction) => { seen.push(snapshotBefore(tr)); });
    remove(doc, [b], U);
    expect(seen).toHaveLength(2);
    for (const snap of seen) expect(Y.equalSnapshots(snap, before)).toBe(true);
    expect(Y.equalSnapshots(Y.snapshot(doc), before)).toBe(false);
  });

  it("names the mode a server confirms, and reads nothing else", () => {
    expect([exactConfirmedMessage(EXACT_REMOVALS), exactConfirmedMessage(EXACT_RESTORES)]).toEqual(["stash_exact_ok:removals", "stash_exact_ok:restores"]);
    expect([readExactConfirmed("stash_exact_ok:removals"), readExactConfirmed("stash_exact_ok:restores")]).toEqual([EXACT_REMOVALS, EXACT_RESTORES]);
    for (const bad of ["", "stash_exact_ok:", "stash_exact_ok:observe", "stash_exact_ok:restores ", "stash_exact_snapshot:AA==", "removals"])
      expect(readExactConfirmed(bad), bad).toBeNull();
  });
});

// Review of a0f53ab, finding 1: a restore names the state it was made on, so the sync server knows what its writer held
// even when another peer's concurrent meta write hides that from the restore's structs.
describe("the state a restore names", () => {
  it("a restore writes the state vector it was made on to the canvas meta, in its own transaction; a repeat and a refusal write nothing", () => {
    const doc = createCanvasDoc();
    const a = placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    placeItem(doc, { itemId: "b", itemKind: "image", x: 500, y: 0 }, U);
    const { inverse } = removeNodesAutonomously(doc, [a], "agent:remover", { ownerAutonomy: true });
    const before = Y.encodeStateVector(doc), updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    expect(restoreRemovedNodes(doc, inverse, U).status).toBe("restored");
    expect(updates).toHaveLength(1);
    const written = doc.getMap("meta").get(RESTORE_BASIS_KEY);
    expect(written).toBe(b64(before));
    expect(readRestoreBasis(written)).toEqual(Y.decodeStateVector(before));
    const restored = Y.encodeStateVector(doc);
    expect(restoreRemovedNodes(doc, inverse, U).status).toBe("already-restored");
    expect(Y.encodeStateVector(doc)).toEqual(restored);
    remove(doc, [a], U);
    const removedAgain = Y.encodeStateVector(doc);
    expect(restoreRemovedNodes(doc, inverse, U).status).toBe("refused");
    expect(Y.encodeStateVector(doc)).toEqual(removedAgain);
    expect(doc.getMap("meta").get(RESTORE_BASIS_KEY)).toBe(written);
  });

  it("reads a state vector only as restoreBasis writes it", () => {
    const doc = createCanvasDoc();
    placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    expect(readRestoreBasis(restoreBasis(doc))).toEqual(Y.decodeStateVector(Y.encodeStateVector(doc)));
    expect(readRestoreBasis(restoreBasis(createCanvasDoc()))).toEqual(new Map());
    const two = new Uint8Array([2, 1, 5, 9, 3]); // two clients, the lower first: not how Yjs writes a state vector
    for (const bad of [undefined, null, 7, "", "!!!!", "AQ=", b64(new Uint8Array([1, 9])), b64(two), b64(Y.encodeSnapshot(Y.snapshot(doc)))])
      expect(readRestoreBasis(bad), String(bad)).toBeNull();
  });
});
