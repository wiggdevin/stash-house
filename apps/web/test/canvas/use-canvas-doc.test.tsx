import { createCanvasDoc, LOCAL, listItemNodes, ops } from "@stash/doc";
import { cleanup, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { loadOfflineState, saveOfflineState, useItemNodes } from "@/canvas/useCanvasDoc";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

it("Google mode never touches the browser canvas cache",()=>{
  const get=vi.spyOn(Storage.prototype,"getItem");
  const set=vi.spyOn(Storage.prototype,"setItem");
  const doc=createCanvasDoc();
  try {
    expect(loadOfflineState("workspace:west:project:one","google")).toBeNull();
    saveOfflineState("workspace:west:project:one",doc,"google");
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  } finally { get.mockRestore(); set.mockRestore(); doc.destroy(); }
});

describe("offline canvas state", () => {
  it("keeps the doc state in this browser and gives it back", () => {
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0, cache: { title: "a" } }, LOCAL);
    expect(loadOfflineState("c1")).toBeNull();
    saveOfflineState("c1", doc);
    const state = loadOfflineState("c1");
    expect(state).not.toBeNull();
    const copy = createCanvasDoc();
    Y.applyUpdate(copy, state!);
    expect(listItemNodes(copy).map((n) => n.itemId)).toEqual(["a"]);
  });

  it("keeps edits from both tabs when they save the same canvas while offline", () => {
    const firstTab = createCanvasDoc();
    const secondTab = createCanvasDoc();
    ops.placeItem(firstTab, { itemId: "first", itemKind: "image", x: 0, y: 0 }, LOCAL);
    ops.placeItem(secondTab, { itemId: "second", itemKind: "image", x: 300, y: 0 }, LOCAL);

    saveOfflineState("shared", firstTab);
    saveOfflineState("shared", secondTab);

    const reopened = createCanvasDoc();
    Y.applyUpdate(reopened, loadOfflineState("shared")!);
    expect(listItemNodes(reopened).map((n) => n.itemId).sort()).toEqual(["first", "second"]);
  });

  it("does not resurrect a deleted node when a stale tab saves later", () => {
    const firstTab = createCanvasDoc();
    const id = ops.placeItem(firstTab, { itemId: "deleted", itemKind: "image", x: 0, y: 0 }, LOCAL);
    const staleTab = createCanvasDoc();
    Y.applyUpdate(staleTab, Y.encodeStateAsUpdate(firstTab));
    ops.deleteNodes(firstTab, [id], LOCAL);

    saveOfflineState("shared", firstTab);
    ops.placeItem(staleTab, { itemId: "kept", itemKind: "image", x: 300, y: 0 }, LOCAL);
    saveOfflineState("shared", staleTab);

    const reopened = createCanvasDoc();
    Y.applyUpdate(reopened, loadOfflineState("shared")!);
    expect(listItemNodes(reopened).map((n) => n.itemId)).toEqual(["kept"]);
  });

  it("replaces a base64-encoded but unreadable Yjs cache", () => {
    window.localStorage.setItem("stash:canvas-state:bad", btoa("invalid update"));
    const doc = createCanvasDoc();
    ops.placeItem(doc, { itemId: "kept", itemKind: "image", x: 0, y: 0 }, LOCAL);
    saveOfflineState("bad", doc);
    const reopened = createCanvasDoc();
    Y.applyUpdate(reopened, loadOfflineState("bad")!);
    expect(listItemNodes(reopened).map((n) => n.itemId)).toEqual(["kept"]);
  });

  it("returns null for an unreadable cache instead of throwing", () => {
    window.localStorage.setItem("stash:canvas-state:bad", "%%%not base64");
    expect(loadOfflineState("bad")).toBeNull();
  });
});

describe("useItemNodes", () => {
  it("sees an update made between the first render and the subscription", () => {
    const doc = createCanvasDoc();
    function Writer() {
      // Child layout effects run before the parent's passive subscribe effect.
      useLayoutEffect(() => {
        ops.placeItem(doc, { itemId: "late", itemKind: "image", x: 0, y: 0, cache: { title: "late" } }, LOCAL);
      }, []);
      return null;
    }
    function Host() {
      const nodes = useItemNodes(doc);
      return (
        <>
          <p data-testid="count">{nodes.length}</p>
          <Writer />
        </>
      );
    }
    render(<Host />);
    expect(screen.getByTestId("count").textContent).toBe("1");
  });
});
