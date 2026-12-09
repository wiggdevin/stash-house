// @vitest-environment jsdom
/** Tray drops onto maker panels (Maker-D): the nearest [data-item-drop] under the pointer takes the summaries. */
import type { ItemSummary } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { droppedItems, dropOnTarget, ITEM_DROP_EVENT } from "@/maker/site/item-drop";

const s: ItemSummary = { id: "a", kind: "image", title: "A", summary: null, tags: [], colors: [], boards: [], cover: null, playable: null, source: "savee", sourceUrl: null, packetType: null, assetCount: 1, typefaces: [], hasPrompt: false, commercialUse: false, origin: "library" };

describe("item drop", () => {
  it("hands the items to the target under the pointer and nothing else", () => {
    const zone = document.createElement("li");
    zone.setAttribute("data-item-drop", "hero");
    const inner = document.createElement("span");
    zone.append(inner);
    let got: unknown[] = [];
    zone.addEventListener(ITEM_DROP_EVENT, (e) => (got = droppedItems(e)));
    expect(dropOnTarget(inner, [s])).toBe(true);
    expect(got).toEqual([s]);
    expect(dropOnTarget(document.createElement("div"), [s])).toBe(false);
    expect(dropOnTarget(null, [s])).toBe(false);
  });

  it("ignores anything that is not a library item", () => {
    expect(droppedItems(new CustomEvent(ITEM_DROP_EVENT, { detail: [{ id: 1 }, s] }))).toEqual([s]);
    expect(droppedItems(new CustomEvent(ITEM_DROP_EVENT, { detail: "x" }))).toEqual([]);
  });
});
