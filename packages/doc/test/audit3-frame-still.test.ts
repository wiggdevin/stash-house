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

describe("opus-doc-sync-r2-1: a still or a generation landing on a full frame", () => {
  it("landGeneration answers 'full' instead of throwing", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 1080, height: 1350, name: "Plain" }, U);
    fill(doc, f, FRAME_CHILDREN_MAX);
    const t = generationTarget(doc, f);
    if (!t.ok) throw new Error(t.reason);
    expect(landGeneration(doc, { frameId: f, state: t.state, item: image("u_1"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/full/) });
  });
  it("setShotStill answers 'full' for a shot with no still", () => {
    const doc = createCanvasDoc();
    const SB = "m_" + "a".repeat(32);
    const f = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, U);
    setFrameMake(doc, f, SB, U);
    fill(doc, f, FRAME_CHILDREN_MAX);
    expect(setShotStill(doc, SB, f, image("u_2"))).toEqual({ ok: false, reason: expect.stringMatching(/full/) });
  });
});
