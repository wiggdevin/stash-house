import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  EXACT_BASE_PREFIX, EXACT_PARAM, EXACT_REFUSED_CODE, EXACT_REMOVALS, EXACT_RESTORES, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON,
  createCanvasDoc, exactBaseMessage, placeItem, readExactBase,
} from "../src/index.ts";
import { U } from "./helpers.ts";

describe("the sync server's exact-write strings", () => {
  it("keeps the values peers and the server agree on", () => {
    expect([EXACT_PARAM, EXACT_REMOVALS, EXACT_RESTORES, EXACT_BASE_PREFIX]).toEqual(["stash_exact", "removals", "restores", "stash_exact_base:"]);
    expect([EXACT_REFUSED_CODE, STALE_REMOVAL_REASON, RESTORE_REFUSED_REASON]).toEqual([4409, "Canvas removal refused", "Canvas restore refused"]);
  });

  it("round-trips a state vector through the base message as standard base64, and reads nothing else", () => {
    const doc = createCanvasDoc();
    placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    const sv = Y.encodeStateVector(doc), msg = exactBaseMessage(sv);
    expect(msg).toBe(EXACT_BASE_PREFIX + Buffer.from(sv).toString("base64"));
    expect(readExactBase(msg)).toEqual(sv);
    expect(readExactBase(exactBaseMessage(Y.encodeStateVector(createCanvasDoc())))).toEqual(new Uint8Array([0]));
    for (const bad of ["", "stash_exact_base:", "stash_exact_base:!!!!", "stash_exact_base:AQ=", "other:" + Buffer.from(sv).toString("base64"), "stash_exact_base:/w=="])
      expect(readExactBase(bad), bad).toBeNull();
  });
});
