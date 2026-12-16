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

describe("neon-doc-sync-r1-5: __proto__ on live panels and checklist rows", () => {
  it("refuses a __proto__ key on a live panel's shared map", () => {
    const base = createCanvasDoc();
    const panel = pinLivePanel(base, { libraryId: "syn-lib", version: 1, source: "export default 1", targetIds: [], x: 0, y: 0 }, U);
    expect(gateOf(base, (d) => arts(d).get(panel)!.set("__proto__", "x".repeat(64)))).toMatch(/__proto__/);
  });
  it("refuses a __proto__ key on a checklist row map", () => {
    const base = createCanvasDoc();
    const c = addCard(base, { cardKind: "checklist", x: 0, y: 0 }, U);
    const row = addCardRow(base, c, { text: "Syn row" }, U);
    expect(gateOf(base, (d) => (arts(d).get(c)!.get(`row_${row}`) as Y.Map<unknown>).set("__proto__", "x".repeat(64)))).toMatch(/__proto__/);
  });
  it("still accepts ordinary panel and row edits", () => {
    const base = createCanvasDoc();
    const panel = pinLivePanel(base, { libraryId: "syn-lib", version: 1, source: "export default 1", targetIds: [], x: 0, y: 0 }, U);
    const c = addCard(base, { cardKind: "checklist", x: 900, y: 0 }, U);
    const row = addCardRow(base, c, { text: "Syn row" }, U);
    expect(gateOf(base, (d) => arts(d).get(panel)!.set("left", 40))).toBeNull();
    expect(gateOf(base, (d) => (arts(d).get(c)!.get(`row_${row}`) as Y.Map<unknown>).set("done", true))).toBeNull();
  });
});

describe("opus-doc-sync-r1-0: a nested shared type in a node key", () => {
  it("refuses a layer whose type is a Y.Text, so the frame child cap cannot be skipped", () => {
    const base = createCanvasDoc();
    const f = createFrame(base, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, U);
    fill(base, f, FRAME_CHILDREN_MAX);
    const problem = gateOf(base, (d) => {
      const proto = arts(d).get(frameChildIds(d, f)[0]!)!.toJSON() as Record<string, unknown>;
      const m = new Y.Map<unknown>();
      d.transact(() => {
        arts(d).set("syn-extra", m);
        for (const [k, v] of Object.entries({ ...proto, id: "syn-extra", orderIndex: "a0zz" })) m.set(k, k === "type" ? new Y.Text(String(v)) : v);
      });
    });
    expect(problem).not.toBeNull();
  });
  it("still accepts a card with checklist row maps", () => {
    const base = createCanvasDoc();
    const c = addCard(base, { cardKind: "checklist", x: 0, y: 0 }, U);
    expect(gateOf(base, (d) => void addCardRow(d, c, { text: "Syn row" }, U))).toBeNull();
  });
});

describe("neon-doc-sync-r1-6: a frame retyped in place", () => {
  it("refuses an update that leaves the frame's layers under a non-frame parent", () => {
    const base = createCanvasDoc();
    const f = createFrame(base, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, U);
    addText(base, { frameId: f, text: "Syn", width: 10, height: 10 }, U);
    const problem = gateOf(base, (d) => {
      const m = arts(d).get(f)!;
      d.transact(() => {
        for (const k of [...m.keys()]) if (!["id", "type", "name", "orderIndex", "parentId", "left", "top", "width", "height", "scaleX", "scaleY", "angle", "visible", "locked"].includes(k)) m.delete(k);
        m.set("type", "canvas-card");
        m.set("cardKind", "note");
        m.set("title", "");
        m.set("body", "");
      });
    });
    expect(problem).toMatch(/parentId must be a frame/);
  });
});
