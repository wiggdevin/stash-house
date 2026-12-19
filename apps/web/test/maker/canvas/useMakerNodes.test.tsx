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
afterEach(() => { cleanup(); vi.restoreAllMocks(); doc.destroy(); });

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
  it("publishes peer edits, local undo, and peer frame removal", () => {
    const f1 = frame(), f2 = frame(1300), l1 = textLayer(f1);
    const panelId = pinLivePanel(doc, { libraryId: "chat", version: 1, source: 'root = Text("Draft")', targetIds: [f1], x: 900, y: 0 }, LOCAL);
    const undo = createUndoManager(doc);
    const { result } = renderHook(() => ({ maker: useMakerNodes(doc), panels: useLivePanels(doc) }));

    editFromPeer((peer) => { rename(peer, f1, "Publish", LOCAL); setText(peer, l1, "Ready", LOCAL); setLivePanelState(peer, panelId, { approved: true }, LOCAL); });
    expect(result.current.maker.frames[0]).toMatchObject({ id: f1, name: "Publish" });
    expect(result.current.maker.children.get(f1)).toMatchObject([{ id: l1, text: "Ready" }]);
    expect(result.current.panels).toMatchObject([{ id: panelId, state: { approved: true } }]);

    act(() => setText(doc, l1, "Edited", LOCAL));
    expect(result.current.maker.children.get(f1)).toMatchObject([{ id: l1, text: "Edited" }]);
    act(() => { undo.undo(); });
    expect(result.current.maker.children.get(f1)).toMatchObject([{ id: l1, text: "Ready" }]);

    editFromPeer((peer) => remove(peer, [f1], LOCAL));
    expect(result.current.maker.frames.map(({ id }) => id)).toEqual([f2]);
    expect(result.current.maker.children.has(f1)).toBe(false);
  });

  it("publishes card/layer membership changes and skips frame reads during card-only moves", () => {
    const f1 = frame(), nodeId = card();
    frame(1300);
    const { result } = renderHook(() => useMakerNodes(doc));
    const initial = result.current;
    const frameReads = vi.spyOn(artboard(f1), "toJSON");

    act(() => { for (let i = 1; i <= 10; i++) setBounds(doc, nodeId, { left: 1600 + i }, LOCAL); });
    expect(artboard(nodeId).get("left")).toBe(1610);
    expect(frameReads).toHaveBeenCalledTimes(0);
    expect(result.current).toBe(initial);

    changeMembership(planCardToLayer(doc, nodeId, f1, image));
    expect(result.current.children.get(f1)).toMatchObject([{ id: nodeId, type: "layer", parentId: f1 }]);
    expect(result.current.byId.has(nodeId)).toBe(true);
    changeMembership(planLayerToCard(doc, nodeId, image, cache));
    expect(result.current.children.get(f1)).toEqual([]);
    expect(result.current.byId.has(nodeId)).toBe(false);
  });
});
