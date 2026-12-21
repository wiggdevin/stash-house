import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  addText, canvasDocName, createCanvasDoc, createFrame, docInternals, groupNodes, moveBy, ops, remove, removeNodesAutonomously, restoreRemovedNodes,
  setBounds, setLocked, type NodeRemovalInverse,
} from "@stash/doc";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { exactBaseMessage, STALE_REMOVAL_REASON, type SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, settled, setDefaultOrigins, until } from "./harness";

// Review of a1ec84c (findings 1, 2 and 5): an exact removal depends on more than the nodes it deletes and the values it
// writes. A text layer's frame (its lock), a group's other members, layers and parts (the box and the record of each
// member's space), and a node at the same id in the other map all decide whether the removal, and its undo record, are
// right. A person's change to any of them that the writer had not received when it removed makes the removal stale: the
// server refuses it, stores nothing and keeps the person's change, also across a restart. A writer that received the
// change either refuses the removal itself or has it stored, and its record restores on the stored canvas.

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const U = "local-user" as const, A = "agent:remover" as const, EXACT = "?stash_exact=removals";
const own = { ownerAutonomy: true } as const;
const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc;
const sv = (d: Y.Doc) => Y.encodeStateVector(d);
const clone = (d: Y.Doc) => { const c = createCanvasDoc(); Y.applyUpdate(c, Y.encodeStateAsUpdate(d)); return c; };
const art = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;
const sec = (d: Y.Doc, id: string) => (d.getMap("sections").get(id) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, unknown> | undefined;
const box = (d: Y.Doc, id: string) => { const g = sec(d, id); return g ? { left: g.left, top: g.top, width: g.width, height: g.height } : null; };
/** `doc` holds every change `of` holds. */
function holds(doc: Y.Doc, of: Y.Doc): boolean {
  const have = Y.decodeStateVector(sv(doc));
  for (const [c, clock] of Y.decodeStateVector(sv(of))) if ((have.get(c) ?? 0) < clock) return false;
  return true;
}
/** Incoming messages wait until the returned release is called, as if the network held them. */
function holdIncoming(provider: HocuspocusProvider): () => void {
  const held: MessageEvent[] = [], deliver = provider.onMessage.bind(provider);
  let holding = true;
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (holding) held.push(event); else deliver(event); } });
  return () => { holding = false; for (const e of held.splice(0)) deliver(e); };
}
type Peer = { provider: HocuspocusProvider; doc: Y.Doc };
/** The agent peer's exact removal: the state it is made on goes first, then the removal itself. */
const exactRemove = (agent: Peer, ids: string[]) => {
  agent.provider.sendStateless(exactBaseMessage(Y.snapshot(agent.doc)));
  return removeNodesAutonomously(agent.doc, ids, A, own);
};
/** Restoring `inv` on `doc` writes nothing, whatever it answers: the record cannot put back what the server refused. */
function restoresNothing(doc: Y.Doc, inv: NodeRemovalInverse) {
  const copy = clone(doc), before = sv(copy);
  const status = restoreRemovedNodes(copy, inv, A).status;
  expect(sv(copy)).toEqual(before);
  return status;
}

interface Case {
  /** The canvas the person makes before the writer connects; returns its ids. */
  setup(doc: Y.Doc): Record<string, string>;
  /** The person's change. */
  change(doc: Y.Doc, t: Record<string, string>): void;
  /** The person's change is in `doc` and the removal's targets are still there. */
  kept(doc: Y.Doc, t: Record<string, string>): boolean;
  /** What the writer removes. */
  targets(t: Record<string, string>): string[];
}

/** Text layer L of frame F; the person locks F. */
const lockedFrame: Case = {
  setup(doc) {
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    return { f, l: addText(doc, { frameId: f, text: "Layer", width: 200, height: 50 }, U) };
  },
  change: (doc, t) => setLocked(doc, [t.f!], true, U),
  kept: (d, t) => art(d, t.f!)?.locked === true && art(d, t.l!)?.parentId === t.f,
  targets: (t) => [t.l!],
};
/**
 * Group G of frame F (at 0, its layer L at 2000 widening it) and item M at 4000, which sets G's right edge. The person
 * moves L to 3500 or removes it: G's box stays the same, so only the layer shows the removal of G is stale.
 */
const layerUnderGroup = (change: "moves L to 3500" | "removes L"): Case => ({
  setup(doc) {
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const l = addText(doc, { frameId: f, text: "Far", width: 200, height: 50 }, U);
    setBounds(doc, l, { left: 2000 }, U);
    const m = ops.placeItem(doc, { itemId: "m", itemKind: "image", x: 4000, y: 0 }, U);
    return { f, l, m, g: groupNodes(doc, [f, m], "G", U) };
  },
  change(doc, t) {
    const before = JSON.stringify(box(doc, t.g!));
    if (change === "moves L to 3500") setBounds(doc, t.l!, { left: 3500 }, U);
    else remove(doc, [t.l!], U);
    expect(JSON.stringify(box(doc, t.g!))).toBe(before); // the box alone does not show it
  },
  kept: (d, t) => sec(d, t.g!) !== undefined && art(d, t.f!)?.parentId === t.g && art(d, t.m!)?.parentId === t.g &&
    (change === "moves L to 3500" ? art(d, t.l!)?.left === 3500 : art(d, t.l!) === undefined),
  targets: (t) => [t.g!],
});
/** Group G of A at 0, B at 500 and C at 1000; the person moves B to 900, inside G's box. The writer removes C. */
const memberInsideBox: Case = {
  setup(doc) {
    const ids = [0, 500, 1000].map((x, i) => ops.placeItem(doc, { itemId: `i${i}`, itemKind: "image", x, y: 0 }, U));
    return { a: ids[0]!, b: ids[1]!, c: ids[2]!, g: groupNodes(doc, ids, "G", U) };
  },
  change(doc, t) {
    const before = JSON.stringify(box(doc, t.g!));
    moveBy(doc, [t.b!], 400, 0, U);
    expect(JSON.stringify(box(doc, t.g!))).toBe(before);
  },
  kept: (d, t) => art(d, t.b!)?.left === 900 && art(d, t.c!)?.parentId === t.g && box(d, t.g!)?.width === 1336,
  targets: (t) => [t.c!],
};
/** Item X; a second peer makes a group at X's id (merged on the server before the writer's removal). */
const groupAtItemId: Case = {
  setup: (doc) => ({ x: ops.placeItem(doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, U) }),
  change: (doc, t) => docInternals.tx(doc, U, () =>
    docInternals.put(doc, "sections", { ...docInternals.basePlaced(doc, { id: t.x!, name: "Other", left: 0, top: 0, width: 1, height: 1 }), type: "section" })),
  kept: (d, t) => art(d, t.x!) !== undefined && sec(d, t.x!) !== undefined,
  targets: (t) => [t.x!],
};
const CASES: [string, Case][] = [
  ["#1 a frame the person locked, under the text layer the writer removes", lockedFrame],
  ["#2 a grouped frame's layer the person moved from 2000 to 3500, under the group the writer removes", layerUnderGroup("moves L to 3500")],
  ["#2 a grouped frame's layer the person removed, under the group the writer removes", layerUnderGroup("removes L")],
  ["#2 a member the person moved inside the box, beside the member the writer removes", memberInsideBox],
  ["#5 a group another peer made at the id of the item the writer removes", groupAtItemId],
];

describe("sync server refuses an exact removal stale anywhere in what it depends on", { timeout: 40_000 }, () => {
  it.each(CASES)("%s: refused, nothing stored, the change kept across a restart", async (label, c) => {
    const dbPath = h.tempDb(), canvasId = `tree-stale-${CASES.findIndex(([l]) => l === label)}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath });
    const person = await h.synced(s.port, canvasId);
    const t = c.setup(person.doc);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => settled(person.provider) && holds(agent.doc, person.doc), "the canvas at the writer");

    const release = holdIncoming(agent.provider); // the person's change reaches the server, not yet the writer
    const other = c === groupAtItemId ? await h.synced(s.port, canvasId) : person; // #5: a second peer, as in the review
    c.change(other.doc, t);
    await until(() => settled(other.provider) && c.kept(liveDoc(s, name), t), "the change on the server");
    expect(c.kept(agent.doc, t)).toBe(false);
    const before = sv(liveDoc(s, name));

    const out = exactRemove(agent, c.targets(t));
    expect(out.removed).toEqual(c.targets(t));
    await pause(300);
    expect(sv(liveDoc(s, name))).toEqual(before);
    release();
    await until(() => agent.closes.includes(STALE_REMOVAL_REASON), "the refusal at the writer");
    agent.provider.destroy(); // the exact peer never resends a refused removal

    expect(sv(liveDoc(s, name))).toEqual(before);
    expect(c.kept(liveDoc(s, name), t)).toBe(true);
    expect(readStoredDoc(s.db, name, (d) => c.kept(d, t))).toBe(true);
    await pause(300);
    expect(c.kept(person.doc, t)).toBe(true);
    const stored = clone(liveDoc(s, name));
    expect(restoresNothing(stored, out.inverse)).not.toBe("restored");

    person.provider.destroy();
    if (other !== person) other.provider.destroy();
    await s.stop();
    expect(readStoredDoc(dbPath, name, (d) => c.kept(d, t))).toBe(true);
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(c.kept(fresh.doc, t)).toBe(true);
    expect(restoresNothing(fresh.doc, out.inverse)).not.toBe("restored");
  });
});

describe("a writer that received the change", { timeout: 40_000 }, () => {
  it.each([
    ["#1 refuses to remove a layer of a locked frame itself, and sends nothing", lockedFrame],
    ["#5 refuses to remove an id held by an item and a group itself, and sends nothing", groupAtItemId],
  ] as const)("%s", async (label, c) => {
    const dbPath = h.tempDb(), canvasId = `tree-own-${label.slice(1, 2)}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath });
    const person = await h.synced(s.port, canvasId);
    const t = c.setup(person.doc);
    c.change(person.doc, t);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => settled(person.provider) && holds(agent.doc, person.doc) && c.kept(agent.doc, t), "the change at the writer");
    const before = sv(agent.doc);
    const out = exactRemove(agent, c.targets(t));
    expect(out).toMatchObject({ removed: [], refused: c.targets(t) });
    expect(sv(agent.doc)).toEqual(before);
    await pause(300);
    expect(agent.closes).toEqual([]);
    expect(readStoredDoc(s.db, name, (d) => c.kept(d, t))).toBe(true);
  });

  it.each([
    ["#2 moved layer", layerUnderGroup("moves L to 3500")],
    ["#2 removed layer", layerUnderGroup("removes L")],
    ["#2 member moved inside the box", memberInsideBox],
  ] as const)("removes with the %s seen: stored, kept across a restart, and its record restores on the stored canvas", async (label, c) => {
    const dbPath = h.tempDb(), canvasId = `tree-fresh-${label.replace(/\W+/g, "-")}`, name = canvasDocName("personal", canvasId);
    const s = await h.start({ dbPath });
    const person = await h.synced(s.port, canvasId);
    const t = c.setup(person.doc);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => settled(person.provider) && holds(agent.doc, person.doc), "the canvas at the writer");
    c.change(person.doc, t);
    await until(() => settled(person.provider) && c.kept(agent.doc, t), "the change at the writer");
    const kept = clone(agent.doc);

    const out = exactRemove(agent, c.targets(t));
    expect(out.removed).toEqual(c.targets(t));
    const gone = (d: Y.Doc) => c.targets(t).every((id) => art(d, id) === undefined && sec(d, id) === undefined);
    await until(() => settled(agent.provider) && gone(liveDoc(s, name)), "the removal stored");
    expect(agent.closes).toEqual([]);
    expect(readStoredDoc(s.db, name, gone)).toBe(true);

    for (const p of [agent.provider, person.provider]) p.destroy();
    await s.stop();
    expect(readStoredDoc(dbPath, name, gone)).toBe(true);
    const again = await h.start({ dbPath }), fresh = await h.synced(again.port, canvasId);
    expect(gone(fresh.doc)).toBe(true);
    const restored = clone(fresh.doc);
    expect(restoreRemovedNodes(restored, out.inverse, A).status).toBe("restored");
    expect(c.kept(restored, t)).toBe(true);
    expect(c.kept(kept, t)).toBe(true);
  });
});
