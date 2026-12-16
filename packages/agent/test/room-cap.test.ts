/**
 * runWithCanvasCap measures the probe on a scratch doc with the real doc's client ID (Astra review, 2026-12-15): a
 * write's encoded size depends on the client ID, so a random scratch ID let a batch pass the probe and then grow the
 * real doc past `maxCardCanvasBytes` (a 1,001-byte gap for 50 nested maps).
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { runWithCanvasCap } from "../src/room";
import type { ToolContext } from "../src/tools";

/** A doc whose client ID takes one varint byte, so a random (usually five-byte) scratch ID would measure differently. */
function smallIdDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = 7;
  doc.getMap("nodes").set("seed", "existing content");
  return doc;
}

/** Fifty nested maps, as one add_elements batch writes them. */
function writeBatch(target: Y.Doc): number {
  target.transact(() => {
    const nodes = target.getMap<Y.Map<unknown>>("nodes");
    for (let i = 0; i < 50; i++) {
      const node = new Y.Map<unknown>();
      node.set("type", "shape");
      node.set("x", i);
      node.set("style", new Y.Map([["fill", "#101010"]]));
      nodes.set(`n${i}`, node);
    }
  }, "agent:test");
  return 50;
}

const capped = (maxCardCanvasBytes: number) => ({ config: { maxCardCanvasBytes } }) as unknown as ToolContext;

describe("runWithCanvasCap probe", () => {
  it("measures exactly the size the real write produces", () => {
    const doc = smallIdDoc();
    let probed = -1;
    runWithCanvasCap(capped(0), doc, writeBatch, {
      allowOverCap: ({ afterBytes }) => {
        probed = afterBytes;
        return true;
      },
    });
    expect(probed).toBe(Y.encodeStateAsUpdate(doc).byteLength);
  });

  it("allows a write that lands exactly on the cap and refuses one byte less, writing nothing", () => {
    const exact = smallIdDoc();
    writeBatch(exact);
    const size = Y.encodeStateAsUpdate(exact).byteLength;

    const ok = smallIdDoc();
    expect(runWithCanvasCap(capped(size), ok, writeBatch)).toBe(50);
    expect(Y.encodeStateAsUpdate(ok).byteLength).toBe(size);

    const refused = smallIdDoc();
    const before = Y.encodeStateAsUpdate(refused);
    expect(() => runWithCanvasCap(capped(size - 1), refused, writeBatch)).toThrow(/too large/);
    expect(Y.encodeStateAsUpdate(refused)).toEqual(before);
  });
});
