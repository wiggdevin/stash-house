import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { cardRows, LivePanelNodeSchema } from "@stash/schema";
import {
  addCard, addCardRow, addShape, addText, agentEditRefusal, agentPlaceItem,
  createCanvasDoc, createFrame, createSection, duplicateNodes, entityProblem, explode,
  frameChildren, getCard, getFrame, getLivePanel, getNodeSnapshots, groupNodes, moveBy,
  pinLivePanel, pinWidgetPanel, placeItem, removeNodesAutonomously, removeOwnNodes, rename,
  restoreNodeSnapshots, setLocked, setNodeTransform, setStyle, setText, updateLivePanel,
} from "../src/index.ts";
import { art, arts, gateOf, secs, U, valid } from "./helpers.ts";
import { fitBox, groupExtent, parentIndex } from "../src/group-bounds.ts";

const A = "agent:owner" as const;
const B = "agent:connect" as const;

describe("mutable LivePanelNode & widget panels", () => {
  it("pins widget panels, mutates title/artifactId/props/state/size, and preserves sync-gate immutability", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0 }, U);

    const widgetId = pinWidgetPanel(doc, {
      title: "Brand Tokens",
      artifactId: "art_tokens_v1",
      props: { accent: "#ff4400", cols: 3, tags: ["brand", "v1"] },
      x: 500,
      y: 120,
      width: 420,
      height: 340,
      targetIds: [frame],
    }, A);

    const created = getLivePanel(doc, widgetId)!;
    expect(LivePanelNodeSchema.safeParse(created).success).toBe(true);
    expect(entityProblem("artboards", widgetId, created)).toBeNull();
    expect(created).toMatchObject({
      type: "live-panel",
      name: "Brand Tokens",
      title: "Brand Tokens",
      artifactId: "art_tokens_v1",
      libraryId: "widget",
      version: 1,
      source: "widget:art_tokens_v1",
      targetIds: [frame],
      props: { accent: "#ff4400", cols: 3, tags: ["brand", "v1"] },
      state: {},
      left: 500,
      top: 120,
      width: 420,
      height: 340,
      createdBy: A,
    });

    // Mutating title, artifactId, props, state, and size passes sync gate and updates node.
    expect(gateOf(doc, (d) => {
      const ok = updateLivePanel(d, widgetId, {
        title: "Brand Tokens v2",
        artifactId: "art_tokens_v2",
        props: { accent: "#00aa88", cols: 4, nested: { dense: true } },
        state: { activeTab: "colors", pinned: true },
        width: 480,
        height: 360,
      }, A);
      expect(ok).toBe(true);
    })).toBeNull();

    expect(updateLivePanel(doc, widgetId, {
      title: "Brand Tokens v2",
      artifactId: "art_tokens_v2",
      props: { accent: "#00aa88", cols: 4, nested: { dense: true } },
      state: { activeTab: "colors", pinned: true },
      width: 480,
      height: 360,
    }, A)).toBe(true);

    const updated = getLivePanel(doc, widgetId)!;
    expect(updated).toMatchObject({
      name: "Brand Tokens v2",
      title: "Brand Tokens v2",
      artifactId: "art_tokens_v2",
      source: "widget:art_tokens_v1",
      props: { accent: "#00aa88", cols: 4, nested: { dense: true } },
      state: { activeTab: "colors", pinned: true },
      width: 480,
      height: 360,
    });

    // No-op returns false; custom name is preserved when title changes.
    expect(updateLivePanel(doc, widgetId, { title: "Brand Tokens v2" }, A)).toBe(false);
    rename(doc, widgetId, "Pinned Sidebar", U);
    expect(updateLivePanel(doc, widgetId, { title: "Brand Tokens v3" }, A)).toBe(true);
    expect(getLivePanel(doc, widgetId)).toMatchObject({ name: "Pinned Sidebar", title: "Brand Tokens v3" });

    // Locked widget refuses updateLivePanel cleanly.
    setLocked(doc, [widgetId], true, U);
    expect(updateLivePanel(doc, widgetId, { title: "Should Skip" }, A)).toBe(false);
    expect(getLivePanel(doc, widgetId)!.title).toBe("Brand Tokens v3");
    setLocked(doc, [widgetId], false, U);

    // Sync gate still blocks mutating immutable identity/source/target fields and rejects non-finite props.
    for (const [k, v] of [["libraryId", "chat"], ["version", 2], ["source", "widget:other"], ["targetIds", []]] as const) {
      expect(gateOf(doc, (d) => arts(d).get(widgetId)!.set(k, v))).toMatch(new RegExp(`${k} of a pinned panel`));
    }
    expect(gateOf(doc, (d) => arts(d).get(widgetId)!.set("props", { bad: Number.NaN }))).toMatch(/finite/);
    expect(() => updateLivePanel(doc, widgetId, { props: { bad: Infinity } }, A)).toThrow(/finite/);
    expect(() => updateLivePanel(doc, widgetId, { width: 0 }, A)).toThrow(/positive/);
    expect(() => pinWidgetPanel(doc, { title: "Bad", artifactId: "", x: 0, y: 0 }, A)).toThrow();
    expect(valid(doc)).toBeNull();
  });

  it("refits auto-fit groups when updateLivePanel resizes a widget and supports widget fields on pinLivePanel", () => {
    const doc = createCanvasDoc();
    const w = pinWidgetPanel(doc, { title: "Metrics", artifactId: "art_m1", x: 0, y: 0, width: 300, height: 200 }, U);
    const other = placeItem(doc, { itemId: "img-1", itemKind: "image", x: 1000, y: 0, width: 200, height: 100 }, U);
    const g = groupNodes(doc, [w, other], "Dash", U);
    updateLivePanel(doc, w, { width: 500, height: 400 }, U);
    const s = secs(doc).get(g)!.toJSON();
    expect({ left: s.left, top: s.top, width: s.width, height: s.height }).toEqual(fitBox(groupExtent(doc, g, parentIndex(doc))!));

    const lp = pinLivePanel(doc, {
      libraryId: "chat", version: 1, source: 'root = Text("Hi")', targetIds: [],
      x: 200, y: 400, title: "Hybrid", artifactId: "art_hybrid", props: { mode: "compact" },
    }, A);
    expect(getLivePanel(doc, lp)).toMatchObject({ title: "Hybrid", artifactId: "art_hybrid", props: { mode: "compact" }, createdBy: A });
  });
});

describe("owner autonomy on agentEditRefusal & removeNodesAutonomously", () => {
  it("allows editing any unlocked node when ownerAutonomy is true while keeping locks and default refusal intact", () => {
    const doc = createCanvasDoc();
    const humanItem = placeItem(doc, { itemId: "h1", itemKind: "image", x: 0, y: 0 }, U);
    const lockedItem = placeItem(doc, { itemId: "h2", itemKind: "image", x: 400, y: 0 }, U);
    setLocked(doc, [lockedItem], true, U);
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 1200, y: 0 }, U);
    const layer = addText(doc, { frameId: frame, text: "Human", width: 200, height: 50 }, U);
    const lockedFrame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 3000, y: 0 }, U);
    const layerInLockedFrame = addText(doc, { frameId: lockedFrame, text: "Inside Locked", width: 200, height: 50 }, U);
    setLocked(doc, [lockedFrame], true, U);
    const sec = createSection(doc, { left: 0, top: 2000, name: "Human Section" }, U);

    // Connect / default (ownerAutonomy = false): human unselected nodes refused.
    expect(agentEditRefusal(doc, humanItem, B, [])).toMatch(/not made by this agent/);
    expect(agentEditRefusal(doc, layer, B, [])).toMatch(/not made by this agent/);
    expect(agentEditRefusal(doc, sec, B, [])).toMatch(/not made by this agent/);
    expect(agentEditRefusal(doc, humanItem, B, [], undefined, false)).toMatch(/not made by this agent/);

    // Trusted owner in-app agent (ownerAutonomy = true) via positional arg OR options object.
    expect(agentEditRefusal(doc, humanItem, A, [], undefined, true)).toBeNull();
    expect(agentEditRefusal(doc, layer, A, [], undefined, true)).toBeNull();
    expect(agentEditRefusal(doc, sec, A, [], { ownerAutonomy: true })).toBeNull();
    expect(agentEditRefusal(doc, frame, A, [], [frame], true)).toBeNull();

    // Locked nodes & layers inside locked frames remain refused even with ownerAutonomy = true.
    expect(agentEditRefusal(doc, lockedItem, A, [], undefined, true)).toBe(`node ${lockedItem} is locked`);
    expect(agentEditRefusal(doc, lockedFrame, A, [], { ownerAutonomy: true })).toBe(`node ${lockedFrame} is locked`);
    expect(agentEditRefusal(doc, layerInLockedFrame, A, [], undefined, true)).toBe(`node ${layerInLockedFrame} is in locked frame ${lockedFrame}`);
    expect(agentEditRefusal(doc, "missing", A, [], undefined, true)).toBe("node missing not found");

    // Agent-created or user-selected layers inside a locked frame are STILL refused (locked-frame check runs before ownership/selection early return).
    const agentLockedFrame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 5000, y: 0 }, A);
    const agentLayerInLockedFrame = addText(doc, { frameId: agentLockedFrame, text: "Mine In Locked", width: 200, height: 50 }, A);
    setLocked(doc, [agentLockedFrame], true, U);
    expect(agentEditRefusal(doc, agentLayerInLockedFrame, A, [])).toBe(`node ${agentLayerInLockedFrame} is in locked frame ${agentLockedFrame}`);
    expect(agentEditRefusal(doc, agentLayerInLockedFrame, A, [agentLayerInLockedFrame])).toBe(`node ${agentLayerInLockedFrame} is in locked frame ${agentLockedFrame}`);
    expect(agentEditRefusal(doc, layerInLockedFrame, B, [layerInLockedFrame], [lockedFrame])).toBe(`node ${layerInLockedFrame} is in locked frame ${lockedFrame}`);
  });

  it("removeNodesAutonomously captures section members in snapshots so restoreNodeSnapshots re-parents them to the section", () => {
    const doc = createCanvasDoc();
    const m1 = placeItem(doc, { itemId: "s1", itemKind: "image", x: 0, y: 0 }, U);
    const m2 = placeItem(doc, { itemId: "s2", itemKind: "image", x: 400, y: 0 }, U);
    const sec = groupNodes(doc, [m1, m2], "Hero Row", U);
    expect(art(doc, m1)?.parentId).toBe(sec);
    expect(art(doc, m2)?.parentId).toBe(sec);

    const out = removeNodesAutonomously(doc, [sec], A, { ownerAutonomy: true });
    expect(out.removed).toEqual([sec]);
    expect(out.refused).toEqual([]);
    // Section is deleted and members are unparented on canvas, while snapshots captured both section and members
    expect(secs(doc).get(sec)).toBeUndefined();
    expect(art(doc, m1)?.parentId).toBeNull();
    expect(art(doc, m2)?.parentId).toBeNull();
    expect(out.snapshots.map((s) => s.id).sort()).toEqual([m1, m2, sec].sort());

    // Restoring snapshots brings back the section and re-attaches both members to it
    expect(gateOf(doc, (d) => void restoreNodeSnapshots(d, out.snapshots, A))).toBeNull();
    restoreNodeSnapshots(doc, out.snapshots, A);
    expect(secs(doc).get(sec)?.toJSON()).toMatchObject({ id: sec, name: "Hero Row" });
    expect(art(doc, m1)?.parentId).toBe(sec);
    expect(art(doc, m2)?.parentId).toBe(sec);
    expect(valid(doc)).toBeNull();
  });

  it("removeNodesAutonomously deletes unlocked human nodes with undo snapshots, respects locks, and supports forceUnlocked", () => {
    const doc = createCanvasDoc();
    const human = placeItem(doc, { itemId: "h1", itemKind: "image", x: 0, y: 0 }, U);
    const mine = agentPlaceItem(doc, { itemId: "m1", itemKind: "image", x: 400, y: 0 }, A);
    const locked = placeItem(doc, { itemId: "l1", itemKind: "image", x: 800, y: 0 }, U);
    setLocked(doc, [locked], true, U);
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 2000, y: 0 }, U);
    const child = addShape(doc, { frameId: frame, shape: "rect", width: 100, height: 100 }, U);
    const kit = placeItem(doc, { itemId: "kit-1", itemKind: "brand-guideline", x: 4000, y: 0, parts: ["palette", "pages[0]"] }, U);
    const parts = explode(doc, kit, U);

    // Without ownerAutonomy, refuses human nodes just like removeOwnNodes.
    const restricted = removeNodesAutonomously(doc, [human, mine, locked], A);
    expect(restricted.removed).toEqual([mine]);
    expect(restricted.refused.sort()).toEqual([human, locked].sort());
    expect(restricted.snapshots.map((s) => s.id)).toEqual([mine]);
    expect(art(doc, mine)).toBeUndefined();

    // Restore mine cleanly via snapshots.
    restoreNodeSnapshots(doc, restricted.snapshots, A);
    expect(art(doc, mine)).toMatchObject({ id: mine, itemId: "m1", createdBy: A });

    // Keep removeOwnNodes intact.
    expect(removeOwnNodes(doc, [human], A)).toEqual({ removed: [], refused: [human], cascaded: [] });

    // With ownerAutonomy: true, deletes unlocked human nodes + cascades, refuses locked.
    const auto = removeNodesAutonomously(doc, [human, frame, kit, locked, "nope"], A, { ownerAutonomy: true });
    expect(auto.removed.sort()).toEqual([human, frame, kit].sort());
    expect(auto.refused.sort()).toEqual([locked, "nope"].sort());
    expect(auto.cascaded.sort()).toEqual([child, ...parts].sort());
    expect(auto.snapshots.map((s) => s.id).sort()).toEqual([human, frame, kit, child, ...parts].sort());
    expect(art(doc, human)).toBeUndefined();
    expect(getFrame(doc, frame)).toBeNull();
    expect(art(doc, child)).toBeUndefined();
    expect(art(doc, locked)).toBeDefined();

    // 1-click Undo restores all deleted nodes and cascaded children, passing sync gate.
    expect(gateOf(doc, (d) => void restoreNodeSnapshots(d, auto.snapshots, A))).toBeNull();
    restoreNodeSnapshots(doc, auto.snapshots, A);
    expect(art(doc, human)).toMatchObject({ id: human, itemId: "h1" });
    expect(getFrame(doc, frame)).not.toBeNull();
    expect(frameChildren(doc, frame).map((c) => c.id)).toEqual([child]);
    for (const p of parts) expect(art(doc, p)).toBeDefined();

    // forceUnlocked deletes locked node too and snapshots preserve locked: true for restore.
    const forced = removeNodesAutonomously(doc, [locked], A, { ownerAutonomy: true, forceUnlocked: true });
    expect(forced.removed).toEqual([locked]);
    expect(art(doc, locked)).toBeUndefined();
    expect(forced.snapshots[0]?.data.locked).toBe(true);
    restoreNodeSnapshots(doc, forced.snapshots, A);
    expect(art(doc, locked)).toMatchObject({ id: locked, locked: true });
    expect(valid(doc)).toBeNull();
  });
});

describe("setNodeTransform, duplicateNodes & snapshot restore", () => {
  it("setNodeTransform updates angle/scaleX/scaleY, respects locks, refits groups, and passes sync gate", () => {
    const doc = createCanvasDoc();
    const item = placeItem(doc, { itemId: "t1", itemKind: "image", x: 100, y: 100, width: 200, height: 100 }, U);
    const other = placeItem(doc, { itemId: "t2", itemKind: "image", x: 1000, y: 100, width: 200, height: 100 }, U);
    const g = groupNodes(doc, [item, other], "G", U);

    expect(gateOf(doc, (d) => setNodeTransform(d, item, { angle: 35, scaleX: 1.5, scaleY: 2 }, A))).toBeNull();
    setNodeTransform(doc, item, { angle: 35, scaleX: 1.5, scaleY: 2 }, A);
    expect(art(doc, item)).toMatchObject({ angle: 35, scaleX: 1.5, scaleY: 2 });
    const s = secs(doc).get(g)!.toJSON();
    expect({ left: s.left, top: s.top, width: s.width, height: s.height }).toEqual(fitBox(groupExtent(doc, g, parentIndex(doc))!));

    setLocked(doc, [item], true, U);
    setNodeTransform(doc, item, { angle: 90 }, A);
    expect(art(doc, item)!.angle).toBe(35);

    expect(() => setNodeTransform(doc, item, { angle: Number.NaN }, A)).toThrow(/angle/);
    expect(() => setNodeTransform(doc, item, { scaleX: 2e4 }, A)).toThrow(/scaleX/);
    expect(() => setNodeTransform(doc, "missing", { angle: 10 }, A)).toThrow(/not found/);
  });

  it("duplicateNodes duplicates items, frames + layers, and widgets with default and custom dx/dy", () => {
    const doc = createCanvasDoc();
    const item = placeItem(doc, { itemId: "d1", itemKind: "image", x: 100, y: 200, width: 200, height: 150 }, U);
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 1000, y: 500 }, U);
    const txt = addText(doc, { frameId: frame, x: 20, y: 30, width: 300, height: 60, text: "Hello" }, U);
    const txtBefore = art(doc, txt)!;

    // Default dx = 40, dy = 40
    const [itemCopy] = duplicateNodes(doc, [item], A);
    expect(art(doc, itemCopy!)).toMatchObject({ left: 140, top: 240, createdBy: A });

    // Custom dx, dy (including negative dy) on frame + child layer
    expect(gateOf(doc, (d) => void duplicateNodes(d, [frame], A, 120, -60))).toBeNull();
    const [frameCopy] = duplicateNodes(doc, [frame], A, 120, -60);
    const fc = getFrame(doc, frameCopy!)!;
    expect(fc).toMatchObject({ left: 1120, top: 440, createdBy: A });
    const copiedChildren = frameChildren(doc, frameCopy!);
    expect(copiedChildren).toHaveLength(1);
    expect(copiedChildren[0]).toMatchObject({
      parentId: frameCopy,
      left: txtBefore.left + 120,
      top: txtBefore.top - 60,
      createdBy: A,
    });
    expect(valid(doc)).toBeNull();
  });

  it("getNodeSnapshots & restoreNodeSnapshots undo multi-node edits across frames, layers, cards, widgets, and sections", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Hero" }, U);
    const txt = addText(doc, { frameId: frame, width: 300, height: 60, text: "Original" }, U);
    const card = addCard(doc, { cardKind: "checklist", title: "Tasks", x: 1200, y: 0 }, U);
    const row1 = addCardRow(doc, card, { text: "First" }, U);
    const widget = pinWidgetPanel(doc, { title: "Picker", artifactId: "art_p1", props: { step: 1 }, x: 1800, y: 0 }, U);
    const sec = createSection(doc, { left: 2500, top: 0, name: "Stage" }, U);

    const snaps = getNodeSnapshots(doc, [frame, txt, card, widget, sec, "missing", frame]);
    expect(snaps).toHaveLength(5);

    // Agent makes sweeping changes across all node types.
    moveBy(doc, [frame], 200, -100, A);
    setText(doc, txt, "Agent Rewrote", A);
    setStyle(doc, [txt], { color: "#ff0000" }, A);
    setNodeTransform(doc, txt, { angle: 15 }, A);
    const row2 = addCardRow(doc, card, { text: "Agent Added" }, A);
    updateLivePanel(doc, widget, { title: "Picker v2", artifactId: "art_p2", props: { step: 2 } }, A);
    rename(doc, sec, "Agent Stage", A);
    expect(cardRows(getCard(doc, card)!).map((r) => r.id)).toContain(row2);

    // 1-click Undo restores every single field cleanly and passes sync gate.
    expect(gateOf(doc, (d) => void restoreNodeSnapshots(d, snaps, A))).toBeNull();
    const restoredIds = restoreNodeSnapshots(doc, snaps, A);
    expect(restoredIds.sort()).toEqual([frame, txt, card, widget, sec].sort());

    expect(getFrame(doc, frame)).toMatchObject({ left: 0, top: 0, name: "Hero" });
    expect(art(doc, txt)).toMatchObject({ text: "Original", angle: 0 });
    expect(cardRows(getCard(doc, card)!).map((r) => r.id)).toEqual([row1]);
    expect(getLivePanel(doc, widget)).toMatchObject({ title: "Picker", artifactId: "art_p1", props: { step: 1 } });
    expect(secs(doc).get(sec)!.toJSON()).toMatchObject({ name: "Stage" });
    expect(valid(doc)).toBeNull();
  });
});
