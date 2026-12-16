/**
 * Bug audit 2026-12-15, wave 3 (canvas-doc batch, low and plausible findings): doc ops and the sync gate.
 * Each test names its finding id. Fixture ids and titles are synthetic.
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  LOCAL,
  SERVER,
  addCard,
  addCardRow,
  addText,
  createCanvasDoc,
  createFrame,
  duplicate,
  frameChildIds,
  generationTarget,
  getFrame,
  groupNodes,
  landGeneration,
  pinLivePanel,
  setFrameMake,
  setLocked,
  setShotStill,
  showSitePages,
  updateProblem,
  type LayerSourceItem,
} from "../src/index.ts";
import { FRAME_CHILDREN_MAX, WORLD_LIMIT } from "@stash/schema";

const U = LOCAL;
const arts = (d: Y.Doc) => d.getMap<Y.Map<unknown>>("artboards");
const peer = (base: Y.Doc, clientID = 7) => {
  const v = new Y.Doc();
  v.clientID = clientID;
  Y.applyUpdate(v, Y.encodeStateAsUpdate(base));
  return v;
};
/** What the sync gate says about `edit` made on a peer copy of `base`. */
const gateOf = (base: Y.Doc, edit: (d: Y.Doc) => void) => {
  const p = peer(base);
  edit(p);
  return updateProblem(base, Y.encodeStateAsUpdate(p, Y.encodeStateVector(base)));
};
const image = (id: string): LayerSourceItem => ({ id, kind: "image", title: id, payload: { media: { root: "store", path: `${id}/r.png` }, width: 2048, height: 1152 } });
const fill = (doc: Y.Doc, frameId: string, n: number) => {
  for (let i = 0; i < n; i++) addText(doc, { frameId, text: `t${i}`, width: 10, height: 10 }, U);
};

describe("neon-doc-sync-r1-9: showSitePages with a deleted owner group", () => {
  it("makes the views at the root when the owner's group was deleted by a peer", () => {
    const doc = createCanvasDoc();
    const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: `m_${"d".repeat(32)}` }, U);
    const g = groupNodes(doc, [owner], "Syn group", U);
    doc.getMap("sections").delete(g);
    expect(getFrame(doc, owner)!.parentId).toBe(g);
    const ids = showSitePages(doc, owner, [{ path: "index", title: "Home" }, { path: "about", title: "About" }], U);
    expect(ids).toHaveLength(1);
    expect(getFrame(doc, ids[0]!)!.parentId).toBeNull();
  });
});

describe("neon-doc-sync-r1-8 / neon-data-integrity-r1-4: duplicating a frame near the world edge", () => {
  it("keeps the copy inside WORLD_LIMIT, with its layers, and the gate accepts it", () => {
    const base = createCanvasDoc();
    const f = createFrame(base, { makeType: "ad", presetId: "custom", x: WORLD_LIMIT - 500, y: 0, width: 1080, height: 1080, name: "Edge" }, U);
    const t = addText(base, { frameId: f, text: "Syn", width: 10, height: 10 }, U);
    const p = peer(base);
    const [copy] = duplicate(p, [f], U);
    expect(getFrame(p, copy!)!.left).toBeLessThanOrEqual(WORLD_LIMIT);
    const [ct] = frameChildIds(p, copy!);
    const src = arts(p).get(t)!.toJSON() as { left: number };
    const cl = arts(p).get(ct!)!.toJSON() as { left: number };
    // The layer keeps its place in its frame.
    expect(cl.left - getFrame(p, copy!)!.left).toBeCloseTo(src.left - getFrame(p, f)!.left);
    expect(updateProblem(base, Y.encodeStateAsUpdate(p, Y.encodeStateVector(base)))).toBeNull();
  });

  it("keeps a grouped frame's layer offsets when the group is copied at the world edge (Astra review WARN 3)", () => {
    const base = createCanvasDoc();
    const f = createFrame(base, { makeType: "ad", presetId: "custom", x: WORLD_LIMIT - 500, y: 0, width: 1080, height: 1080, name: "Edge" }, U);
    const t1 = addText(base, { frameId: f, text: "One", x: 980, y: 100, width: 10, height: 10 }, U);
    const t2 = addText(base, { frameId: f, text: "Two", x: 1000, y: 100, width: 10, height: 10 }, U);
    const g = groupNodes(base, [f], "Syn group", U);
    const p = peer(base);
    const [gc] = duplicate(p, [g], U);
    const fc = [...arts(p).entries()].find(([, m]) => m.get("type") === "frame" && m.get("parentId") === gc)![0];
    const fl = (id: string) => getFrame(p, id)!.left;
    const left = (id: string) => (arts(p).get(id)!.toJSON() as { left: number }).left;
    const [c1, c2] = frameChildIds(p, fc);
    expect([left(c1!) - fl(fc), left(c2!) - fl(fc)]).toEqual([left(t1) - fl(f), left(t2) - fl(f)]);
    expect(Math.max(fl(fc), left(c1!), left(c2!))).toBeLessThanOrEqual(WORLD_LIMIT);
    expect(updateProblem(base, Y.encodeStateAsUpdate(p, Y.encodeStateVector(base)))).toBeNull();
  });
  it("keeps every layer's offset when two layers sit right of the frame's left edge (Astra review WARN 3)", () => {
    const base = createCanvasDoc();
    const f = createFrame(base, { makeType: "ad", presetId: "custom", x: WORLD_LIMIT - 1500, y: 0, width: 1080, height: 1080, name: "Edge" }, U);
    const t1 = addText(base, { frameId: f, text: "One", x: 400, y: 100, width: 10, height: 10 }, U);
    const t2 = addText(base, { frameId: f, text: "Two", x: 900, y: 100, width: 10, height: 10 }, U);
    const p = peer(base);
    const [copy] = duplicate(p, [f], U);
    const fl = (doc: Y.Doc, id: string) => getFrame(doc, id)!.left;
    const left = (id: string) => (arts(p).get(id)!.toJSON() as { left: number }).left;
    const [c1, c2] = frameChildIds(p, copy!);
    expect([left(c1!) - fl(p, copy!), left(c2!) - fl(p, copy!)]).toEqual([left(t1) - fl(p, f), left(t2) - fl(p, f)]);
    expect(Math.max(fl(p, copy!), left(c1!), left(c2!))).toBeLessThanOrEqual(WORLD_LIMIT);
    expect(updateProblem(base, Y.encodeStateAsUpdate(p, Y.encodeStateVector(base)))).toBeNull();
  });
});
