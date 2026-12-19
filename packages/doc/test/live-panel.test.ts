import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { isMakerNodeType, LivePanelNodeSchema } from "@stash/schema";
import {
  agentCreateSection, applyPalette, createCanvasDoc, createFrame, createUndoManager, duplicate,
  entityProblem, frameChildren, getLivePanel, listFrames, listItemNodes, listLivePanels, moveBy,
  pinLivePanel, remove, setBounds, setLivePanelState, setLocked, updateProblem,
} from "../src/index.ts";
import { arts, gateOf, U } from "./helpers.ts";

const SOURCE = 'root = Palette("Tide", ["#112233", "#445566"])';
const pin = (doc: Y.Doc, targetIds: string[] = ["f1"]) =>
  pinLivePanel(doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds, x: 100, y: 50, name: "Tide" }, U);

describe("live-panel ops & sync gate", () => {
  it("pins, validates, edits state with undo, respects locks, moves/duplicates/deletes & stays out of maker lists", () => {
    const doc = createCanvasDoc(), frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);
    const id = pin(doc, [frame]);
    const n = getLivePanel(doc, id)!;
    expect(LivePanelNodeSchema.safeParse(n).success).toBe(true);
    expect(entityProblem("artboards", id, n)).toBeNull();
    expect(n).toMatchObject({ type: "live-panel", left: 100, top: 50, width: 360, height: 300, targetIds: [frame], state: {} });
    expect(listLivePanels(doc).map((p) => p.id)).toEqual([id]);
    expect(listItemNodes(doc)).toEqual([]);
    expect(listFrames(doc).map((f) => f.id)).toEqual([frame]);
    expect(isMakerNodeType(n.type)).toBe(false);
    applyPalette(doc, frame, ["#112233"], { addSwatches: true }, U);
    expect(frameChildren(doc, frame).map((c) => c.id)).not.toContain(id);
    expect(() => pinLivePanel(doc, { libraryId: "Bad Id", version: 1, source: SOURCE, targetIds: [], x: 0, y: 0 }, U)).toThrow();
    expect(() => pinLivePanel(doc, { libraryId: "chat", version: 1, source: "", targetIds: [], x: 0, y: 0 }, U)).toThrow();
    expect(() => pinLivePanel(doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds: [], x: 0, y: 0, parentId: "nope" }, U)).toThrow(/section/);
    expect(() => pinLivePanel(doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds: [], x: Infinity, y: 0 }, U)).toThrow();
    const undo = createUndoManager(doc, U);
    expect(setLivePanelState(doc, id, { applied: "#112233", clicks: 1 }, U)).toBe(true);
    undo.stopCapturing();
    expect(setLivePanelState(doc, id, { clicks: 2 }, U)).toBe(true);
    expect(setLivePanelState(doc, id, { clicks: 2 }, U)).toBe(false);
    expect(() => setLivePanelState(doc, id, { "bad key": 1 } as never, U)).toThrow();
    expect(() => setLivePanelState(doc, id, { nested: { a: 1 } } as never, U)).toThrow();
    undo.undo();
    expect(getLivePanel(doc, id)!.state).toEqual({ applied: "#112233", clicks: 1 });
    expect(setLivePanelState(doc, id, { applied: undefined }, U)).toBe(true);
    expect(getLivePanel(doc, id)!.state).toEqual({ clicks: 1 });
    setLocked(doc, [id], true, U);
    expect(setLivePanelState(doc, id, { clicks: 9 }, U)).toBe(false);
    setLocked(doc, [id], false, U);
    moveBy(doc, [id], 10, -5, U);
    setBounds(doc, id, { width: 400, height: 320 }, U);
    expect(getLivePanel(doc, id)).toMatchObject({ left: 110, top: 45, width: 400, height: 320 });
    const [copy] = duplicate(doc, [id], U);
    expect(getLivePanel(doc, copy!)).toMatchObject({ source: SOURCE, targetIds: [frame], name: "Tide (copy)" });
    remove(doc, [frame], U);
    expect(getLivePanel(doc, id)).not.toBeNull();
    remove(doc, [id, copy!], U);
    expect(listLivePanels(doc)).toEqual([]);
  });
  it("sync gate validates schema, immutable fields, section parents and rejects bad updates", () => {
    const raw = (id: string, parentId: string | null) => ({
      id, type: "live-panel", name: "Brief", orderIndex: "a0", parentId, left: 0, top: 0, width: 320, height: 240,
      scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, libraryId: "ad", version: 1, source: SOURCE, targetIds: ["f1"], state: { headline: "Spring" },
    });
    expect(entityProblem("artboards", "lp1", raw("lp1", null))).toBeNull();
    expect(entityProblem("artboards", "lp1", { ...raw("lp1", null), source: "" })).toMatch(/source/);
    expect(entityProblem("artboards", "lp1", { ...raw("lp1", null), state: { a: { nested: true } } })).toMatch(/state/);
    expect(entityProblem("artboards", "lp1", { ...raw("lp1", null), orderIndex: "!!" })).toMatch(/orderIndex/);
    expect(entityProblem("artboards", "lp1", { ...raw("lp1", null), extra: "x" })).not.toBeNull();
    const server = createCanvasDoc();
    expect(gateOf(server, (p) => pin(p))).toBeNull();
    const id = pin(server);
    for (const [k, v] of [["source", 'root = Brief("X")'], ["libraryId", "board"], ["version", 2], ["targetIds", ["f2"]]] as const) {
      expect(gateOf(server, (p) => arts(p).get(id)!.set(k, v))).toMatch(new RegExp(`${k} of a pinned panel`));
    }
    expect(gateOf(server, (p) => arts(p).get(id)!.set("state", { headline: "Summer" }))).toBeNull();
    expect(gateOf(server, (p) => arts(p).get(id)!.set("left", 40))).toBeNull();
    const sec = agentCreateSection(server, { name: "S", x: 0, y: 0 }, "agent:chat");
    const addRaw = (v: Record<string, unknown>) => gateOf(server, (p) => {
      const m = new Y.Map<unknown>();
      for (const [k, val] of Object.entries(v)) m.set(k, val);
      p.getMap("artboards").set(v.id as string, m);
    });
    expect(addRaw(raw("lp2", sec))).toBeNull();
    expect(addRaw(raw("lp3", "missing"))).toMatch(/live panel's parent must be a section/);
    void updateProblem;
  });
});
