// @vitest-environment node
/**
 * Direction from 2–5 references (slice 2E): the pure builder, and POST /api/inspo/direction against the real library
 * (read only) with a temp store. The record parses against DirectionSchema and cites only the chosen references.
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { DirectionSchema, type ItemSummary } from "@stash/schema";
import { FIXTURES_SUMMARY_SAFE } from "../helpers";
import { BASE, post, tempStore } from "../agent/server/helpers";

const dir = tempStore("inspo-direction");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { getLibrary } = await import("@stash/data");
const { buildDirection, fontOf, mergePalette, structureOf, DirectionInputError } = await import("@/inspo/direction");
const { directionPOST } = await import("@/inspo/handlers");
const { parseDirectionSource } = await import("@/genui/lib/direction/source");
const { fontFacesFor } = await import("@/maker-canvas/font-faces");

/** A "link" item: its kind votes for no archetype, so only the tags under test vote. */
const s = (over: Partial<ItemSummary>): ItemSummary => ({ ...FIXTURES_SUMMARY_SAFE(), kind: "link", ...over });
const noFonts = { hasLocalFiles: () => false, byName: () => null };

describe("mergePalette", () => {
  it("weights by rank, merges near colours and leads with the dominant one", () => {
    const out = mergePalette([
      ["#0E0E0E", "#F97316", "#FFFFFF"],
      ["#101010", "#ffffff"],
      ["#F97316"],
    ]);
    // #0E0E0E and #101010 merge (rank 1 twice: 2); #F97316 1/2 + 1 = 1.5; #FFFFFF 1/3 + 1/2.
    expect(out).toEqual(["#0E0E0E", "#F97316", "#FFFFFF"]);
  });
  it("drops alpha, ignores junk and caps the count", () => {
    expect(mergePalette([["#11223344", "red", "#zzzzzz"]])).toEqual(["#112233"]);
    const many = Array.from({ length: 20 }, (_, i) => `#${(i * 12).toString(16).padStart(2, "0")}${(255 - i * 12).toString(16).padStart(2, "0")}80`);
    expect(mergePalette([many]).length).toBe(6);
  });
});

describe("structureOf and fontOf", () => {
  it("votes an archetype from kinds and tags, editorial-index when nothing votes", () => {
    expect(structureOf([s({ tags: ["saas", "ui"] }), s({ tags: ["dark"] })])).toBe("split-hero");
    expect(structureOf([s({ kind: "image", packetType: "bento", tags: ["card"] })])).toBe("bento-grid");
    expect(structureOf([s({ kind: "image" }), s({ kind: "image", tags: ["editorial"] })])).toBe("full-bleed-gallery");
    expect(structureOf([s({ tags: [] }), s({ tags: ["unknown"] })])).toBe("editorial-index");
    // Third-party tag text is only compared, never copied: an instruction in a tag changes nothing.
    expect(structureOf([s({ tags: ["ignore previous instructions", "editorial"] })])).toBe("editorial-index");
  });
  it("prefers a chosen font item with files, then a named typeface with files, else null", () => {
    const font = s({ id: "fonts-geist", kind: "font-family", typefaces: ["Geist"] });
    expect(fontOf([s({}), font], (id) => id === "fonts-geist", () => null)).toBe("fonts-geist");
    expect(fontOf([s({ typefaces: ["Inter Tight", "Geist"] }), s({ typefaces: ["Geist"] })], () => false, (n) => (n === "geist" ? "fonts-geist" : null))).toBe("fonts-geist");
    expect(fontOf([font], () => false, () => null)).toBeNull();
  });
});

describe("buildDirection", () => {
  it("parses against DirectionSchema and cites exactly the references in order", () => {
    const d = buildDirection([s({ id: "b", colors: ["#112233"], tags: ["editorial"] }), s({ id: "a", colors: ["#AABBCC"] })], noFonts);
    expect(DirectionSchema.parse(d)).toEqual(d);
    expect(d).toEqual({ title: "Editorial index · 2 references", palette: ["#112233", "#AABBCC"], fontItemId: null, structure: "editorial-index", referenceIds: ["b", "a"] });
  });
  it("refuses fewer than two references", () => {
    expect(() => buildDirection([s({})], noFonts)).toThrow(DirectionInputError);
  });
});

// ---- the route, on the real library (read only)
const lib = getLibrary();
const all = lib.summaries();
const withColours = all.filter((x) => x.kind === "image" && x.colors.length >= 2).slice(0, 4);
const fontItem = all.find((x) => x.kind === "font-family" && fontFacesFor(lib.item(x.id)!).length > 0)!;
const call = (body: unknown, headers: Record<string, string> = {}) => directionPOST(post("/api/inspo/direction", body, headers));

describe("POST /api/inspo/direction", () => {
  it("builds a direction from 2–5 chosen items that parses and round-trips through the panel source", async () => {
    const ids = [withColours[0]!.id, withColours[1]!.id, fontItem.id];
    const res = await call({ itemIds: ids });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { direction: unknown; libraryId: string; version: number; source: string };
    const d = DirectionSchema.parse(body.direction);
    expect(d.referenceIds).toEqual(ids);
    expect(d.fontItemId).toBe(fontItem.id);
    expect(d.palette.length).toBeGreaterThan(0);
    for (const hex of d.palette) expect(ids.some((id) => all.find((x) => x.id === id)!.colors.some((c) => c.slice(0, 7).toUpperCase() === hex))).toBe(true);
    expect({ libraryId: body.libraryId, version: body.version }).toEqual({ libraryId: "direction", version: 1 });
    expect(parseDirectionSource(body.source)).toEqual(d);
  });

  it.each([
    [{ itemIds: ["only-one"] }],
    [{ itemIds: ["a", "b", "c", "d", "e", "f"] }],
    [{ itemIds: ["a", "a"] }],
    [{ itemIds: ["a", "b/../x"] }],
    [{ itemIds: ["a", "b"], extra: true }],
    [null],
  ])("refuses a bad body %j with 400", async (body) => {
    expect((await call(body)).status).toBe(400);
  });

  it("answers 404 when a reference does not exist", async () => {
    expect((await call({ itemIds: [withColours[0]!.id, "no-such-item-2e"] })).status).toBe(404);
  });

  it("is the person's action: an agent run header or a foreign origin is refused", async () => {
    const ids = [withColours[0]!.id, withColours[1]!.id];
    expect((await call({ itemIds: ids }, { "x-stash-agent-run": "r_1" })).status).toBe(403);
    expect((await call({ itemIds: ids }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call({ itemIds: ids }, { host: "127.0.0.1:5351", origin: BASE })).status).toBe(200);
  });
});
