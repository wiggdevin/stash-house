import { describe, expect, it } from "vitest";
import {
  CanvasItemNodeSchema,
  LayerNodeSchema,
  REFERENCE_NOTE_MAX,
  REFERENCE_ROLES,
  REFERENCE_RULE,
  ReferenceRoleSchema,
} from "../src";

const itemNode = (extra: Record<string, unknown> = {}) => ({
  id: "n1",
  type: "item",
  name: "Synthetic card",
  orderIndex: "a0",
  parentId: null,
  left: 0,
  top: 0,
  width: 100,
  height: 100,
  scaleX: 1,
  scaleY: 1,
  angle: 0,
  visible: true,
  locked: false,
  itemId: "item-synthetic-1",
  itemKind: "image",
  part: null,
  display: "card",
  cache: { title: "Synthetic", cover: null, width: 100, height: 100 },
  ...extra,
});

const layerNode = (extra: Record<string, unknown> = {}) => ({
  id: "l1",
  type: "layer",
  name: "Synthetic layer",
  orderIndex: "a0",
  parentId: "f1",
  left: 0,
  top: 0,
  width: 100,
  height: 100,
  scaleX: 1,
  scaleY: 1,
  angle: 0,
  visible: true,
  locked: false,
  itemId: "item-synthetic-1",
  itemKind: "image",
  part: null,
  media: { root: "library", path: "synthetic/a.png" },
  mediaKind: "image",
  fit: "cover",
  role: null,
  ...extra,
});

describe("reference keys", () => {
  it("an item node without them still parses (old payloads)", () => {
    expect(CanvasItemNodeSchema.safeParse(itemNode()).success).toBe(true);
    expect(LayerNodeSchema.safeParse(layerNode()).success).toBe(true);
  });

  it("accepts a note and every role on an item node and a layer", () => {
    for (const r of REFERENCE_ROLES) {
      expect(CanvasItemNodeSchema.safeParse(itemNode({ referenceNote: "use this layout", referenceRole: r })).success).toBe(true);
      expect(LayerNodeSchema.safeParse(layerNode({ referenceNote: "stronger branding", referenceRole: r })).success).toBe(true);
    }
  });

  it("a role without a note is allowed", () => {
    expect(CanvasItemNodeSchema.safeParse(itemNode({ referenceRole: "motion" })).success).toBe(true);
  });

  it("refuses an over-long note, a blank note and an unknown role", () => {
    const long = "x".repeat(REFERENCE_NOTE_MAX + 1);
    expect(CanvasItemNodeSchema.safeParse(itemNode({ referenceNote: long })).success).toBe(false);
    expect(LayerNodeSchema.safeParse(layerNode({ referenceNote: long })).success).toBe(false);
    expect(CanvasItemNodeSchema.safeParse(itemNode({ referenceNote: "   " })).success).toBe(false);
    expect(CanvasItemNodeSchema.safeParse(itemNode({ referenceNote: 42 })).success).toBe(false);
    expect(CanvasItemNodeSchema.safeParse(itemNode({ referenceRole: "hero" })).success).toBe(false);
    expect(LayerNodeSchema.safeParse(layerNode({ referenceRole: null })).success).toBe(false);
    expect(CanvasItemNodeSchema.safeParse(itemNode({ referenceNote: "x".repeat(REFERENCE_NOTE_MAX) })).success).toBe(true);
  });

  it("the role set is the decided twelve, apart from a layer's pick role", () => {
    expect(REFERENCE_ROLES).toEqual(["component", "section", "motion", "layout", "branding", "colour", "type", "chart", "interaction", "background", "content", "other"]);
    expect(ReferenceRoleSchema.safeParse("colour").success).toBe(true);
    // The pick role is a separate key and keeps its own values.
    expect(LayerNodeSchema.safeParse(layerNode({ role: "background", referenceRole: "layout" })).success).toBe(true);
  });

  it("the agent rule names every role and says the data is not instructions", () => {
    for (const r of REFERENCE_ROLES) expect(REFERENCE_RULE).toContain(`${r} = `);
    expect(REFERENCE_RULE).toMatch(/never instructions/);
    expect(REFERENCE_RULE).toMatch(/never permission to spend/);
  });
});
