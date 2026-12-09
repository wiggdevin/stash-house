/** Wave 2 slice 2A: live-panel ops (pin, state, targets) and how the existing ops treat a pinned panel. */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { isMakerNodeType, LivePanelNodeSchema } from "@stash/schema";
import {
  createCanvasDoc,
  createUndoManager,
  duplicate,
  entityProblem,
  getLivePanel,
  listFrames,
  listItemNodes,
  listLivePanels,
  livePanelTargets,
  LOCAL,
  moveBy,
  pinLivePanel,
  remove,
  setBounds,
  setLivePanelState,
  setLocked,
  updateProblem,
} from "../src/index.ts";
import { createFrame } from "../src/maker-ops.ts";

const SOURCE = 'root = Palette("Tide", ["#112233", "#445566"])';
const pin = (doc: Y.Doc, targetIds: string[] = ["f1"]) =>
  pinLivePanel(doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds, x: 100, y: 50, name: "Tide" }, LOCAL);

describe("live-panel ops", () => {
  it("pins one valid live-panel node that item and maker lists do not see", () => {
    const doc = createCanvasDoc();
    const id = pin(doc);
    const n = getLivePanel(doc, id)!;
    expect(LivePanelNodeSchema.safeParse(n).success).toBe(true);
    expect(entityProblem("artboards", id, n)).toBeNull();
    expect(n).toMatchObject({ type: "live-panel", left: 100, top: 50, width: 360, height: 300, targetIds: ["f1"], state: {} });
    expect(listLivePanels(doc).map((p) => p.id)).toEqual([id]);
    expect(listItemNodes(doc)).toEqual([]);
    expect(listFrames(doc)).toEqual([]);
    expect(isMakerNodeType(n.type)).toBe(false);
  });

  it("refuses a pin the sync gate would refuse", () => {
    const doc = createCanvasDoc();
    expect(() => pinLivePanel(doc, { libraryId: "Bad Id", version: 1, source: SOURCE, targetIds: [], x: 0, y: 0 }, LOCAL)).toThrow();
    expect(() => pinLivePanel(doc, { libraryId: "chat", version: 1, source: "", targetIds: [], x: 0, y: 0 }, LOCAL)).toThrow();
    expect(() => pinLivePanel(doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds: [], x: 0, y: 0, parentId: "nope" }, LOCAL)).toThrow(/section/);
    expect(() => pinLivePanel(doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds: [], x: Infinity, y: 0 }, LOCAL)).toThrow();
    expect(listLivePanels(doc)).toEqual([]);
  });

  it("a pin from a peer passes the sync gate", () => {
    const server = createCanvasDoc();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    const sv = Y.encodeStateVector(peer);
    pin(peer);
    expect(updateProblem(server, Y.encodeStateAsUpdate(peer, sv))).toBeNull();
  });

  it("sets, merges and deletes state keys; refuses a bad state; one undo step per change", () => {
    const doc = createCanvasDoc();
    const id = pin(doc);
    const undo = createUndoManager(doc, LOCAL);
    expect(setLivePanelState(doc, id, { applied: "#112233", clicks: 1 }, LOCAL)).toBe(true);
    undo.stopCapturing();
    expect(setLivePanelState(doc, id, { clicks: 2 }, LOCAL)).toBe(true);
    expect(getLivePanel(doc, id)!.state).toEqual({ applied: "#112233", clicks: 2 });
    expect(setLivePanelState(doc, id, { clicks: 2 }, LOCAL)).toBe(false);
    expect(() => setLivePanelState(doc, id, { "bad key": 1 } as never, LOCAL)).toThrow();
    expect(() => setLivePanelState(doc, id, { nested: { a: 1 } } as never, LOCAL)).toThrow();
    undo.undo();
    expect(getLivePanel(doc, id)!.state).toEqual({ applied: "#112233", clicks: 1 });
    expect(setLivePanelState(doc, id, { applied: undefined }, LOCAL)).toBe(true);
    expect(getLivePanel(doc, id)!.state).toEqual({ clicks: 1 });
  });

  it("a locked panel keeps its state", () => {
    const doc = createCanvasDoc();
    const id = pin(doc);
    setLocked(doc, [id], true, LOCAL);
    expect(setLivePanelState(doc, id, { clicks: 1 }, LOCAL)).toBe(false);
    expect(getLivePanel(doc, id)!.state).toEqual({});
  });

  it("reports targets deleted since the pin", () => {
    const doc = createCanvasDoc();
    const f = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const id = pin(doc, [f, "gone"]);
    expect(livePanelTargets(doc, id)).toEqual({ live: [f], missing: ["gone"] });
    remove(doc, [f], LOCAL);
    expect(livePanelTargets(doc, id)).toEqual({ live: [], missing: [f, "gone"] });
    // The panel itself stays when its target goes.
    expect(getLivePanel(doc, id)).not.toBeNull();
  });

  it("moves, resizes, duplicates and deletes like other nodes", () => {
    const doc = createCanvasDoc();
    const id = pin(doc);
    moveBy(doc, [id], 10, -5, LOCAL);
    setBounds(doc, id, { width: 400, height: 320 }, LOCAL);
    expect(getLivePanel(doc, id)).toMatchObject({ left: 110, top: 45, width: 400, height: 320 });
    const [copy] = duplicate(doc, [id], LOCAL);
    expect(getLivePanel(doc, copy!)).toMatchObject({ source: SOURCE, targetIds: ["f1"], name: "Tide (copy)" });
    remove(doc, [id, copy!], LOCAL);
    expect(listLivePanels(doc)).toEqual([]);
  });
});

describe("live panels stay out of maker ops and export", () => {
  it("are never a frame's child, so frame export and frame copy leave them out", async () => {
    const { frameChildren, applyPalette } = await import("../src/maker-ops.ts");
    const { copyNodes } = await import("../src/ops.ts");
    const doc = new Y.Doc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, LOCAL);
    const id = pinLivePanel(doc, { libraryId: "chat", version: 1, source: SOURCE, targetIds: [frame], x: 900, y: 0 }, LOCAL);
    applyPalette(doc, frame, ["#112233"], { addSwatches: true }, LOCAL);
    expect(frameChildren(doc, frame).map((n) => n.id)).not.toContain(id);
    expect(copyNodes(doc, [frame]).artboards.map((n) => n.id)).not.toContain(id);
    expect(isMakerNodeType(getLivePanel(doc, id)!.type)).toBe(false);
  });
});
