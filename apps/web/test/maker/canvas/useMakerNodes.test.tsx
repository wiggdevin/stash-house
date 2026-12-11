import { act, cleanup, renderHook } from "@testing-library/react";
import {
  addText, applyMembership, createCanvasDoc, createFrame, createUndoManager, LOCAL, orderMembership, pinLivePanel,
  placeItem, planCardToLayer, planLayerToCard, remove, rename, setBounds, setLivePanelState, setText, type MembershipStep,
} from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { cacheFromSummary, summaryFromItem } from "@/canvas/summary";
import { useLivePanels } from "@/genui/canvas/useLivePanels";
import { useMakerNodes } from "@/maker-canvas/useMakerNodes";

let doc: Y.Doc;
beforeEach(() => { doc = createCanvasDoc(); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  doc.destroy();
});

const frame = (x = 0) => createFrame(doc, { makeType: "ad", presetId: "ad-square", x, y: 0 }, LOCAL);
const textLayer = (frameId: string) => addText(doc, { frameId, width: 160, height: 60, text: "Draft" }, LOCAL);
const image = FIXTURES.image;
const cache = cacheFromSummary(summaryFromItem(image));
const card = () => placeItem(doc, { itemId: image.id, itemKind: image.kind, x: 1600, y: 0, cache }, LOCAL);
const artboard = (id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)!;

function editFromPeer(edit: (peer: Y.Doc) => void) {
  const peer = createCanvasDoc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  edit(peer);
  const update = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc));
  peer.destroy();
  act(() => Y.applyUpdate(doc, update));
}

function changeMembership(step: MembershipStep | string) {
  if (typeof step === "string") throw new Error(step);
  const plan = orderMembership(doc, [step]);
  if (typeof plan === "string") throw new Error(plan);
  act(() => applyMembership(doc, plan, LOCAL));
}

describe("useMakerNodes", () => {
  it("publishes peer edits to a frame, its layer, and its pinned panel", () => {
    const frameId = frame();
    const layerId = textLayer(frameId);
    const panelId = pinLivePanel(doc, {
      libraryId: "chat", version: 1, source: 'root = Text("Draft")', targetIds: [frameId], x: 900, y: 0,
    }, LOCAL);
    const { result } = renderHook(() => ({ maker: useMakerNodes(doc), panels: useLivePanels(doc) }));

    editFromPeer((peer) => {
      rename(peer, frameId, "Publish", LOCAL);
      setText(peer, layerId, "Ready", LOCAL);
      setLivePanelState(peer, panelId, { approved: true }, LOCAL);
    });

    expect(result.current.maker.frames).toMatchObject([{ id: frameId, name: "Publish" }]);
    expect(result.current.maker.children.get(frameId)).toMatchObject([{ id: layerId, text: "Ready" }]);
    expect(result.current.panels).toMatchObject([{ id: panelId, state: { approved: true } }]);
  });

  it("publishes a layer edit and its undo", () => {
    const frameId = frame();
    const layerId = textLayer(frameId);
    const undo = createUndoManager(doc);
    const { result } = renderHook(() => useMakerNodes(doc));

    act(() => setText(doc, layerId, "Edited", LOCAL));
    expect(result.current.children.get(frameId)).toMatchObject([{ id: layerId, text: "Edited" }]);
    act(() => { undo.undo(); });
    expect(result.current.children.get(frameId)).toMatchObject([{ id: layerId, text: "Draft" }]);
  });

  it("publishes a card becoming a layer on drop and leaving the frame", () => {
    const frameId = frame();
    const nodeId = card();
    const { result } = renderHook(() => useMakerNodes(doc));

    changeMembership(planCardToLayer(doc, nodeId, frameId, image));
    expect(result.current.children.get(frameId)).toMatchObject([{ id: nodeId, type: "layer", parentId: frameId }]);
    expect(result.current.byId.has(nodeId)).toBe(true);

    changeMembership(planLayerToCard(doc, nodeId, image, cache));
    expect(result.current.children.get(frameId)).toEqual([]);
    expect(result.current.byId.has(nodeId)).toBe(false);
  });

  it("removes a peer-deleted frame and its children from the maker snapshot", () => {
    const frameId = frame();
    const layerId = textLayer(frameId);
    const otherFrameId = frame(1300);
    const { result } = renderHook(() => useMakerNodes(doc));
    expect(result.current.children.get(frameId)).toMatchObject([{ id: layerId }]);

    editFromPeer((peer) => remove(peer, [frameId], LOCAL));

    expect(result.current.frames.map(({ id }) => id)).toEqual([otherFrameId]);
    expect(result.current.children.has(frameId)).toBe(false);
    expect([...result.current.byId.keys()]).toEqual([otherFrameId]);
  });

  it("does not serialize frame nodes during ten moves of a loose card", () => {
    const frameId = frame();
    frame(1300);
    const cardId = card();
    const { result } = renderHook(() => useMakerNodes(doc));
    const initial = result.current;
    const frameReads = vi.spyOn(artboard(frameId), "toJSON");

    act(() => {
      for (let i = 1; i <= 10; i++) setBounds(doc, cardId, { left: 1600 + i }, LOCAL);
    });

    expect(artboard(cardId).get("left")).toBe(1610);
    expect(frameReads).toHaveBeenCalledTimes(0);
    expect(result.current).toBe(initial);
  });
});
