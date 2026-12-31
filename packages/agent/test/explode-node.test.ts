import { createCanvasDoc, createFrame, placeItem } from "@stash/doc";
import { describeFailure } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { TOOL_HANDLERS } from "../src/tools";
import { callMcpRaw, makeTestCtx } from "./helpers";

const ITEM = "u_" + "a".repeat(32), at = { x: 0, y: 0 };

describe("explode_node", () => {
  it("says why a node cannot be split, and get_canvas marks as explodable only what can be", async () => {
    const doc = createCanvasDoc();
    const card = (itemKind: "image" | "motion" | "design-kit", more: object = {}) => placeItem(doc, { itemId: ITEM, itemKind, ...at, ...more }, "local-user");
    const kit = card("design-kit", { parts: ["palette", "prompt"] });
    const cases: [string, string][] = [
      // an image and a motion list a palette or a prompt, but neither kind splits
      [card("image", { parts: ["palette"] }), "image cards do not split into parts, only design-kit, brand-guideline, site-template cards do"],
      [card("motion", { parts: ["prompt"] }), "motion cards do not split into parts"],
      [card("design-kit"), "it has no parts loaded on the canvas"],
      [card("design-kit", { part: "palette" }), "it is already one part of its item"],
      [createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x: 3000, y: 0, name: "Ad" }, "local-user"), "only an item's card has parts"],
    ];
    const { ctx } = makeTestCtx({ canvas: doc, selected: [kit, ...cases.map(([id]) => id)] });
    const listed = JSON.stringify(await TOOL_HANDLERS.get_canvas(ctx, {})).replaceAll("\\", "");
    const flags = [...listed.matchAll(/"id":"([^"]+)","type":"item"[^{}]*?"explodable":(true|false)/g)];
    expect(flags).toHaveLength(5);
    expect(flags.filter((f) => f[2] === "true").map((f) => f[1])).toEqual([kit]);
    const before = JSON.stringify(doc.toJSON());
    for (const [nodeId, why] of cases) {
      const out = await callMcpRaw(ctx, "explode_node", { nodeId });
      expect(out.isError).toBe(true);
      expect(out.text).toContain(`cannot be exploded: ${why}`);
      expect(describeFailure("explode_node", out.text).code).toBe("structure");
    }
    expect(JSON.stringify(doc.toJSON())).toBe(before);
    const { partNodeIds } = (await TOOL_HANDLERS.explode_node(ctx, { nodeId: kit })) as { partNodeIds: string[] };
    expect(partNodeIds).toHaveLength(2);
  });
});
