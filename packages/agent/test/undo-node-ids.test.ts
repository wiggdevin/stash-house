import { describe, expect, it } from "vitest";
import { callMcpTool, makeTestCtx } from "./helpers";

// A partial undo names the nodes the canvas has not confirmed. Every id the change schema allows (any text of 1 to
// 100 units) is kept, so the agent can find the node, and the detail is encoded so no id can break the text around it.

const pending = (unconfirmedNodeIds: unknown[]) =>
  [503, { ok: false, undone: false, outcome: "pending", retryable: true, pending: true, error: "the canvas did not confirm the restore", unconfirmedNodeIds }] as [number, unknown];

describe("undo_run's unconfirmed node ids", () => {
  it("keeps every bounded id, node.1 and odd characters included, drops only what no node can be, and encodes them safely", async () => {
    let reply = pending([]);
    const { ctx } = makeTestCtx({ routes: { "POST /agent/undo": () => reply } });
    const longest = "z".repeat(100);
    const kept = ["node.1", "n1", "two words", 'quote"d', "brace {x}", "line\nbreak", "sep\u2028x", "rtl\u202eabc", "c1\u0085x", "émoji🙂", longest];
    reply = pending([...kept.slice(0, 3), 7, "", null, "y".repeat(101), { id: "n9" }, ...kept.slice(3)]);
    const res = await callMcpTool(ctx, "undo_run", { receiptId: "rec_3" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^undo_run only partly undid receipt rec_3: the canvas did not confirm the restore\./);

    const at = res.text.indexOf(' {"receiptId"');
    expect(at).toBeGreaterThan(0);
    const detail = JSON.parse(res.text.slice(at + 1));
    expect(detail).toEqual({ receiptId: "rec_3", outcome: "pending", status: 503, retryable: true, pending: true, dataUndone: true, unconfirmedNodeIds: kept });
    // the raw separators, bidi override and controls never reach the text: they are escaped inside the JSON
    expect(res.text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
  });

  it("still bounds the list at 50 ids and counts the rest", async () => {
    const ids = Array.from({ length: 53 }, (_, i) => `node.${i}`);
    const { ctx } = makeTestCtx({ routes: { "POST /agent/undo": () => pending(ids) } });
    const res = await callMcpTool(ctx, "undo_run", { receiptId: "rec_4" });
    const detail = JSON.parse(res.text.slice(res.text.indexOf(' {"receiptId"') + 1));
    expect(detail.unconfirmedNodeIds).toEqual(ids.slice(0, 50));
    expect(detail.moreUnconfirmed).toBe(3);
  });
});
