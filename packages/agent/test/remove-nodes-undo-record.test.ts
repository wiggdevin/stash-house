import { agentCreateSection, agentPlaceItem, createCanvasDoc, groupMemberIds, listGroups, listItemNodes, LOCAL, placeItem, remove, restoreRemovedNodes } from "@stash/doc";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ToolContext } from "../src/tools";
import { TOOL_HANDLERS as H } from "../src/tools";
import { callMcpTool, jsonRes, makeTestCtx, NOW, parseUntrusted } from "./helpers";

const ME = "agent:chat";
type Sent = { path: string; method: string; headers: Headers; body: any };
function recordingCtx(doc: Y.Doc, answer: (s: Sent) => Response | Promise<Response>, opts: Parameters<typeof makeTestCtx>[0] = {}) {
  const sent: Sent[] = [];
  const api: ToolContext["api"] = async (path, init) => {
    const s = { path, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null };
    sent.push(s);
    return answer(s);
  };
  return { ctx: makeTestCtx({ canvas: doc, api, ...opts }).ctx, sent };
}
const recorded = (s: Sent) => jsonRes(200, { ok: true, recorded: true, runId: s.headers.get("x-stash-agent-run"), canvasId: s.body.record.canvasId, pending: 1 });
const mine = (doc: Y.Doc, itemId: string, x = 0) => agentPlaceItem(doc, { itemId, itemKind: "image", x, y: 0 }, ME);

describe("remove_nodes records its undo", () => {
  it("posts the removal inverse to the run's undo list and reports it", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), human = placeItem(doc, { itemId: "h", itemKind: "image", x: 600, y: 0 }, LOCAL);
    const { ctx, sent } = recordingCtx(doc, recorded);
    const out = await H.remove_nodes(ctx, { nodeIds: [a, human] }) as Record<string, unknown>;
    expect(out).toMatchObject({ removed: [a], refused: [human], undoRecorded: true });
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([human]);
    expect(ctx.budget.removals).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe("/agent/undo");
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.headers.get("x-stash-agent-run")).toBe(ctx.config.runId);
    expect(sent[0]!.body).toEqual({
      record: {
        action: "remove_nodes",
        canvasId: "main",
        label: "Removed 1 node",
        inverse: expect.objectContaining({ kind: "canvas-node-removal", version: 1, removed: [a], cascaded: [] }),
      },
    });
  });

  it("puts everything back and errors when the record is refused or cannot be sent", async () => {
    const refusals: Array<[string, () => Response | Promise<Response>, RegExp]> = [
      ["bad body", () => jsonRes(400, { ok: false, recorded: false, error: "invalid canvas removal: nodes" }), /invalid canvas removal: nodes; HTTP 400/],
      ["wrong canvas", () => jsonRes(403, { ok: false, recorded: false, error: "Agent run is not on this canvas" }), /not on this canvas; HTTP 403/],
      ["run gone", () => jsonRes(404, { ok: false, recorded: false, error: "Agent run is not live" }), /not live; HTTP 404/],
      ["full", () => jsonRes(409, { ok: false, recorded: false, error: "the run holds too many changes to record another" }), /too many changes to record another; HTTP 409/],
      ["too large", () => jsonRes(413, { ok: false, error: "the body is over 1048576 bytes" }), /over 1048576 bytes; HTTP 413/],
      ["not recorded", () => jsonRes(200, { ok: true }), /the undo record was refused; HTTP 200/],
      ["offline", () => { throw new Error("ECONNREFUSED"); }, /not reachable/],
    ];
    for (const [, answer, why] of refusals) {
      const doc = createCanvasDoc();
      const a = mine(doc, "a"), b = mine(doc, "b", 400);
      const sid = agentCreateSection(doc, { name: "Pair", nodeIds: [a, b] }, ME);
      const before = { nodes: listItemNodes(doc), groups: listGroups(doc) };
      const { ctx } = recordingCtx(doc, answer);
      const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [sid, a] });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/^nothing was removed: the removal could not be recorded for undo \(/);
      expect(res.text).toMatch(why);
      expect(listItemNodes(doc)).toEqual(before.nodes);
      expect(listGroups(doc)).toEqual(before.groups);
      expect(groupMemberIds(doc, sid).sort()).toEqual([a, b].sort());
      expect(ctx.budget.removals).toBe(0);
    }
  });

  it("keeps the removal, counts it and says so when a peer edit makes putting it back impossible", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), b = mine(doc, "b", 400);
    const sid = agentCreateSection(doc, { name: "Pair", nodeIds: [a, b] }, ME);
    // While the record is in flight a person deletes b, which the group removal had left loose.
    const { ctx } = recordingCtx(doc, () => { remove(doc, [b], LOCAL); return jsonRes(404, { ok: false, recorded: false, error: "Agent run is not live" }); });
    const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [sid, a] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^the nodes were removed but could not be recorded for undo \(Agent run is not live; HTTP 404\), and putting them back was refused: member-missing /);
    expect(listItemNodes(doc)).toEqual([]);
    expect(listGroups(doc)).toEqual([]);
    expect(ctx.budget.removals).toBe(2);
  });

  it("reserves the removal budget before it waits on the record and gives it back only after a confirmed rollback", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), b = mine(doc, "b", 400);
    let release!: (r: Response) => void;
    const held = new Promise<Response>((r) => { release = r; });
    const { ctx, sent } = recordingCtx(doc, (s) => (s.body.record.inverse.removed.includes(a) ? held : recorded(s)), { maxRemovals: 1 });

    // A removes one node and waits on its record; B starts meanwhile and finds the budget already taken
    const first = H.remove_nodes(ctx, { nodeIds: [a] });
    expect(ctx.budget.removals).toBe(1);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await expect(H.remove_nodes(ctx, { nodeIds: [b] })).rejects.toThrow("this run may remove at most 1 nodes (0 left)");
    expect(sent).toHaveLength(1);
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([b]);

    // A's record is refused: A is put back, sync confirms, and only then is the budget given back
    release(jsonRes(409, { ok: false, recorded: false, error: "the run holds too many changes to record another" }));
    await expect(first).rejects.toThrow(/^nothing was removed: the removal could not be recorded for undo/);
    expect(ctx.budget.removals).toBe(0);
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([a, b].sort());
    expect(await H.remove_nodes(ctx, { nodeIds: [b] })).toMatchObject({ removed: [b], undoRecorded: true });
    expect(ctx.budget.removals).toBe(1);

    // when A's record is accepted the reservation simply stands
    const doc2 = createCanvasDoc();
    const c = mine(doc2, "c"), e = mine(doc2, "e", 400);
    let ok!: () => void;
    const gate = new Promise<void>((r) => { ok = r; });
    const two = recordingCtx(doc2, async (s) => { if (s.body.record.inverse.removed.includes(c)) await gate; return recorded(s); }, { maxRemovals: 1 });
    const pending = H.remove_nodes(two.ctx, { nodeIds: [c] });
    await expect(H.remove_nodes(two.ctx, { nodeIds: [e] })).rejects.toThrow("(0 left)");
    ok();
    expect(await pending).toMatchObject({ removed: [c], undoRecorded: true });
    expect(two.ctx.budget.removals).toBe(1);
  });

  it("runs a group removal that overlaps a member's pending removal after it, and refuses both in submission order", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), b = mine(doc, "b", 400);
    const sid = agentCreateSection(doc, { name: "Pair", nodeIds: [a, b] }, ME);
    let release!: (r: Response) => void;
    const held = new Promise<Response>((r) => { release = r; });
    const refuse = () => jsonRes(409, { ok: false, recorded: false, error: "the run holds too many changes to record another" });
    const { ctx, sent } = recordingCtx(doc, (s) => (s.body.record.inverse.removed.includes(a) ? held : refuse()), { maxRemovals: 2 });

    const first = H.remove_nodes(ctx, { nodeIds: [a] }); // A: one member, its record held
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const second = H.remove_nodes(ctx, { nodeIds: [sid] }); // S: the group, while A is still pending
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1); // S waits: nothing of it is removed or sent yet
    expect(listGroups(doc).map((g) => g.id)).toEqual([sid]);

    release(refuse());
    await expect(first).rejects.toThrow(/^nothing was removed: /);
    await expect(second).rejects.toThrow(/^nothing was removed: /);
    expect(sent.map((s) => s.body.record.inverse.removed)).toEqual([[a], [sid]]);
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([a, b].sort());
    expect(groupMemberIds(doc, sid).sort()).toEqual([a, b].sort());
    expect(ctx.budget.removals).toBe(0);
  });

  it("records an accepted member removal before the overlapping group removal, so undoing newest first restores both", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), b = mine(doc, "b", 400);
    const sid = agentCreateSection(doc, { name: "Pair", nodeIds: [a, b] }, ME);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { ctx, sent } = recordingCtx(doc, async (s) => { if (s.body.record.inverse.removed.includes(a)) await gate; return recorded(s); }, { maxRemovals: 2 });

    const first = H.remove_nodes(ctx, { nodeIds: [a] });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const second = H.remove_nodes(ctx, { nodeIds: [sid] });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toHaveLength(1);
    release();
    expect(await first).toMatchObject({ removed: [a], undoRecorded: true });
    expect(await second).toMatchObject({ removed: [sid], undoRecorded: true });
    expect(ctx.budget.removals).toBe(2);
    expect(sent.map((s) => s.body.record.inverse.removed)).toEqual([[a], [sid]]); // receipts in submission order
    expect(listGroups(doc)).toEqual([]);

    // undo runs newest first: the group comes back, then its member goes back into it
    const [ofA, ofS] = sent.map((s) => s.body.record.inverse);
    const wrongOrder = createCanvasDoc();
    Y.applyUpdate(wrongOrder, Y.encodeStateAsUpdate(doc));
    expect(restoreRemovedNodes(wrongOrder, ofA, ME).status).toBe("refused"); // A needs its group back first
    expect(restoreRemovedNodes(doc, ofS, ME).status).toBe("restored");
    expect(restoreRemovedNodes(doc, ofA, ME).status).toBe("restored");
    expect(listGroups(doc).map((g) => g.id)).toEqual([sid]);
    expect(groupMemberIds(doc, sid).sort()).toEqual([a, b].sort());
  });

  it("does not claim nothing was removed when the sync server has not confirmed the put-back", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a");
    const { ctx } = recordingCtx(doc, () => jsonRes(404, { ok: false, recorded: false, error: "Agent run is not live" }), {
      flush: async () => { throw new Error("the sync server did not confirm the write"); },
    });
    const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [a] });
    expect(res.isError).toBe(true);
    expect(res.text).toBe("the removal could not be recorded for undo (Agent run is not live; HTTP 404); the nodes were put back here but the sync server has not confirmed it (the sync server did not confirm the write), so check the canvas before you remove them again");
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([a]);
    expect(ctx.budget.removals).toBe(1); // not given back: the rollback is unconfirmed
  });

  it("counts and restores a group that holds a part as the group alone: its part member is let go, not deleted", async () => {
    for (const accept of [false, true]) {
      const doc = createCanvasDoc();
      const part = agentPlaceItem(doc, { itemId: "p", itemKind: "image", part: "palette", x: 0, y: 0 }, ME);
      const sid = agentCreateSection(doc, { name: "Swatches", nodeIds: [part] }, ME);
      const { ctx } = recordingCtx(doc, (s) => (accept ? recorded(s) : jsonRes(409, { ok: false, recorded: false, error: "full" })));
      const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [sid] });
      expect(listItemNodes(doc).map((n) => n.id)).toEqual([part]);
      if (accept) {
        expect(JSON.parse(res.text)).toMatchObject({ removed: [sid], cascaded: [], undoRecorded: true });
        expect(ctx.budget.removals).toBe(1);
        expect(listGroups(doc)).toEqual([]);
      } else {
        expect(res.text).toMatch(/^nothing was removed/);
        expect(ctx.budget.removals).toBe(0);
        expect(groupMemberIds(doc, sid)).toEqual([part]);
      }
    }
  });

  it("records nothing when nothing was removed, and a paired outside agent keeps its inverse in the result only", async () => {
    const doc = createCanvasDoc();
    const human = placeItem(doc, { itemId: "h", itemKind: "image", x: 0, y: 0 }, LOCAL);
    const { ctx, sent } = recordingCtx(doc, recorded);
    expect(await H.remove_nodes(ctx, { nodeIds: [human] })).toMatchObject({ removed: [], refused: [human] });
    expect(sent).toHaveLength(0);

    const theirs = mine(doc, "o");
    const outside = recordingCtx(doc, recorded, { outsideAgent: true });
    const out = await H.remove_nodes(outside.ctx, { nodeIds: [theirs] }) as Record<string, unknown>;
    expect(out).toMatchObject({ removed: [theirs], snapshotIds: [theirs] });
    expect(out.undoRecorded).toBeUndefined();
    expect(outside.sent).toHaveLength(0);
  });
});

describe("undo_run refusals", () => {
  it("surfaces conflicts, failed checks, unreachable canvases and repeat undos as MCP errors", async () => {
    let reply: [number, unknown] = [200, { ok: true, undone: true, summary: "Undid: Removed 1 canvas node", restored: [] }];
    const { ctx } = makeTestCtx({
      routes: {
        "POST /agent/undo": () => reply,
        "GET /agent/undo": () => [200, { receipts: [{ id: "rec_1", runId: "r_target", scope: "canvas:main", summary: "x", createdAt: NOW, undoneAt: null, changes: [] }] }],
      },
    });
    expect(parseUntrusted((await callMcpTool(ctx, "undo_run", { receiptId: "rec_1" })).text)).toMatchObject({ ok: true, undone: true });
    expect(parseUntrusted((await callMcpTool(ctx, "undo_run", { runId: "r_target" })).text)).toMatchObject({ undone: true, receiptId: "rec_1", runId: "r_target" });

    const cases: Array<[[number, unknown], RegExp]> = [
      [[409, { ok: false, undone: false, error: "1 conflict", conflicts: [{ entity: "canvas_node", id: "n1", code: "occupied", message: "node-exists: n1 \"Title\"" }], summary: "Could not undo" }],
        /^undo_run did not undo receipt rec_1: 1 conflict; conflicts: occupied canvas_node n1$/],
      [[422, { ok: false, undone: false, error: "the board is gone", conflicts: [] }], /: the board is gone$/],
      [[503, { ok: false, undone: false, error: "the canvas is unreachable", conflicts: [{ entity: "change", id: "main", code: "unsupported" }] }], /unreachable; conflicts: unsupported change main$/],
      [[200, { ok: false, undone: false, alreadyUndone: true, summary: "Receipt rec_1 was already undone", restored: [] }], /: Receipt rec_1 was already undone \(already undone\)$/],
      [[404, { error: "unknown receipt" }], /: unknown receipt$/],
    ];
    for (const [r, want] of cases) {
      reply = r;
      const res = await callMcpTool(ctx, "undo_run", { receiptId: "rec_1" });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(want);
      expect(res.text).not.toContain("Title");
    }
    reply = [409, { ok: false, undone: false, error: "1 conflict", conflicts: [] }];
    expect((await callMcpTool(ctx, "undo_run", { runId: "r_target" })).text).toMatch(/did not undo receipt rec_1: 1 conflict/);
  });
});
