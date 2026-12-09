/**
 * Phase-3 seam (integrator): the flat agent keys on item nodes reach readers, and docInternals writes them inside one
 * transaction with the agent origin. Agent-A's behaviour tests go in agent-ops.test.ts.
 */
import { CanvasItemNodeSchema } from "@stash/schema";
import type * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { createCanvasDoc, docInternals, ops } from "../src/index.ts";

describe("agent keys on item nodes", () => {
  it("pass through listItemNodes and parse", () => {
    const doc = createCanvasDoc();
    const seen: unknown[] = [];
    doc.on("afterTransaction", (t: Y.Transaction) => {
      if (t.changed.size) seen.push(t.origin);
    });
    const origin = "agent:chat" as const;
    const id = docInternals.tx(doc, origin, () => {
      const nodeId = ops.placeItem(doc, { itemId: "u_" + "a".repeat(32), itemKind: "image", x: 0, y: 0 }, origin);
      docInternals.patch(doc, "artboards", nodeId, { createdBy: origin, genJobId: "g_" + "b".repeat(32), genStatus: "in_progress" });
      return nodeId;
    });
    expect(seen).toEqual([origin]);
    const node = ops.listItemNodes(doc).find((n) => n.id === id)!;
    expect(node).toMatchObject({ createdBy: origin, genStatus: "in_progress" });
    expect(() => CanvasItemNodeSchema.parse(node)).not.toThrow();

    docInternals.tx(doc, "server", () => docInternals.patch(doc, "artboards", id, { genJobId: undefined, genStatus: undefined }));
    const done = ops.listItemNodes(doc).find((n) => n.id === id)!;
    expect(done.genStatus).toBeUndefined();
    expect(done.createdBy).toBe(origin);
  });
});
