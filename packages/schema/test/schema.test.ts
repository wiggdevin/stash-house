import { describe, expect, it } from "vitest";
import {
  CANVAS_SPEC, CREATABLE_KINDS, CanvasItemNodeSchema, CreateItemInputSchema, HexSchema, ITEM_KINDS,
  ItemSummarySchema, ListItemsQuerySchema, PACKET_TYPES, PlacedBoundsSchema, StashItemSchema,
  StepInputSchema, UpdateItemInputSchema, WORLD_LIMIT, cardSize, encodeMediaPath, kindForLibraryRow, mediaUrl,
} from "../src/index";
import { CREATE_INPUTS, FIXTURES } from "../src/fixtures";
import { bad, clone, itemNode, ok } from "./_helpers";

describe("StashItem union and primitives", () => {
  it("has the 13 kinds, parses every fixture, and rejects invalid shapes", () => {
    expect(ITEM_KINDS).toEqual([
      "image", "video", "gif", "link", "font-family", "design-kit", "motion",
      "recipe", "editing-tactic", "prompt", "palette", "brand-guideline", "site-template",
    ]);
    for (const kind of ITEM_KINDS) expect(StashItemSchema.parse(FIXTURES[kind]).kind).toBe(kind);
    bad(StashItemSchema, { ...FIXTURES.image, kind: "palette" });
    const { rights: _r, ...noRights } = FIXTURES.prompt;
    bad(StashItemSchema, noRights);
    bad(StashItemSchema, { ...FIXTURES.palette, payload: { swatches: [] } });
  });

  it("maps every packetType and follows the decision table", () => {
    for (const packetType of PACKET_TYPES)
      for (const mediaKind of ["image", "video"] as const)
        expect(ITEM_KINDS).toContain(kindForLibraryRow({ id: "x", packetType, mediaKind }));
    const cases: [(typeof PACKET_TYPES)[number] | null, "image" | "video", string, string][] = [
      ["style", "image", "x", "design-kit"], ["brand", "image", "x", "design-kit"], ["bento", "image", "x", "design-kit"],
      ["intro", "video", "x", "motion"], ["background", "video", "x", "motion"], ["background", "image", "x", "image"],
      ["logo", "video", "x", "motion"], ["logo", "image", "x", "image"], ["motion-site", "video", "x", "site-template"],
      ["site-section", "image", "x", "site-template"], ["site-template", "image", "x", "site-template"],
      ["font-family", "image", "x", "font-family"], ["brand-guidelines", "image", "x", "brand-guideline"],
      ["shot", "video", "x", "video"], ["asset", "image", "x", "image"], [null, "video", "x", "video"],
      [null, "image", "savee-template-desktop", "site-template"],
    ];
    for (const [packetType, mediaKind, id, want] of cases) expect(kindForLibraryRow({ id, packetType, mediaKind })).toBe(want);
  });

  it("encodes media urls, validates hex, sizes cards, and parses canvas nodes & summaries", () => {
    expect(encodeMediaPath("packets/fonts/geist/assets/Geist[wght].ttf")).toBe("packets/fonts/geist/assets/Geist%5Bwght%5D.ttf");
    expect(mediaUrl({ root: "library", path: "media/a b.jpg" })).toBe("/media/library/media/a%20b.jpg");
    expect(mediaUrl({ root: "store", path: "u/x.png" })).toBe("/media/store/u/x.png");
    expect(mediaUrl({ root: "remote", url: "https://cdn.example.com/a.webp" })).toBe("https://cdn.example.com/a.webp");
    ok(HexSchema, "#AABBCC"); ok(HexSchema, "#AABBCC80"); bad(HexSchema, "#ABC"); bad(HexSchema, "red");
    expect(cardSize(1600, 1200)).toEqual({ cardWidth: 320, cardHeight: 240 });
    expect(cardSize(null, null)).toEqual({ cardWidth: 256, cardHeight: 320 });
    expect(CanvasItemNodeSchema.parse(itemNode({ itemKind: "font-family", viewSampleText: "Hello" })).viewSampleText).toBe("Hello");
    for (const kind of ITEM_KINDS) for (const key of CANVAS_SPEC[kind].viewKeys) expect(key).toMatch(/^view[A-Z]/);
    expect(ItemSummarySchema.parse({
      id: "a", kind: "image", title: "t", summary: null, tags: [], colors: [], boards: ["motion"], cover: null,
      playable: null, source: "savee", sourceUrl: null, packetType: null, assetCount: 0, typefaces: [],
      hasPrompt: false, commercialUse: false, origin: "library",
    }).kind).toBe("image");
  });
});

describe("user item inputs and bounds", () => {
  it("validates every creatable kind and rejects uncreatable kinds, server fields, blank titles and bad payloads", () => {
    expect(Object.keys(CREATE_INPUTS).sort()).toEqual([...CREATABLE_KINDS].sort());
    for (const kind of CREATABLE_KINDS) ok(CreateItemInputSchema, CREATE_INPUTS[kind], kind);
    for (const kind of ["font-family", "design-kit", "motion", "gif", "brand-guideline", "spaceship"])
      bad(CreateItemInputSchema, { kind, title: "x", payload: {} }, kind);
    for (const field of ["id", "provenance", "rights", "canvas", "createdAt", "cover", "boards"])
      bad(CreateItemInputSchema, { ...CREATE_INPUTS.link, [field]: "x" }, field);
    for (const kind of CREATABLE_KINDS) {
      bad(CreateItemInputSchema, { ...clone(CREATE_INPUTS[kind]), title: "  " }, `${kind} title`);
      const extra = clone(CREATE_INPUTS[kind]) as { payload: Record<string, unknown> };
      extra.payload.sneaky = 1;
      bad(CreateItemInputSchema, extra, `${kind} extra`);
    }
    const badPayloads: Record<(typeof CREATABLE_KINDS)[number], unknown> = {
      link: { url: "javascript:alert(1)" }, prompt: { text: "" },
      recipe: { domain: "video-edit", goal: "x", steps: [] }, "editing-tactic": { domain: "video-edit", when: "x", how: [] },
      palette: { swatches: [{ hex: "red" }] }, image: { media: { root: "library", path: "media/savee/x.jpg" } },
      video: { media: { root: "store", path: "../stash.db" } }, "site-template": { demoUrl: "https://example.com/", pages: [] },
    };
    for (const kind of CREATABLE_KINDS) bad(CreateItemInputSchema, { kind, title: "Bad", payload: badPayloads[kind] }, kind);
    const img = clone(CREATE_INPUTS.image) as { payload: { media: unknown } };
    img.payload.media = { root: "remote", url: "https://example.com/a.png" }; ok(CreateItemInputSchema, img);
    img.payload.media = { root: "remote", url: "data:image/png;base64,AAAA" }; bad(CreateItemInputSchema, img);
  });

  it("checks image sourceUrl, UpdateItemInputSchema, additive fields, and input bounds", () => {
    const res = CreateItemInputSchema.safeParse({ ...clone(CREATE_INPUTS.image), sourceUrl: "https://example.com/a.png" });
    expect(res.success && res.data.kind === "image" && res.data.sourceUrl).toBe("https://example.com/a.png");
    ok(CreateItemInputSchema, clone(CREATE_INPUTS.image));
    for (const u of ["javascript:alert(1)", "data:image/png;base64,AA", "ftp://example.com/a.png", "file:///etc/hosts", "not a url"])
      bad(CreateItemInputSchema, { ...clone(CREATE_INPUTS.image), sourceUrl: u }, u);
    for (const kind of CREATABLE_KINDS.filter((k) => k !== "image"))
      bad(CreateItemInputSchema, { ...clone(CREATE_INPUTS[kind]), sourceUrl: "https://example.com/" }, kind);
    bad(UpdateItemInputSchema, { sourceUrl: "https://example.com/a.png" });
    for (const f of ["id", "provenance", "rights", "canvas", "createdAt", "cover", "boards", "unknownKey"])
      bad(CreateItemInputSchema, { ...clone(CREATE_INPUTS.image), sourceUrl: "https://example.com/a.png", [f]: "x" }, f);

    ok(UpdateItemInputSchema, { title: "New" });
    for (const p of [{}, { kind: "image" }, { id: "x" }]) bad(UpdateItemInputSchema, p);
    ok(StashItemSchema, FIXTURES.recipe); ok(StashItemSchema, FIXTURES["editing-tactic"]);

    const params = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i]));
    bad(StepInputSchema, { title: "t", params }); ok(StepInputSchema, { title: "t", params: { a: 1 } });
    bad(ListItemsQuerySchema, { q: "x".repeat(501) });
    const bounds = { left: 0, top: 0, width: 1, height: 1, scaleX: 1, scaleY: 1, angle: 0 };
    ok(PlacedBoundsSchema, bounds);
    bad(PlacedBoundsSchema, { ...bounds, left: WORLD_LIMIT * 2 });
    bad(PlacedBoundsSchema, { ...bounds, width: Number.POSITIVE_INFINITY });
  });
});
