/** Agent-layer ops: createdBy ownership, one transaction per op with the given origin, generation placeholders. */
import { CanvasItemNodeSchema } from "@stash/schema";
import * as Y from "yjs";
import * as core from "../src/ops.ts";
import { describe, expect, it } from "vitest";
import {
  agentCreateSection,
  agentPlaceItem,
  completeGeneration,
  createCanvasDoc,
  createUndoManager,
  createdByOrigin,
  docInternals,
  entityProblem,
  listItemNodes,
  obstacles,
  ops,
  placeGenerationPlaceholder,
  remove,
  removeOwnNodes,
  setGenerationStatus,
  updateProblem,
} from "../src/index.ts";

const A = "agent:chat" as const;
const B = "agent:other" as const;
const item = (c: string) => "u_" + c.repeat(32);
const job = (c: string) => "g_" + c.repeat(32);

function origins(doc: Y.Doc): unknown[] {
  const seen: unknown[] = [];
  doc.on("afterTransaction", (t: Y.Transaction) => {
    if (t.changed.size) seen.push(t.origin);
  });
  return seen;
}
const node = (doc: Y.Doc, id: string) => listItemNodes(doc).find((n) => n.id === id)!;
const overlap = (doc: Y.Doc) => {
  const o = obstacles(doc);
  for (let i = 0; i < o.length; i++)
    for (let j = i + 1; j < o.length; j++) {
      const a = o[i]!, b = o[j]!;
      if (a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top) return true;
    }
  return false;
};

describe("agentPlaceItem", () => {
  it("places with createdBy in one transaction with the agent origin, free of overlaps", () => {
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "lib-1", itemKind: "image", x: 0, y: 0, width: 300, height: 300 }, "local-user");
    const seen = origins(doc);
    const id = agentPlaceItem(doc, { itemId: "lib-2", itemKind: "image", width: 300, height: 300 }, A);
    expect(seen).toEqual([A]);
    const n = node(doc, id);
    expect(n.createdBy).toBe(A);
    expect(() => CanvasItemNodeSchema.parse(n)).not.toThrow();
    expect(overlap(doc)).toBe(false);
  });

  it("honours an explicit centre", () => {
    const doc = createCanvasDoc();
    const id = agentPlaceItem(doc, { itemId: "lib-1", itemKind: "image", x: 500, y: -200 }, A);
    expect(node(doc, id)).toMatchObject({ left: 500, top: -200 });
  });

  it("is not undone by a person's undo", () => {
    const doc = createCanvasDoc();
    const um = createUndoManager(doc);
    agentPlaceItem(doc, { itemId: "lib-1", itemKind: "image" }, A);
    um.undo();
    expect(listItemNodes(doc)).toHaveLength(1);
  });
});

describe("agentCreateSection", () => {
  it("wraps the given nodes, marks createdBy, and is one transaction", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100 }, "local-user");
    const b = ops.placeItem(doc, { itemId: "y", itemKind: "image", x: 400, y: 0, width: 100, height: 100 }, "local-user");
    const seen = origins(doc);
    const s = agentCreateSection(doc, { name: "Moodboard", nodeIds: [a, b] }, A);
    expect(seen).toEqual([A]);
    const sec = docInternals.get<Record<string, unknown>>(doc, "sections", s)!;
    expect(sec).toMatchObject({ name: "Moodboard", createdBy: A, left: 200, top: 0 });
    expect((sec.width as number) >= 500).toBe(true);
    expect(node(doc, a).parentId).toBe(s);
    expect(node(doc, b).parentId).toBe(s);
  });

  it("refuses unknown node ids without writing anything", () => {
    const doc = createCanvasDoc();
    const seen = origins(doc);
    expect(() => agentCreateSection(doc, { name: "S", nodeIds: ["nope"] }, A)).toThrow(/not found/);
    expect(seen).toEqual([]);
  });

  it("goes to a free spot when no position is given", () => {
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0, width: 100, height: 100 }, "local-user");
    agentCreateSection(doc, { name: "Empty" }, A);
    expect(overlap(doc)).toBe(false);
  });
});

describe("ownership and removal", () => {
  it("createdByOrigin matches only the exact origin", () => {
    expect(createdByOrigin({ createdBy: A }, A)).toBe(true);
    expect(createdByOrigin({ createdBy: B }, A)).toBe(false);
    expect(createdByOrigin({}, A)).toBe(false);
    expect(createdByOrigin({ createdBy: null }, A)).toBe(false);
  });

  it("removes only nodes this origin created", () => {
    const doc = createCanvasDoc();
    const human = ops.placeItem(doc, { itemId: "h", itemKind: "image", x: 0, y: 0 }, "local-user");
    const mine = agentPlaceItem(doc, { itemId: "m", itemKind: "image" }, A);
    const theirs = agentPlaceItem(doc, { itemId: "t", itemKind: "image" }, B);
    const sec = agentCreateSection(doc, { name: "S" }, A);
    const seen = origins(doc);
    const out = removeOwnNodes(doc, [human, mine, theirs, sec, "missing", mine], A);
    expect(out.removed.sort()).toEqual([mine, sec].sort());
    expect(out.refused.sort()).toEqual([human, theirs, "missing"].sort());
    expect(seen).toEqual([A]);
    expect(listItemNodes(doc).map((n) => n.id).sort()).toEqual([human, theirs].sort());
    expect(docInternals.get(doc, "sections", sec)).toBeUndefined();
  });
});

describe("generation placeholder", () => {
  it("is placed initiated, moves through statuses, and completes in place", () => {
    const doc = createCanvasDoc();
    const seen = origins(doc);
    const id = placeGenerationPlaceholder(doc, { itemId: item("a"), jobId: job("1"), name: "Red square", width: 400, height: 400, x: 10, y: 20 }, A);
    expect(seen).toEqual([A]);
    expect(node(doc, id)).toMatchObject({
      itemId: item("a"),
      itemKind: "image",
      createdBy: A,
      genJobId: job("1"),
      genStatus: "initiated",
      left: 10,
      top: 20,
      width: 400,
      height: 400,
    });

    setGenerationStatus(doc, job("1"), "in_progress", null, "server");
    expect(node(doc, id).genStatus).toBe("in_progress");
    expect(node(doc, id).genError).toBeUndefined();

    completeGeneration(doc, job("1"), { title: "Red square", cover: "/media/store/uploads/" + item("a") + ".png", width: 800, height: 400 }, "server");
    const done = node(doc, id);
    expect(seen).toEqual([A, "server", "server"]);
    expect(done.genJobId).toBeUndefined();
    expect(done.genStatus).toBeUndefined();
    expect(done.genError).toBeUndefined();
    expect(done.createdBy).toBe(A);
    expect(done).toMatchObject({ id, itemId: item("a"), left: 10, top: 20, width: 400, height: 200 });
    expect(done.cache).toMatchObject({ cover: expect.stringContaining("/media/"), width: 800, height: 400 });
    expect(() => CanvasItemNodeSchema.parse(done)).not.toThrow();
  });

  it("moves to the nearest free spot when the requested point is taken", () => {
    const doc = createCanvasDoc();
    agentPlaceItem(doc, { itemId: "savee-x", itemKind: "image", width: 400, height: 300, x: 900, y: 20 }, A);
    const id = placeGenerationPlaceholder(doc, { itemId: item("b"), jobId: job("5"), name: "x", width: 500, height: 500, x: 880, y: 82 }, A);
    expect(overlap(doc)).toBe(false);
    expect(node(doc, id).genStatus).toBe("initiated");
  });

  it("stays at the requested point inside a section", () => {
    const doc = createCanvasDoc();
    agentCreateSection(doc, { name: "Ideas", x: 0, y: 0 }, A);
    const id = placeGenerationPlaceholder(doc, { itemId: item("c"), jobId: job("6"), name: "x", width: 300, height: 300, x: 100, y: 0 }, A);
    expect(node(doc, id)).toMatchObject({ left: 100, top: 0 });
  });

  it("records failure with an error code", () => {
    const doc = createCanvasDoc();
    const id = placeGenerationPlaceholder(doc, { itemId: item("a"), jobId: job("2"), name: "x", width: 300, height: 300 }, A);
    setGenerationStatus(doc, job("2"), "failure", "provider_error", "server");
    expect(node(doc, id)).toMatchObject({ genStatus: "failure", genError: "provider_error" });
  });

  it("is a no-op when the placeholder was deleted", () => {
    const doc = createCanvasDoc();
    const id = placeGenerationPlaceholder(doc, { itemId: item("a"), jobId: job("3"), name: "x", width: 300, height: 300 }, A);
    remove(doc, [id], "local-user");
    const seen = origins(doc);
    setGenerationStatus(doc, job("3"), "in_progress", null, "server");
    completeGeneration(doc, job("3"), { title: "x", cover: null, width: 10, height: 10 }, "server");
    expect(seen).toEqual([]);
    expect(listItemNodes(doc)).toEqual([]);
  });

  it("rejects a non-agent, non-server origin", () => {
    const doc = createCanvasDoc();
    expect(() => placeGenerationPlaceholder(doc, { itemId: item("a"), jobId: job("4"), name: "x", width: 1, height: 1 }, "evil" as never)).toThrow();
  });
});

describe("audit 2026-12-08 fixes", () => {
  const place = (doc: Y.Doc, origin: "local-user" | typeof A, x = 0) =>
    agentPlaceItem(doc, { itemId: item("a"), itemKind: "image", width: 100, height: 100, x, y: 0 }, origin as typeof A);

  it("removeOwnNodes refuses locked nodes and reports cascaded parts", () => {
    const doc = createCanvasDoc();
    const locked = place(doc, A, 0);
    core.setLocked(doc, [locked], true, "local-user");
    const kit = core.placeItem(doc, { itemId: "bg-1", itemKind: "brand-guideline", x: 400, y: 0, parts: ["palette", "pages[0]"] }, A);
    docInternals.patch(doc, "artboards", kit, { createdBy: A });
    const parts = core.explode(doc, kit, A);
    expect(parts.length).toBe(2);
    const out = removeOwnNodes(doc, [locked, kit], A);
    expect(out.refused).toEqual([locked]);
    expect(out.removed).toEqual([kit]);
    expect(out.cascaded.sort()).toEqual([...parts].sort());
  });

  it("removeOwnNodes refuses an own frame holding a person's or a locked layer, and reports frame layers as cascaded (audit 2026-12-09)", async () => {
    const m = await import("../src/maker-ops.ts");
    const doc = createCanvasDoc();
    const mixed = m.createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, A);
    m.addShape(doc, { frameId: mixed, shape: "rect", width: 10, height: 10 }, "local-user");
    const lockedKid = m.createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0 }, A);
    const lk = m.addShape(doc, { frameId: lockedKid, shape: "rect", width: 10, height: 10 }, A);
    core.setLocked(doc, [lk], true, "local-user");
    const clean = m.createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 6000, y: 0 }, A);
    const kid = m.addShape(doc, { frameId: clean, shape: "rect", width: 10, height: 10 }, A);
    const out = removeOwnNodes(doc, [mixed, lockedKid, clean], A);
    expect(out.refused).toEqual([mixed, lockedKid]);
    expect(out.removed).toEqual([clean]);
    expect(out.cascaded).toEqual([kid]);
    expect(m.getFrame(doc, mixed)).not.toBeNull();
  });

  it("explode by an agent marks the parts as its own", () => {
    const doc = createCanvasDoc();
    const kit = core.placeItem(doc, { itemId: "bg-1", itemKind: "brand-guideline", x: 0, y: 0, parts: ["palette"] }, "local-user");
    const [part] = core.explode(doc, kit, A);
    expect(listItemNodes(doc).find((n) => n.id === part)!.createdBy).toBe(A);
  });

  it("duplicate and paste drop createdBy and generation keys, and skip a generation placeholder (audit 2026-12-15)", () => {
    const doc = createCanvasDoc();
    const ph = placeGenerationPlaceholder(doc, { itemId: item("b"), jobId: job("1"), name: "gen", width: 100, height: 100 }, A);
    expect(core.duplicate(doc, [ph], "local-user")).toEqual([]);
    expect(core.paste(doc, core.copyNodes(doc, [ph]), 50, 50, "local-user")).toEqual([]);
    const own = place(doc, A, 900);
    // A finished generation's keys, left over on an agent's node: a copy drops them.
    core.docInternals.patch(doc, "artboards", own, { genStatus: "success", genError: "x" });
    const [dup] = core.duplicate(doc, [own], "local-user");
    const [pasted] = core.paste(doc, core.copyNodes(doc, [own]), 50, 50, "local-user");
    for (const id of [dup, pasted]) {
      const n = listItemNodes(doc).find((x) => x.id === id)!;
      expect(n.createdBy).toBeUndefined();
      expect(n.genJobId).toBeUndefined();
      expect(n.genStatus).toBeUndefined();
    }
  });

  it("moveBy refuses out-of-range deltas and clamps results", () => {
    const doc = createCanvasDoc();
    const id = place(doc, A, 0);
    expect(() => core.moveBy(doc, [id], 1e300, 0, "local-user")).toThrow(/within/);
    core.moveBy(doc, [id], 9e6, 0, "local-user");
    core.moveBy(doc, [id], 9e6, 0, "local-user");
    expect(listItemNodes(doc)[0]!.left).toBe(1e7);
  });

  it("completeGeneration keeps a locked node's name and size", () => {
    const doc = createCanvasDoc();
    const ph = placeGenerationPlaceholder(doc, { itemId: item("c"), jobId: job("2"), name: "gen", width: 300, height: 300 }, A);
    core.setLocked(doc, [ph], true, "local-user");
    completeGeneration(doc, job("2"), { title: "Result", cover: "/media/x.png", width: 100, height: 50 }, "server");
    const n = listItemNodes(doc).find((x) => x.id === ph)!;
    expect(n).toMatchObject({ name: "gen", width: 300, height: 300 });
    expect(n.cache.cover).toBe("/media/x.png");
    expect(n.genJobId).toBeUndefined();
  });

  it("updateProblem refuses an update that breaks a node and passes a valid one", () => {
    const server = createCanvasDoc();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    const id = place(peer, A, 0);
    const good = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server));
    expect(updateProblem(server, good)).toBeNull();
    Y.applyUpdate(server, good);
    const sv = Y.encodeStateVector(peer);
    (peer.getMap("artboards").get(id) as Y.Map<unknown>).set("left", Number.NaN);
    const bad = Y.encodeStateAsUpdate(peer, sv);
    expect(updateProblem(server, bad)).toMatch(/left/);
    expect(listItemNodes(server)[0]!.left).toBe(0);
    (peer.getMap("artboards").get(id) as Y.Map<unknown>).set("type", "weird");
    expect(entityProblem("artboards", id, { id, type: "weird" })).toMatch(/type/);
  });
});
