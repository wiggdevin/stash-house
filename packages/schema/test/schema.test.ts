import { describe, expect, it } from "vitest";
import {
  CANVAS_SPEC,
  CanvasItemNodeSchema,
  HexSchema,
  ITEM_KINDS,
  ItemSummarySchema,
  PACKET_TYPES,
  StashItemSchema,
  cardSize,
  encodeMediaPath,
  kindForLibraryRow,
  mediaUrl,
} from "../src/index";
import { FIXTURES } from "../src/fixtures";

describe("StashItem union", () => {
  it("has exactly the 13 kinds of the contract", () => {
    expect(ITEM_KINDS).toEqual([
      "image",
      "video",
      "gif",
      "link",
      "font-family",
      "design-kit",
      "motion",
      "recipe",
      "editing-tactic",
      "prompt",
      "palette",
      "brand-guideline",
      "site-template",
    ]);
  });

  it.each(ITEM_KINDS)("parses the %s fixture and keeps its kind", (kind) => {
    const parsed = StashItemSchema.parse(FIXTURES[kind]);
    expect(parsed.kind).toBe(kind);
  });

  it("rejects a payload that belongs to another kind", () => {
    const wrong = { ...FIXTURES.image, kind: "palette" };
    expect(StashItemSchema.safeParse(wrong).success).toBe(false);
  });

  it("rejects an item without a rights block", () => {
    const { rights: _r, ...noRights } = FIXTURES.prompt;
    expect(StashItemSchema.safeParse(noRights).success).toBe(false);
  });

  it("rejects an empty palette", () => {
    const empty = { ...FIXTURES.palette, payload: { swatches: [] } };
    expect(StashItemSchema.safeParse(empty).success).toBe(false);
  });
});

describe("kindForLibraryRow", () => {
  it("maps every packetType for both media kinds", () => {
    for (const packetType of PACKET_TYPES) {
      for (const mediaKind of ["image", "video"] as const) {
        const kind = kindForLibraryRow({ id: "x", packetType, mediaKind });
        expect(ITEM_KINDS).toContain(kind);
      }
    }
  });

  it("follows the decision table", () => {
    const k = (packetType: (typeof PACKET_TYPES)[number] | null, mediaKind: "image" | "video", id = "x") =>
      kindForLibraryRow({ id, packetType, mediaKind });
    expect(k("style", "image")).toBe("design-kit");
    expect(k("brand", "image")).toBe("design-kit");
    expect(k("bento", "image")).toBe("design-kit");
    expect(k("intro", "video")).toBe("motion");
    expect(k("background", "video")).toBe("motion");
    expect(k("background", "image")).toBe("image");
    expect(k("logo", "video")).toBe("motion");
    expect(k("logo", "image")).toBe("image");
    expect(k("motion-site", "video")).toBe("site-template");
    expect(k("site-section", "image")).toBe("site-template");
    expect(k("site-template", "image")).toBe("site-template");
    expect(k("font-family", "image")).toBe("font-family");
    expect(k("brand-guidelines", "image")).toBe("brand-guideline");
    expect(k("shot", "video")).toBe("video");
    expect(k("asset", "image")).toBe("image");
    expect(k(null, "video")).toBe("video");
    expect(k(null, "image", "savee-template-desktop")).toBe("site-template");
  });
});

describe("media urls", () => {
  it("encodes brackets and spaces per segment", () => {
    expect(encodeMediaPath("packets/fonts/geist/assets/Geist[wght].ttf")).toBe(
      "packets/fonts/geist/assets/Geist%5Bwght%5D.ttf",
    );
    expect(mediaUrl({ root: "library", path: "media/a b.jpg" })).toBe("/media/library/media/a%20b.jpg");
    expect(mediaUrl({ root: "store", path: "u/x.png" })).toBe("/media/store/u/x.png");
    expect(mediaUrl({ root: "remote", url: "https://cdn.example.com/a.webp" })).toBe("https://cdn.example.com/a.webp");
  });
});

describe("primitives", () => {
  it("accepts 6 and 8 digit hex only", () => {
    expect(HexSchema.safeParse("#AABBCC").success).toBe(true);
    expect(HexSchema.safeParse("#AABBCC80").success).toBe(true);
    expect(HexSchema.safeParse("#ABC").success).toBe(false);
    expect(HexSchema.safeParse("red").success).toBe(false);
  });

  it("sizes cards to a 320 long edge and keeps aspect", () => {
    expect(cardSize(1600, 1200)).toEqual({ cardWidth: 320, cardHeight: 240 });
    expect(cardSize(null, null)).toEqual({ cardWidth: 256, cardHeight: 320 });
  });
});

describe("canvas node", () => {
  const node = {
    id: "n1",
    type: "item",
    name: "Geist",
    orderIndex: "a0",
    parentId: null,
    left: 0,
    top: 0,
    width: 320,
    height: 240,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    visible: true,
    locked: false,
    itemId: "fonts-geist",
    itemKind: "font-family",
    part: null,
    display: "card",
    cache: { title: "Geist", cover: null, width: 320, height: 240 },
    viewSampleText: "Hello",
  };

  it("parses with flat view keys", () => {
    const parsed = CanvasItemNodeSchema.parse(node);
    expect(parsed.viewSampleText).toBe("Hello");
  });

  it("lists view keys for every kind", () => {
    for (const kind of ITEM_KINDS) {
      for (const key of CANVAS_SPEC[kind].viewKeys) expect(key).toMatch(/^view[A-Z]/);
    }
  });
});

describe("summary", () => {
  it("parses a minimal summary", () => {
    const s = ItemSummarySchema.parse({
      id: "a",
      kind: "image",
      title: "t",
      summary: null,
      tags: [],
      colors: [],
      boards: ["motion"],
      cover: null,
      playable: null,
      source: "savee",
      sourceUrl: null,
      packetType: null,
      assetCount: 0,
      typefaces: [],
      hasPrompt: false,
      commercialUse: false,
      origin: "library",
    });
    expect(s.kind).toBe("image");
  });
});
