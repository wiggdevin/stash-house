import { agentCreateSection, agentPlaceItem, createCanvasDoc, createFrame, createSection, get, groupMemberIds, listGroups, listItemNodes, LOCAL, remove, setGroup, setLocked, updateProblem } from "@stash/doc";
import { PlaceAssetsInputSchema, PlaceAssetsResultSchema, type PlaceAssetsInput, type PlaceAssetsResult } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { TOOL_HANDLERS as H } from "../src/tools";
import { callMcpTool, makeTestCtx, NOW, type RouteFn } from "./helpers";

const ME = "agent:chat";
const item = (id: string) => ({
  id,
  kind: "image",
  title: `Item ${id}`,
  summary: "Sample",
  tags: ["ui"],
  cover: { media: { root: "store", path: `u/${id}.png` }, width: 800, height: 600 },
  payload: { media: { root: "store", path: `u/${id}.png` }, width: 800, height: 600 },
  provenance: { origin: "user", source: "upload" },
  updatedAt: NOW,
  canvas: { parts: ["assets[0]"] },
});
const found = (id: string): RouteFn => () => [200, { item: item(id) }];
const itemRoutes = (...ids: string[]): Record<string, RouteFn> => Object.fromEntries(ids.map((id) => [`GET /items/${id}`, found(id)]));
const place = async (ctx: Parameters<typeof H.place_assets>[0], input: PlaceAssetsInput): Promise<PlaceAssetsResult> =>
  PlaceAssetsResultSchema.parse(await H.place_assets(ctx, input));
const boxOf = (doc: Y.Doc, map: "artboards" | "sections", id: string) => {
  const n = get<{ left: number; top: number; width: number; height: number }>(doc, map, id)!;
  return { l: n.left - n.width / 2, r: n.left + n.width / 2, t: n.top - n.height / 2, b: n.top + n.height / 2 };
};
const inside = (doc: Y.Doc, nodeId: string, sectionId: string) => {
  const n = boxOf(doc, "artboards", nodeId), s = boxOf(doc, "sections", sectionId);
  return n.l >= s.l && n.r <= s.r && n.t >= s.t && n.b <= s.b;
};

describe("place_assets per-item outcomes", () => {
  it("reports one typed outcome per item in order and places the rest when some fail", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: {
        ...itemRoutes("i1", "i2", "i3", "i4"),
        "GET /items/gone": () => [404, { error: "unknown item" }],
        "GET /items/flaky": () => [503, { error: "library is busy" }],
      },
    });
    const input: PlaceAssetsInput = {
      operationId: "op-place-0001",
      items: [
        { itemId: "i1" },
        { itemId: "gone" },
        { itemId: "flaky" },
        { itemId: "i2", part: "assets[9]" },
        { itemId: "i3", parentId: "nope" },
        { itemId: "i4" },
      ],
      sectionName: "Moodboard",
    };
    const res = await place(ctx, input);

    expect(res.outcomes.map((o) => o.status)).toEqual(["placed", "failed", "failed", "failed", "failed", "placed"]);
    expect(res.outcomes.map((o) => o.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(res.outcomes.map((o) => (o.status === "failed" ? [o.code, o.retryable] : null))).toEqual([
      null, ["item_not_found", false], ["item_unavailable", true], ["part_not_found", false], ["parent_not_found", false], null,
    ]);
    expect(res.counts).toEqual({ requested: 6, placed: 2, alreadyPlaced: 0, failed: 4 });
    expect(res.operationId).toBe("op-place-0001");
    expect(res.placed.map((p) => p.itemId)).toEqual(["i1", "i4"]);
    expect(res.nodeIds).toEqual(res.placed.map((p) => p.nodeId));
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([...res.nodeIds].sort());
    expect(listItemNodes(doc).every((n) => n.createdBy === ME)).toBe(true);

    expect(res.sectionId).toBeTruthy();
    expect(groupMemberIds(doc, res.sectionId!).sort()).toEqual([...res.nodeIds].sort());

    // the retry input carries only the retryable failure, on the same slot, and the operation's sectionName, which
    // maps to the same group
    const retry = PlaceAssetsInputSchema.parse(res.retry);
    expect(retry.operationId).toBe("op-place-0001");
    expect(retry.sectionName).toBe("Moodboard");
    expect(retry.items).toEqual([{ itemId: "flaky", key: expect.stringMatching(/^d[0-9a-f]{32}$/) }]);
  });

  it("retrying the failed subset places only what was missing, into the same section, and a full repeat writes nothing", async () => {
    const doc = createCanvasDoc();
    let busy = true;
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: {
        ...itemRoutes("i1", "i2"),
        "GET /items/flaky": () => (busy ? [503, { error: "library is busy" }] : [200, { item: item("flaky") }]),
      },
    });
    const input: PlaceAssetsInput = { operationId: "op-place-0002", items: [{ itemId: "i1" }, { itemId: "flaky" }, { itemId: "i2" }], sectionName: "Refs" };
    const first = await place(ctx, input);
    expect(first.counts).toMatchObject({ placed: 2, failed: 1 });
    const sectionId = first.sectionId!;

    // the retry passes the MCP input schema unchanged
    busy = false;
    const viaMcp = await callMcpTool(ctx, "place_assets", first.retry as Record<string, unknown>);
    expect(viaMcp.isError).toBe(false);
    const second = PlaceAssetsResultSchema.parse(JSON.parse(viaMcp.text));
    expect(second.outcomes).toEqual([expect.objectContaining({ status: "placed", itemId: "flaky" })]);
    expect(second.sectionId).toBe(sectionId); // the retry's sectionName maps to the same group
    expect(listItemNodes(doc)).toHaveLength(3);
    expect(listGroups(doc)).toHaveLength(1);
    expect(groupMemberIds(doc, sectionId)).toHaveLength(3);
    expect(inside(doc, second.nodeIds[0]!, sectionId)).toBe(true);
    expect(second.retry).toBeUndefined();

    // sending the original call again: everything is already there, nothing is written
    const before = Y.encodeStateVector(doc);
    const again = await place(ctx, input);
    expect(again.outcomes.map((o) => o.status)).toEqual(["already_placed", "already_placed", "already_placed"]);
    expect(again.nodeIds).toEqual([first.nodeIds[0], second.nodeIds[0], first.nodeIds[1]]);
    expect(again.counts).toEqual({ requested: 3, placed: 0, alreadyPlaced: 3, failed: 0 });
    expect(again.placed).toEqual([]);
    expect(again.sectionId).toBe(sectionId);
    expect(Y.encodeStateVector(doc)).toEqual(before);
    expect(listItemNodes(doc)).toHaveLength(3);
    expect(listGroups(doc)).toHaveLength(1);
  });

  it("a repeat after a restart or from another peer converges on one node per slot", async () => {
    const routes = itemRoutes("i1", "i2");
    const input: PlaceAssetsInput = { items: [{ itemId: "i1" }, { itemId: "i2" }], layout: "row" };
    const a = createCanvasDoc();
    const first = await place(makeTestCtx({ canvas: a, routes }).ctx, input);
    expect(first.counts.placed).toBe(2);

    // restart: a fresh MCP context for the same run on a document reloaded from storage
    const reloaded = createCanvasDoc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(a));
    const after = await place(makeTestCtx({ canvas: reloaded, routes }).ctx, input);
    expect(after.outcomes.map((o) => o.status)).toEqual(["already_placed", "already_placed"]);
    expect(after.nodeIds).toEqual(first.nodeIds);

    // two peers that both ran the call before syncing end up with the same two nodes
    const b = createCanvasDoc(), c = createCanvasDoc();
    await place(makeTestCtx({ canvas: b, routes }).ctx, input);
    await place(makeTestCtx({ canvas: c, routes }).ctx, input);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(c));
    Y.applyUpdate(c, Y.encodeStateAsUpdate(b));
    expect(listItemNodes(b).map((n) => n.id).sort()).toEqual([...first.nodeIds].sort());
    expect(listItemNodes(c).map((n) => n.id).sort()).toEqual([...first.nodeIds].sort());

    // another run places its own copies
    const other = makeTestCtx({ canvas: a, routes }).ctx;
    other.config = { ...other.config, runId: "r_" + "d".repeat(32) };
    expect((await place(other, input)).counts.placed).toBe(2);
    expect(listItemNodes(a)).toHaveLength(4);
  });

  it("an interrupted call whose write landed is safe to send again, and a repeat succeeds only once sync confirms", async () => {
    const doc = createCanvasDoc();
    let fail = true, flushes = 0;
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: itemRoutes("i1", "i2"),
      flush: async () => { flushes++; if (fail) throw new Error("the sync server did not confirm the write"); },
    });
    const input: PlaceAssetsInput = { operationId: "op-interrupt-1", items: [{ itemId: "i1" }, { itemId: "i2" }] };
    await expect(H.place_assets(ctx, input)).rejects.toThrow(/^place_assets on canvas main: the sync server has not confirmed the canvas \(the sync server did not confirm the write\); send the same call again/);
    expect(listItemNodes(doc)).toHaveLength(2);
    expect(flushes).toBe(1);

    // the repeat finds both slots filled locally, but that copy was never confirmed: it is not a success yet
    const stillDown = await callMcpTool(ctx, "place_assets", input as Record<string, unknown>);
    expect(stillDown.isError).toBe(true);
    expect(stillDown.text).toMatch(/has not confirmed the canvas/);
    expect(flushes).toBe(2);

    fail = false;
    const before = Y.encodeStateVector(doc);
    const again = await place(ctx, input);
    expect(again.counts).toEqual({ requested: 2, placed: 0, alreadyPlaced: 2, failed: 0 });
    expect(flushes).toBe(3);
    expect(Y.encodeStateVector(doc)).toEqual(before);
    expect(listItemNodes(doc)).toHaveLength(2);
  });

  it("refuses an attached part under another item's card before the batch, so the update the sync server sees is valid", async () => {
    const doc = createCanvasDoc();
    const cardA = agentPlaceItem(doc, { itemId: "i1", itemKind: "image", x: 0, y: 0 }, ME);
    const { ctx } = makeTestCtx({ canvas: doc, routes: itemRoutes("i1", "i2", "i3") });
    const before = createCanvasDoc();
    Y.applyUpdate(before, Y.encodeStateAsUpdate(doc));
    const updates: Uint8Array[] = [];
    doc.on("update", (u: Uint8Array) => updates.push(u));
    const res = await place(ctx, {
      operationId: "op-parts-01",
      items: [
        { itemId: "i2", part: "assets[0]", parentId: cardA }, // item B's part on item A's card: refused
        { itemId: "i3" },
        { itemId: "i1", part: "assets[0]", parentId: cardA }, // item A's own part on its card: fine
      ],
    });
    expect(res.outcomes.map((o) => (o.status === "failed" ? o.code : o.status))).toEqual(["parent_not_allowed", "placed", "placed"]);
    expect(res.outcomes[0]).toMatchObject({ retryable: false, error: expect.stringMatching(/part assets\[0\] of item i2 can attach only to a card of that item/) });
    expect(res.retry).toBeUndefined();
    expect(updates.length).toBeGreaterThan(0);
    expect(updateProblem(before, Y.mergeUpdates(updates))).toBeNull();
    const own = listItemNodes(doc).find((n) => n.id === res.nodeIds[1]);
    expect(own).toMatchObject({ itemId: "i1", part: "assets[0]", parentId: cardA });
  });

  it("two peers running one operation with a sectionName fill one group with every member, in either sync order", async () => {
    // A cannot fetch i3 and B cannot fetch i1, so each peer places a different part of the same operation
    const down = (id: string): RouteFn => () => [503, { error: `item ${id} is busy` }];
    const routesA = { ...itemRoutes("i1", "i2"), "GET /items/i3": down("i3") };
    const routesB = { ...itemRoutes("i2", "i3"), "GET /items/i1": down("i1") };
    const input: PlaceAssetsInput = { operationId: "op-peers-001", sectionName: "Moodboard", layout: "row", items: [{ itemId: "i1" }, { itemId: "i2" }, { itemId: "i3" }] };
    for (const order of ["A then B", "B then A"]) {
      const a = createCanvasDoc(), b = createCanvasDoc(), server = createCanvasDoc();
      const ra = await place(makeTestCtx({ canvas: a, routes: routesA }).ctx, input);
      const rb = await place(makeTestCtx({ canvas: b, routes: routesB }).ctx, input);
      expect(ra.outcomes.map((o) => o.status)).toEqual(["placed", "placed", "failed"]);
      expect(rb.outcomes.map((o) => o.status)).toEqual(["failed", "placed", "placed"]);
      expect(ra.sectionId).toBeDefined();
      expect(rb.sectionId).toBe(ra.sectionId);
      const sid = ra.sectionId!, all = [ra.nodeIds[0]!, ra.nodeIds[1]!, rb.nodeIds[1]!];
      expect(rb.nodeIds[0]).toBe(ra.nodeIds[1]); // the same slot for i2 on both peers

      const [first, second] = order === "A then B" ? [a, b] : [b, a];
      Y.applyUpdate(server, Y.encodeStateAsUpdate(first));
      Y.applyUpdate(server, Y.encodeStateAsUpdate(second));
      Y.applyUpdate(first, Y.encodeStateAsUpdate(server));
      Y.applyUpdate(second, Y.encodeStateAsUpdate(server));
      for (const d of [a, b, server]) {
        expect(listGroups(d).map((g) => g.id)).toEqual([sid]);
        expect(groupMemberIds(d, sid).sort()).toEqual([...all].sort());
        expect(listItemNodes(d)).toHaveLength(3);
      }
      expect(a.getMap("sections").toJSON()).toEqual(b.getMap("sections").toJSON());
      expect(a.getMap("artboards").toJSON()).toEqual(server.getMap("artboards").toJSON());

      // either peer's retry of its failed item joins the same group
      const retry = await place(makeTestCtx({ canvas: a, routes: itemRoutes("i1", "i2", "i3") }).ctx, input);
      expect(retry.outcomes.map((o) => o.status)).toEqual(["already_placed", "already_placed", "already_placed"]);
      expect(retry.sectionId).toBe(sid);
    }
  });

  it("a repeat refits a group whose bounds came from one peer's half of the operation, and keeps the person's changes", async () => {
    const down: RouteFn = () => [503, { error: "busy" }];
    const routesA = { ...itemRoutes("i1", "i2"), "GET /items/i3": down };
    const routesB = { ...itemRoutes("i2", "i3"), "GET /items/i1": down };
    const all = itemRoutes("i1", "i2", "i3");
    const input: PlaceAssetsInput = {
      operationId: "op-wide-0001", sectionName: "Spread", layout: "free",
      items: [{ itemId: "i1", x: 0, y: 0 }, { itemId: "i2", x: 1500, y: 0 }, { itemId: "i3", x: 3000, y: 0 }],
    };
    const encloses = (d: Y.Doc, sid: string, ids: readonly string[]) => ids.every((id) => inside(d, id, sid));
    for (const order of ["A then B", "B then A"]) {
      const a = createCanvasDoc(), b = createCanvasDoc(), server = createCanvasDoc();
      const ra = await place(makeTestCtx({ canvas: a, routes: routesA }).ctx, input);
      const rb = await place(makeTestCtx({ canvas: b, routes: routesB }).ctx, input);
      const sid = ra.sectionId!, ids = [ra.nodeIds[0]!, ra.nodeIds[1]!, rb.nodeIds[1]!];
      expect(rb.sectionId).toBe(sid);
      const sync = (...docs: Y.Doc[]) => { for (const d of docs) Y.applyUpdate(server, Y.encodeStateAsUpdate(d)); for (const d of docs) Y.applyUpdate(d, Y.encodeStateAsUpdate(server)); };
      sync(...(order === "A then B" ? [a, b] : [b, a]));
      for (const d of [a, b, server]) {
        expect(listGroups(d).map((g) => g.id)).toEqual([sid]);
        expect(groupMemberIds(d, sid).sort()).toEqual([...ids].sort());
      }

      // A sends its retry: i3 is already there from B, and the group is refitted around all three
      const retry = await place(makeTestCtx({ canvas: a, routes: all }).ctx, ra.retry!);
      expect(retry.outcomes.map((o) => o.status)).toEqual(["already_placed"]);
      expect(retry.sectionId).toBe(sid);
      expect(encloses(a, sid, ids)).toBe(true);
      sync(a, b);
      for (const d of [a, b, server]) expect(encloses(d, sid, ids)).toBe(true);

      // once the group fits, a full repeat writes nothing
      const before = Y.encodeStateVector(a);
      const again = await place(makeTestCtx({ canvas: a, routes: all }).ctx, input);
      expect(again.counts).toEqual({ requested: 3, placed: 0, alreadyPlaced: 3, failed: 0 });
      expect(Y.encodeStateVector(a)).toEqual(before);

      // the person takes i1 out of the group: a repeat does not pull it back, and the group fits what is left
      setGroup(a, [ids[0]!], null, LOCAL);
      const kept = await place(makeTestCtx({ canvas: a, routes: all }).ctx, input);
      expect(kept.counts.alreadyPlaced).toBe(3);
      expect(groupMemberIds(a, sid).sort()).toEqual([ids[1]!, ids[2]!].sort());
      expect(get<{ parentId: unknown }>(a, "artboards", ids[0]!)!.parentId ?? null).toBeNull();
      expect(encloses(a, sid, [ids[1]!, ids[2]!])).toBe(true);
    }
  });

  it("an all-failed call on a group split between peers writes nothing and flushes nothing; the next real repeat refits it", async () => {
    const down: RouteFn = () => [503, { error: "busy" }];
    const input: PlaceAssetsInput = {
      operationId: "op-wide-0002", sectionName: "Spread", layout: "free",
      items: [{ itemId: "i1", x: 0, y: 0 }, { itemId: "i2", x: 1500, y: 0 }, { itemId: "i3", x: 3000, y: 0 }],
    };
    const a = createCanvasDoc(), b = createCanvasDoc();
    const ra = await place(makeTestCtx({ canvas: a, routes: { ...itemRoutes("i1", "i2"), "GET /items/i3": down } }).ctx, input);
    const rb = await place(makeTestCtx({ canvas: b, routes: { ...itemRoutes("i2", "i3"), "GET /items/i1": down } }).ctx, input);
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    const sid = ra.sectionId!, ids = [ra.nodeIds[0]!, ra.nodeIds[1]!, rb.nodeIds[1]!];
    expect(groupMemberIds(a, sid).sort()).toEqual([...ids].sort());
    const split = get<{ width: number }>(a, "sections", sid)!.width;
    expect(ids.every((id) => inside(a, id, sid))).toBe(false); // the group's box came from one peer's half

    let flushes = 0;
    const flush = async () => { flushes++; };
    const failing = makeTestCtx({ canvas: a, flush, routes: { "GET /items/gone": () => [404, { error: "unknown item" }] } }).ctx;
    const before = Y.encodeStateVector(a);
    const none = await callMcpTool(failing, "place_assets", { ...input, items: [{ itemId: "gone" }] });
    expect(none.isError).toBe(true);
    expect(none.text).toMatch(/^place_assets placed nothing on canvas main: /);
    expect(Y.encodeStateVector(a)).toEqual(before);
    expect(get<{ width: number }>(a, "sections", sid)!.width).toBe(split);
    expect(flushes).toBe(0);

    // a repeat that finds its members is a success: it refits the group and confirms that write
    const repeat = await place(makeTestCtx({ canvas: a, flush, routes: itemRoutes("i1", "i2", "i3") }).ctx, input);
    expect(repeat.counts).toEqual({ requested: 3, placed: 0, alreadyPlaced: 3, failed: 0 });
    expect(ids.every((id) => inside(a, id, sid))).toBe(true);
    expect(flushes).toBe(1);
  });

  it("a repeat does not place again an item the person deleted, and its group fits the members that are left", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, routes: itemRoutes("i1", "i2", "i3") });
    const input: PlaceAssetsInput = {
      operationId: "op-deleted-2", sectionName: "Row", layout: "free",
      items: [{ itemId: "i1", x: 0, y: 0 }, { itemId: "i2", x: 1500, y: 0 }, { itemId: "i3", x: 3000, y: 0 }],
    };
    const first = await place(ctx, input);
    const sid = first.sectionId!, [n1, n2, n3] = first.nodeIds as [string, string, string];
    remove(doc, [n2], LOCAL); // the person deletes the middle card
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([n1, n3].sort());

    const before = Y.encodeStateVector(doc);
    const again = await place(ctx, input);
    expect(again.outcomes.map((o) => (o.status === "failed" ? o.code : o.status))).toEqual(["already_placed", "slot_conflict", "already_placed"]);
    expect(again.outcomes[1]).toMatchObject({ retryable: false, error: expect.stringMatching(/was deleted from the canvas, so it is not placed again/) });
    expect(again.retry).toBeUndefined();
    expect(again.sectionId).toBe(sid);
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([n1, n3].sort());
    expect(groupMemberIds(doc, sid).sort()).toEqual([n1, n3].sort());
    expect(inside(doc, n1, sid) && inside(doc, n3, sid)).toBe(true);
    expect(Y.encodeStateVector(doc)).toEqual(before); // the group already fits: nothing to write

    // a new operation is a new request and places a fresh copy
    const fresh = await place(ctx, { ...input, operationId: "op-deleted-3", items: [{ itemId: "i2", x: 1500, y: 600 }] });
    expect(fresh.counts.placed).toBe(1);
    expect(fresh.nodeIds[0]).not.toBe(n2);
  });

  it("does not refill a group the person deleted, and still places entries that name their own parent", async () => {
    const doc = createCanvasDoc();
    let busy = true;
    const { ctx } = makeTestCtx({
      canvas: doc,
      routes: { ...itemRoutes("i1", "i3"), "GET /items/i2": () => (busy ? [503, { error: "busy" }] : [200, { item: item("i2") }]) },
    });
    const input: PlaceAssetsInput = { operationId: "op-deleted-1", sectionName: "Set", items: [{ itemId: "i1" }, { itemId: "i2" }] };
    const first = await place(ctx, input);
    const sid = first.sectionId!;
    expect(groupMemberIds(doc, sid)).toEqual([first.nodeIds[0]]);
    remove(doc, [sid], LOCAL); // the person deletes the group; its member stays, ungrouped
    expect(listGroups(doc)).toEqual([]);

    busy = false;
    const own = agentCreateSection(doc, { name: "Elsewhere", nodeIds: [agentPlaceItem(doc, { itemId: "seed", itemKind: "image", x: -3000, y: 0 }, ME)] }, ME);
    const again = await place(ctx, { ...input, items: [...input.items, { itemId: "i3", parentId: own }] });
    expect(again.outcomes.map((o) => (o.status === "failed" ? o.code : o.status))).toEqual(["already_placed", "slot_conflict", "placed"]);
    expect(again.outcomes[1]).toMatchObject({ retryable: false, error: expect.stringMatching(/was deleted/) });
    expect(again.sectionId).toBeUndefined();
    expect(listGroups(doc).map((g) => g.id)).toEqual([own]);
    expect(listItemNodes(doc).filter((n) => n.itemId === "i2")).toEqual([]);
  });

  it("gives repeated items their own slots, and keys and operationIds decide what is a new copy", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, routes: itemRoutes("i1", "i2") });
    const twice = await place(ctx, { operationId: "op-twice-001", items: [{ itemId: "i1" }, { itemId: "i1" }] });
    expect(twice.counts.placed).toBe(2);
    expect(new Set(twice.nodeIds).size).toBe(2);
    expect((await place(ctx, { operationId: "op-twice-001", items: [{ itemId: "i1" }, { itemId: "i1" }] })).counts.alreadyPlaced).toBe(2);
    expect((await place(ctx, { operationId: "op-twice-002", items: [{ itemId: "i1" }, { itemId: "i1" }] })).counts.placed).toBe(2);
    expect(listItemNodes(doc)).toHaveLength(4);

    // an explicit key holds one item: the same key for another item in the same operation is a conflict
    const keyed = await place(ctx, { operationId: "op-keyed-001", items: [{ itemId: "i1", key: "hero" }] });
    expect(keyed.counts.placed).toBe(1);
    const clash = await callMcpTool(ctx, "place_assets", { operationId: "op-keyed-001", items: [{ itemId: "i2", key: "hero" }] });
    expect(clash.isError).toBe(true);
    expect(clash.text).toMatch(/placed nothing/);
    expect(clash.text).toMatch(/"code":"slot_conflict"/);

    // one key twice in one call: the schema refuses it, and the handler fails the second entry on its own
    expect((await callMcpTool(ctx, "place_assets", { items: [{ itemId: "i1", key: "k1" }, { itemId: "i2", key: "k1" }] })).isError).toBe(true);
    const dup = await place(ctx, { operationId: "op-dupkey-01", items: [{ itemId: "i1", key: "k1" }, { itemId: "i2", key: "k1" }] });
    expect(dup.outcomes.map((o) => (o.status === "failed" ? o.code : o.status))).toEqual(["placed", "slot_conflict"]);
    expect(listItemNodes(doc)).toHaveLength(6);
  });

  it("keeps the parent rules per item: outside agents, locked groups, frames, and own sections refit", async () => {
    const doc = createCanvasDoc();
    const human = createSection(doc, { left: 2000, top: 0, width: 400, height: 300, name: "Theirs" }, LOCAL);
    const routes = itemRoutes("i1", "i2", "i3", "i4");

    const outside = makeTestCtx({ canvas: doc, outsideAgent: true, routes }).ctx;
    const res = await place(outside, { items: [{ itemId: "i1", parentId: human }, { itemId: "i2" }] });
    expect(res.outcomes[0]).toMatchObject({ status: "failed", code: "parent_not_allowed", retryable: false });
    expect(res.outcomes[1]).toMatchObject({ status: "placed" });
    expect(groupMemberIds(doc, human)).toEqual([]);

    const { ctx } = makeTestCtx({ canvas: doc, routes });
    const locked = createSection(doc, { left: 4000, top: 0, width: 400, height: 300, name: "Locked" }, ME);
    setLocked(doc, [locked], true, LOCAL);
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 6000, y: 0, name: "Ad" }, ME);
    const seed = agentPlaceItem(doc, { itemId: "seed", itemKind: "image", x: -3000, y: -3000 }, ME);
    const own = agentCreateSection(doc, { name: "Mine", nodeIds: [seed] }, ME); // an auto-fit group, as place_assets makes
    // its own operation: the same run and agent already hold i2's default slot from the call above
    const mixed = await place(ctx, {
      operationId: "op-parents-1",
      items: [{ itemId: "i1", parentId: locked }, { itemId: "i2", parentId: frame }, { itemId: "i3", parentId: own }],
    });
    expect(mixed.outcomes.map((o) => (o.status === "failed" ? o.code : o.status))).toEqual(["parent_not_allowed", "parent_not_allowed", "placed"]);
    expect(groupMemberIds(doc, locked)).toEqual([]);
    expect(groupMemberIds(doc, own).sort()).toEqual([seed, mixed.nodeIds[0]!].sort());
    expect(inside(doc, mixed.nodeIds[0]!, own)).toBe(true);
  });

  it("an all-failed call is an MCP error with the outcomes, and the outside size cap refuses before writing", async () => {
    const doc = createCanvasDoc();
    const { ctx } = makeTestCtx({ canvas: doc, routes: { "GET /items/gone": () => [404, { error: "unknown item" }], ...itemRoutes("i1") } });
    const none = await callMcpTool(ctx, "place_assets", { items: [{ itemId: "gone" }] });
    expect(none.isError).toBe(true);
    expect(none.text).toMatch(/^place_assets placed nothing on canvas main: /);
    expect(none.text).toContain('"code":"item_not_found"');

    const capped = makeTestCtx({ canvas: doc, maxCardCanvasBytes: 16, routes: itemRoutes("i1") }).ctx;
    await expect(H.place_assets(capped, { items: [{ itemId: "i1" }] })).rejects.toThrow(/too large/);
    expect(listItemNodes(doc)).toHaveLength(0);
  });
});
