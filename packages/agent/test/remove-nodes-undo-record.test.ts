import { agentCreateSection, agentPlaceItem, createCanvasDoc, groupMemberIds, listGroups, listItemNodes, LOCAL, nodeRemovalInverseProblem, placeItem, remove, restoreRemovedNodes, setGroup } from "@stash/doc";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ToolContext } from "../src/tools";
import { TOOL_HANDLERS as H } from "../src/tools";
import { callMcpTool, jsonRes, makeTestCtx, NOW, parseUntrusted } from "./helpers";

const ME = "agent:chat";
type Sent = { path: string; method: string; headers: Headers; body: any };
/** The library a removal's undo is checked against (GET /items/<id>): an item, or null for one that is not there. */
type Library = (id: string) => Record<string, unknown> | null;
const imageItem = (id: string) => ({ id, kind: "image", title: `Item ${id}`, summary: "", tags: [], cover: null, provenance: { origin: "user", source: "upload" }, updatedAt: NOW });
/** Library reads are answered by `library` and listed in `reads`; every other call is answered by `answer` and listed in `sent`. */
function recordingCtx(doc: Y.Doc, answer: (s: Sent) => Response | Promise<Response>, opts: Parameters<typeof makeTestCtx>[0] = {}, library: Library = imageItem) {
  const sent: Sent[] = [], reads: string[] = [];
  const api: ToolContext["api"] = async (path, init) => {
    const s = { path, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null };
    const read = s.method === "GET" ? /^\/items\/([^/?]+)$/.exec(path) : null;
    if (read) {
      const id = decodeURIComponent(read[1]!), item = library(id);
      reads.push(id);
      return item ? jsonRes(200, { item }) : jsonRes(404, { error: "unknown item" });
    }
    sent.push(s);
    return answer(s);
  };
  return { ctx: makeTestCtx({ canvas: doc, api, ...opts }).ctx, sent, reads };
}
const recorded = (s: Sent) => jsonRes(200, { ok: true, recorded: true, runId: s.headers.get("x-stash-agent-run"), canvasId: s.body.record.canvasId, pending: 1 });
const clientsOf = (doc: Y.Doc) => Y.decodeStateVector(Y.encodeStateVector(doc));
const mine = (doc: Y.Doc, itemId: string, x = 0) => agentPlaceItem(doc, { itemId, itemKind: "image", x, y: 0 }, ME);

describe("remove_nodes records its undo", () => {
  it("posts the removal inverse to the run's undo list and reports it", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), human = placeItem(doc, { itemId: "h", itemKind: "image", x: 600, y: 0 }, LOCAL);
    const writersBefore = clientsOf(doc);
    const { ctx, sent, reads } = recordingCtx(doc, recorded);
    const out = await H.remove_nodes(ctx, { nodeIds: [a, human] }) as Record<string, unknown>;
    expect(out).toMatchObject({ removed: [a], refused: [human], undoRecorded: true });
    expect(reads).toEqual(["a"]); // the undo was checked against the library item of the node it removes, and only that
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
        clocks: expect.any(Object),
      },
    });
    // the removal was written under a client id of its own, and the record carries the clock that write reached
    const clocks = sent[0]!.body.record.clocks as Record<string, number>;
    expect(Object.keys(clocks)).toHaveLength(1);
    const [writer, clock] = Object.entries(clocks)[0]!;
    expect(writer).toMatch(/^\d+$/);
    expect(Number(writer)).not.toBe(doc.clientID);
    expect(writersBefore.has(Number(writer))).toBe(false);
    expect(clock).toBeGreaterThanOrEqual(1);
    expect(clientsOf(doc).get(Number(writer))).toBe(clock); // the canvas holds exactly what the record says it wrote
  });

  it("never lets a record become undoable when a person deletes the node before its answer, even if the cancel is lost", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a");
    // the route commits the record, then the person deletes the node before the agent hears 200
    const { ctx, sent } = recordingCtx(doc, (s) => {
      if (s.body.cancel) return jsonRes(200, { cancelled: true });
      if (s.body.record.inverse.removed.includes(a)) remove(doc, [a], LOCAL);
      return jsonRes(200, { ok: true, recorded: true, runId: s.headers.get("x-stash-agent-run"), canvasId: "main", changeId: 7, pending: 1 });
    });
    const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [a] });
    expect(res.isError).toBe(true);
    expect(res.text).toBe("nothing was removed: these nodes changed on the canvas while the removal was being recorded, so they were left as they are; look at them again before you remove them");
    expect(ctx.budget.removals).toBe(0);
    expect(listItemNodes(doc)).toEqual([]); // the person's deletion stands
    // the prepared record is taken back, best effort, by the id the route gave it
    expect(sent.map((s) => Object.keys(s.body)[0])).toEqual(["record", "cancel"]);
    expect(sent[1]!.body).toEqual({ cancel: { canvasId: "main", changeId: 7 } });
    expect(sent[1]!.headers.get("x-stash-agent-run")).toBe(ctx.config.runId);
    // if that cancel is lost the record stays, but nothing ever writes under its client id, so the canvas never
    // holds its clocks and the undo route restores nothing from it, even after the agent writes again
    const phantom = sent[0]!.body.record.clocks as Record<string, number>;
    const held = () => Object.entries(phantom).every(([id, n]) => (clientsOf(doc).get(Number(id)) ?? 0) >= n);
    expect(held()).toBe(false);
    const b = mine(doc, "b");
    expect(await H.remove_nodes(ctx, { nodeIds: [b] })).toMatchObject({ removed: [b], undoRecorded: true });
    expect(held()).toBe(false);
    expect(Object.keys(sent[2]!.body.record.clocks)).not.toEqual(Object.keys(phantom));
  });

  it("cancels a record only by an id the undo route can give, a whole number from 1", async () => {
    for (const [changeId, cancel] of [[0, null], [-1, null], [1.5, null], ["3", null], [1, 1]] as const) {
      const doc = createCanvasDoc();
      const a = mine(doc, "a");
      const { ctx, sent } = recordingCtx(doc, (s) => {
        if (s.body.cancel) return jsonRes(200, { cancelled: true });
        remove(doc, [a], LOCAL);
        return jsonRes(200, { ok: true, recorded: true, runId: s.headers.get("x-stash-agent-run"), canvasId: "main", changeId, pending: 1 });
      });
      expect((await callMcpTool(ctx, "remove_nodes", { nodeIds: [a] })).isError).toBe(true);
      expect(sent.map((s) => s.body.cancel ?? null), `changeId ${JSON.stringify(changeId)}`).toEqual(cancel === null ? [null] : [null, { canvasId: "main", changeId: cancel }]);
    }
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
      const before = { nodes: listItemNodes(doc), groups: listGroups(doc), state: Y.encodeStateVector(doc) };
      let flushes = 0, whenAsked: unknown = null;
      const { ctx } = recordingCtx(doc, () => { whenAsked = Y.encodeStateVector(doc); return answer(); }, { flush: async () => { flushes++; } });
      const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [sid, a] });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/^nothing was removed: the removal could not be recorded for undo \(/);
      expect(res.text).toMatch(why);
      expect(whenAsked).toEqual(before.state); // the record is asked for before the canvas changes
      expect(Y.encodeStateVector(doc)).toEqual(before.state); // and a refusal leaves no write behind, so nothing to put back
      expect(flushes).toBe(0);
      expect(listItemNodes(doc)).toEqual(before.nodes);
      expect(listGroups(doc)).toEqual(before.groups);
      expect(groupMemberIds(doc, sid).sort()).toEqual([a, b].sort());
      expect(ctx.budget.removals).toBe(0);
    }
  });

  it("a peer edit while the record is in flight never leaves a removal without its record", async () => {
    for (const accept of [false, true]) {
      const doc = createCanvasDoc();
      const a = mine(doc, "a"), b = mine(doc, "b", 400);
      const sid = agentCreateSection(doc, { name: "Pair", nodeIds: [a, b] }, ME);
      // While the record is in flight a person deletes b, the member the group removal would let go.
      const { ctx, sent } = recordingCtx(doc, (s) => {
        remove(doc, [b], LOCAL);
        return accept ? recorded(s) : jsonRes(404, { ok: false, recorded: false, error: "Agent run is not live" });
      });
      const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [sid, a] });
      expect(res.isError).toBe(true);
      expect(res.text).toBe(accept
        ? "nothing was removed: these nodes changed on the canvas while the removal was being recorded, so they were left as they are; look at them again before you remove them"
        : "nothing was removed: the removal could not be recorded for undo (Agent run is not live; HTTP 404)");
      expect(sent).toHaveLength(1);
      // the agent removed nothing: only the person's deletion happened
      expect(listItemNodes(doc).map((n) => n.id)).toEqual([a]);
      expect(listGroups(doc).map((g) => g.id)).toEqual([sid]);
      expect(groupMemberIds(doc, sid)).toEqual([a]);
      expect(ctx.budget.removals).toBe(0);
    }
  });

  it("posts a whole record for a group removal: its member list and digest, valid after a JSON round trip", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), b = mine(doc, "b", 400);
    const sid = agentCreateSection(doc, { name: "Pair", nodeIds: [a, b] }, ME);
    const { ctx, sent } = recordingCtx(doc, recorded);
    expect(await H.remove_nodes(ctx, { nodeIds: [sid] })).toMatchObject({ removed: [sid], undoRecorded: true });
    const posted = JSON.parse(JSON.stringify(sent[0]!.body.record.inverse));
    expect(posted.groups).toEqual([{ id: sid, members: [a, b].sort() }]);
    expect(posted.sum).toMatch(/^[0-9a-f]{14}$/);
    expect(nodeRemovalInverseProblem(posted)).toBeNull();
    expect(nodeRemovalInverseProblem({ ...posted, unparented: posted.unparented.filter((u: { id: string }) => u.id !== b) })).toMatch(new RegExp(`member ${b} of group ${sid} has no unparented entry`));
  });

  it("leaves the group whole when a peer put a node in it while the record was in flight, refused or accepted", async () => {
    for (const accept of [false, true]) {
      const doc = createCanvasDoc();
      const a = mine(doc, "a"), b = mine(doc, "b", 400), c = mine(doc, "c", 5000);
      const sid = agentCreateSection(doc, { name: "Pair", nodeIds: [a, b] }, ME);
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      const seen = Y.encodeStateVector(doc);
      setGroup(peer, [c], sid, LOCAL);
      const { ctx, sent } = recordingCtx(doc, (s) => {
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, seen));
        return accept ? recorded(s) : jsonRes(404, { ok: false, recorded: false, error: "Agent run is not live" });
      });
      const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [sid] });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(accept ? /^nothing was removed: these nodes changed on the canvas while the removal was being recorded/ : /^nothing was removed: the removal could not be recorded for undo \(Agent run is not live; HTTP 404\)$/);
      // the recorded group was a and b; the canvas keeps the group with the peer's c, untouched by the agent
      expect(sent[0]!.body.record.inverse.groups).toEqual([{ id: sid, members: [a, b].sort() }]);
      expect(listGroups(doc).map((g) => g.id)).toEqual([sid]);
      expect(groupMemberIds(doc, sid).sort()).toEqual([a, b, c].sort());
      expect(ctx.budget.removals).toBe(0);
    }
  });

  it("reserves the removal budget before it waits on the record and gives it back when the record is refused", async () => {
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
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([a, b].sort()); // nothing is removed before its record is accepted

    // A's record is refused: nothing of A was removed, and the budget is given back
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

  it("does not claim success, or nothing removed, when a recorded removal is not confirmed by the sync server", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a");
    const { ctx, sent } = recordingCtx(doc, recorded, {
      flush: async () => { throw new Error("the sync server did not confirm the write"); },
    });
    const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [a] });
    expect(res.isError).toBe(true);
    expect(res.text).toBe("the removal was sent and recorded for undo, but the sync server has neither confirmed nor refused it (the sync server did not confirm the write), so it may not be on the canvas; look at the canvas before you remove anything else. Until the canvas shows whether it applied, it counts against this run's removals");
    expect(sent).toHaveLength(1);
    expect(listItemNodes(doc)).toEqual([]);
    expect(ctx.budget.removals).toBe(1); // sent and recorded, its outcome unknown: the charge stands until the canvas settles it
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

describe("remove_nodes refuses what its undo could not restore, before it removes anything", () => {
  const under = (doc: Y.Doc, itemId: string, parentId: string, part: string | null = null) =>
    agentPlaceItem(doc, { itemId, itemKind: "image", part, parentId, x: 40, y: 40, ...(part ? {} : { parts: ["palette"] }) }, ME);

  it.each([
    ["the record is refused", () => jsonRes(409, { ok: false, recorded: false, error: "the run holds too many changes to record another" })],
    ["the record is accepted", recorded],
  ])("refuses as an error, with nothing changed, recorded or charged, removing a card that holds another item: %s", async (_case, answer) => {
    for (const nested of [false, true]) {
      const doc = createCanvasDoc();
      const a = mine(doc, "a"), b = under(doc, "b", a), part = nested ? under(doc, "b", b, "palette") : null;
      const before = Y.encodeStateVector(doc), nodes = listItemNodes(doc);
      const { ctx, sent } = recordingCtx(doc, answer);
      const res = await callMcpTool(ctx, "remove_nodes", { nodeIds: [a] });
      expect(res.isError).toBe(true);
      expect(res.text).toBe(`nothing was removed: ${a} holds ${b}; a node inside one of these is not removed with it, so add it to nodeIds to remove them together`);
      expect(sent).toHaveLength(0);
      expect(ctx.budget.removals).toBe(0);
      expect(Y.encodeStateVector(doc)).toEqual(before);
      expect(listItemNodes(doc)).toEqual(nodes);
      if (part) expect(listItemNodes(doc).find((n) => n.id === part)?.parentId).toBe(b);
    }
  });

  it("removes the card and the item on it together, and that record restores both", async () => {
    const doc = createCanvasDoc();
    const a = mine(doc, "a"), b = under(doc, "b", a), part = under(doc, "b", b, "palette");
    const nodes = listItemNodes(doc);
    const { ctx, sent } = recordingCtx(doc, recorded);
    expect(await H.remove_nodes(ctx, { nodeIds: [a, b] })).toMatchObject({ undoRecorded: true });
    expect(listItemNodes(doc)).toEqual([]);
    const inverse = JSON.parse(JSON.stringify(sent[0]!.body.record.inverse));
    expect(restoreRemovedNodes(doc, inverse, LOCAL).status).toBe("restored");
    expect(listItemNodes(doc).map((n) => [n.id, n.parentId ?? null]).sort()).toEqual(nodes.map((n) => [n.id, n.parentId ?? null]).sort());
    expect(listItemNodes(doc).find((n) => n.id === part)?.parentId).toBe(b);
  });
});

describe("placements wait for a pending removal on the same canvas", () => {
  const savedItem = {
    id: "web_1", kind: "image", title: "Poster", summary: "", tags: [],
    cover: { media: { root: "store", path: "u/web_1.png" }, width: 800, height: 600 },
    payload: { media: { root: "store", path: "u/web_1.png" }, width: 800, height: 600 },
    provenance: { origin: "user", source: "web" }, updatedAt: NOW,
  };
  const libraryItem = { ...savedItem, id: "i1", provenance: { origin: "user", source: "upload" } };
  /** A canvas whose undo record is held until the test answers it; saves and item reads answer at once. */
  function heldRecord(doc: Y.Doc) {
    let answer!: (r: Response) => void;
    const held = new Promise<Response>((r) => { answer = r; });
    const { ctx, sent } = recordingCtx(doc, (s) => {
      if (s.path === "/agent/research") return jsonRes(200, { item: savedItem, deduplicated: true });
      if (s.path === "/agent/undo") return held;
      return jsonRes(404, { error: "not found" });
    }, {}, (id) => (id === "i1" ? libraryItem : id === "web_1" ? savedItem : null));
    return { ctx, sent, answer };
  }
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const refuse = () => jsonRes(409, { ok: false, recorded: false, error: "the run holds too many changes to record another" });
  const accept = () => jsonRes(200, { ok: true, recorded: true, runId: "r", canvasId: "main", pending: 1 });

  it.each([["refused", false], ["accepted", true]])("a repeat save_web_asset picks its card slot only after the removal is %s", async (_case, accepted) => {
    const doc = createCanvasDoc();
    const { ctx, answer } = heldRecord(doc);
    const input = { url: "https://example.com/poster.png", placeOnCanvas: true };
    const first = parseUntrusted(await H.save_web_asset(ctx, input)).placed.nodeId as string;

    const removal = callMcpTool(ctx, "remove_nodes", { nodeIds: [first] });
    await settle();
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([first]); // its record is in flight, so the card is still there
    let settled = false;
    const resave = H.save_web_asset(ctx, input).finally(() => { settled = true; });
    await settle();
    // the repeat save waits rather than read a slot the pending removal is about to change
    expect(settled).toBe(false);
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([first]);

    answer(accepted ? accept() : refuse());
    expect((await removal).isError).toBe(!accepted);
    const placed = parseUntrusted(await resave).placed;
    if (accepted) {
      // the removal stands: one replacement in the next slot, and every retry finds it
      expect(placed.alreadyPlaced).toBeUndefined();
      expect(placed.nodeId).not.toBe(first);
    } else {
      // nothing was removed: the repeat finds the original card and adds nothing
      expect(placed).toEqual({ canvasId: "main", nodeId: first, alreadyPlaced: true });
    }
    expect(listItemNodes(doc).map((n) => n.id)).toEqual([placed.nodeId]);
    expect(parseUntrusted(await H.save_web_asset(ctx, input)).placed).toEqual({ canvasId: "main", nodeId: placed.nodeId, alreadyPlaced: true });
    expect(listItemNodes(doc)).toHaveLength(1);
  });

  it.each([["refused", false], ["accepted", true]])("a repeat place_assets reads its slots only after the removal is %s", async (_case, accepted) => {
    const doc = createCanvasDoc();
    const { ctx, answer } = heldRecord(doc);
    const input = { operationId: "op-wait-0001", items: [{ itemId: "i1" }] };
    const first = (await H.place_assets(ctx, input) as { nodeIds: string[] }).nodeIds[0]!;

    const removal = callMcpTool(ctx, "remove_nodes", { nodeIds: [first] });
    await settle();
    let settled = false;
    const repeat = callMcpTool(ctx, "place_assets", input).finally(() => { settled = true; });
    await settle();
    expect(settled).toBe(false); // waits for the pending removal
    answer(accepted ? accept() : refuse());
    expect((await removal).isError).toBe(!accepted);
    const res = await repeat;
    if (accepted) {
      // a deletion the run recorded stays: the slot is not refilled
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/was deleted from the canvas, so it is not placed again/);
      expect(listItemNodes(doc)).toEqual([]);
    } else {
      expect(res.isError).toBe(false);
      expect(JSON.parse(res.text)).toMatchObject({ outcomes: [{ status: "already_placed", nodeId: first }] });
      expect(listItemNodes(doc).map((n) => n.id)).toEqual([first]);
    }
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

  it("keys on the route's outcome: partial undos name their unconfirmed nodes and say whether undoing again finishes them", async () => {
    let reply: [number, unknown] = [200, {}];
    const { ctx } = makeTestCtx({
      routes: {
        "POST /agent/undo": () => reply,
        "GET /agent/undo": () => [200, { receipts: [{ id: "rec_2", runId: "r_target", scope: "canvas:main", summary: "x", createdAt: NOW, undoneAt: null, changes: [] }] }],
      },
    });
    const conflict = { entity: "canvas_node", id: "n1", code: "node-exists", message: "node-exists: n1 \"Title\"" };
    const detailOf = (text: string) => JSON.parse(text.slice(text.lastIndexOf(" {") + 1));
    const cases: Array<[[number, unknown], RegExp, Record<string, unknown>]> = [
      [[409, { ok: false, undone: false, outcome: "refused", error: "1 conflict", conflicts: [conflict] }],
        /^undo_run did not undo receipt rec_2: 1 conflict; conflicts: node-exists canvas_node n1\. Nothing was changed: a later edit is in the way\. \{/,
        { outcome: "refused", status: 409, retryable: false, pending: false, dataUndone: false }],
      [[409, { ok: false, undone: false, outcome: "refused-pending", pending: true, error: "a later edit is in the way", conflicts: [conflict], unconfirmedNodeIds: ["n1", "n2"] }],
        /^undo_run only partly undid receipt rec_2: a later edit is in the way; conflicts: node-exists canvas_node n1\. The data changes were undone, but a later edit blocks/,
        { outcome: "refused-pending", status: 409, retryable: false, pending: true, dataUndone: true, unconfirmedNodeIds: ["n1", "n2"] }],
      [[409, { ok: false, undone: false, outcome: "busy", retryable: true, error: "this receipt is being undone already" }],
        /^undo_run did not undo receipt rec_2: this receipt is being undone already\. Nothing was changed: this receipt is being undone already\. Try again shortly\./,
        { outcome: "busy", status: 409, retryable: true, pending: false, dataUndone: false }],
      [[409, { ok: false, undone: false, outcome: "refused", error: "1 conflict", conflicts: [{ entity: "item", id: "it_1", code: "dependents_added", message: "item it_1 has 2 saves by others; deleting it would remove them" }] }],
        /^undo_run did not undo receipt rec_2: 1 conflict; conflicts: dependents_added item it_1\. Nothing was changed: a later edit is in the way\. \{/,
        { outcome: "refused", status: 409, retryable: false, pending: false, dataUndone: false }],
      [[422, { ok: false, undone: false, outcome: "failed", errors: ["the board is gone"] }],
        /^undo_run did not undo receipt rec_2: the board is gone\. Nothing was changed\. \{/,
        { outcome: "failed", status: 422, retryable: false, pending: false, dataUndone: false }],
      [[503, { ok: false, undone: false, outcome: "unavailable", retryable: true, pending: false, error: "the canvas is unreachable" }],
        /: the canvas is unreachable\. Nothing was changed: the canvas could not be reached\. Try again later\./,
        { outcome: "unavailable", status: 503, retryable: true, pending: false, dataUndone: false }],
      [[503, { ok: false, undone: false, outcome: "pending", retryable: true, pending: true, error: "the canvas did not confirm the restore", unconfirmedNodeIds: ["n1", "bad id!", 7, "", "n3"] }],
        /^undo_run only partly undid receipt rec_2: the canvas did not confirm the restore\. The data changes were undone, but the canvas has not confirmed the restore of the nodes listed; undo the same receipt again to finish/,
        { outcome: "pending", status: 503, retryable: true, pending: true, dataUndone: true, unconfirmedNodeIds: ["n1", "bad id!", "n3"] }],
      // the route before outcome: a failure that says undone: true undid the data (PR 5's 503 partial), so it is named so
      [[503, { ok: false, undone: true, partial: true, canvasConfirmed: false, error: "The data changes were undone, but the canvas did not confirm the restore of its nodes.", conflicts: [{ entity: "change", id: "main", code: "unsupported", message: "canvas-unconfirmed: gone" }], unconfirmedNodeIds: ["n1", "n2"] }],
        /^undo_run only partly undid receipt rec_2: The data changes were undone, but the canvas did not confirm the restore of its nodes; conflicts: unsupported change main\. The data changes were undone, but the canvas has not confirmed the restore of the nodes listed; check the canvas for them, since undoing this receipt again will not restore them\. \{/,
        { outcome: null, status: 503, retryable: false, pending: false, dataUndone: true, unconfirmedNodeIds: ["n1", "n2"] }],
      [[503, { ok: false, undone: false, retryable: true, error: "The canvas did not confirm the restore, so the data changes were put back." }],
        /^undo_run did not undo receipt rec_2: The canvas did not confirm the restore, so the data changes were put back\. Undo the same receipt again later\. \{/,
        { outcome: null, status: 503, retryable: true, pending: false, dataUndone: false }],
      [[409, {
        ok: false,
        undone: false,
        outcome: "refused-pending",
        pending: true,
        retryable: false,
        error: "This undo's canvas restore was sent 4 times without a confirmation, "
          + "so it is not sent again: undoing again will not finish it.",
      }],
        /undoing this receipt again will not finish the canvas restore; check the canvas directly\. \{/,
        { outcome: "refused-pending", status: 409, retryable: false, pending: true, dataUndone: true }],
    ];
    for (const [r, text, detail] of cases) {
      reply = r;
      const res = await callMcpTool(ctx, "undo_run", { receiptId: "rec_2" });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(text);
      expect(detailOf(res.text)).toEqual({ receiptId: "rec_2", ...detail });
      expect(res.text).not.toContain("Title");
    }

    reply = [200, { ok: false, undone: false, outcome: "already-undone", alreadyUndone: true, summary: "Receipt rec_2 was already undone" }];
    expect((await callMcpTool(ctx, "undo_run", { receiptId: "rec_2" })).text).toBe("undo_run did not undo receipt rec_2: Receipt rec_2 was already undone (already undone)");

    // a pending receipt keeps undoneAt null, so undoing the run again finds it and finishes it
    reply = [503, { ok: false, undone: false, outcome: "pending", retryable: true, pending: true, error: "not confirmed", unconfirmedNodeIds: ["n1"] }];
    expect((await callMcpTool(ctx, "undo_run", { runId: "r_target" })).text).toMatch(/^undo_run only partly undid receipt rec_2: /);
    reply = [200, { ok: true, undone: true, outcome: "undone", summary: "Undid: x", restored: [], canvas: { canvasId: "main", restored: ["n1"], reparented: [], alreadyRestored: false } }];
    const finished = await callMcpTool(ctx, "undo_run", { runId: "r_target" });
    expect(finished.isError).toBe(false);
    expect(parseUntrusted(finished.text)).toMatchObject({ undone: true, outcome: "undone", receiptId: "rec_2", canvas: { restored: ["n1"] } });
  });
});
