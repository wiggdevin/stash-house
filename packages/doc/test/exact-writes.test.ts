import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  EXACT_BASE_PREFIX, EXACT_CONFIRMED_PREFIX, EXACT_PARAM, EXACT_REFUSED_CODE, EXACT_REMOVALS, EXACT_RESTORES, RESTORE_REFUSED_REASON,
  STALE_REMOVAL_REASON, createCanvasDoc, exactBaseMessage, exactConfirmedMessage, placeItem, readExactBase, readExactConfirmed, remove,
  snapshotBefore,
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
