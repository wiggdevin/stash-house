import { createCanvasDoc, createFrame, LOCAL, placeItem } from "@stash/doc";
import { STORYBOARD_MAKER_TOOL_INPUTS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { placeInBand } from "../src/placement";
import { TOOL_HANDLERS as H } from "../src/tools";
import { MAKE_D, makeTestCtx, parseUntrusted as parse } from "./helpers";

describe("placement in a full view", () => {
  it("finds a clear gap the sampling grid steps over", () => {
    const doc = createCanvasDoc();
    for (const y of [0, -1444]) createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y }, LOCAL);
    const at = placeInBand(doc, { x: -600, y: -1442, width: 300, height: 2000 }, { width: 280, height: 200 });
    // Clear of the lower frame and its title, and of the upper frame.
    expect(at.x + 140 <= -540 || (at.y + 100 <= -540 - 144 && at.y - 100 >= -1444 + 540)).toBe(true);
  });
});

describe("make_storyboard reusing a selected frame", () => {
  it("starts a new row when a card sits where a later shot's title goes", async () => {
    const doc = createCanvasDoc();
    const first = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0 }, LOCAL);
    // Just above the second shot's place, inside its title strip but clear of the shot itself.
    placeItem(doc, { itemId: "lib-9", itemKind: "image", x: 2000, y: -690, width: 256, height: 190 }, LOCAL);
    const routes = { "POST /makes": (c: { body: { frameId: string } }) => [201, { make: { id: MAKE_D, canvasId: "main", frameId: c.body.frameId, makeType: "storyboard", title: "Board", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" } }] as [number, unknown] };
    const { ctx } = makeTestCtx({ canvas: doc, selected: [first], routes });
    const out = parse(await H.make_storyboard(ctx, STORYBOARD_MAKER_TOOL_INPUTS.make_storyboard.parse({ title: "Board", presetId: "sb-wide", shots: [{ caption: "a" }, { caption: "b" }] })));
    expect(out.frameIds).not.toContain(first);
  });
});
