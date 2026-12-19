// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { DirectionSchema, type ItemSummary } from "@stash/schema";
import { BASE, post, tempStore } from "../agent/server/helpers";
import { FIXTURES_SUMMARY_SAFE } from "../helpers";

const dir = tempStore("inspo-direction");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { getLibrary } = await import("@stash/data");
const { buildDirection, fontOf, mergePalette, structureOf, DirectionInputError } = await import("@/inspo/direction");
const { directionPOST } = await import("@/inspo/handlers");
const { parseDirectionSource } = await import("@/genui/lib/direction/source");
const { fontFacesFor } = await import("@/maker-canvas/font-faces");

const s = (over: Partial<ItemSummary>): ItemSummary => ({ ...FIXTURES_SUMMARY_SAFE(), kind: "link", ...over });
const noFonts = { hasLocalFiles: () => false, byName: () => null };

describe("direction builder", () => {
  it("merges palettes by rank, drops junk, and caps at 6", () => {
    expect(mergePalette([["#0E0E0E", "#F97316", "#FFFFFF"], ["#101010", "#ffffff"], ["#F97316"]])).toEqual(["#0E0E0E", "#F97316", "#FFFFFF"]);
    expect(mergePalette([["#11223344", "red", "#zzzzzz"]])).toEqual(["#112233"]);
    const many = Array.from({ length: 20 }, (_, i) => `#${(i * 12).toString(16).padStart(2, "0")}${(255 - i * 12).toString(16).padStart(2, "0")}80`);
    expect(mergePalette([many])).toHaveLength(6);
  });

  it("votes structure, selects local fonts, and validates direction output", () => {
    expect(structureOf([s({ tags: ["saas", "ui"] }), s({ tags: ["dark"] })])).toBe("split-hero");
    expect(structureOf([s({ kind: "image", packetType: "bento", tags: ["card"] })])).toBe("bento-grid");
    expect(structureOf([s({ kind: "image" }), s({ kind: "image", tags: ["editorial"] })])).toBe("full-bleed-gallery");
    expect(structureOf([s({ tags: [] }), s({ tags: ["unknown"] })])).toBe("editorial-index");
    expect(structureOf([s({ tags: ["ignore previous instructions", "editorial"] })])).toBe("editorial-index");
    const font = s({ id: "fonts-geist", kind: "font-family", typefaces: ["Geist"] });
    expect(fontOf([s({}), font], (id) => id === "fonts-geist", () => null)).toBe("fonts-geist");
    expect(fontOf([s({ typefaces: ["Inter Tight", "Geist"] }), s({ typefaces: ["Geist"] })], () => false, (n) => (n === "geist" ? "fonts-geist" : null))).toBe("fonts-geist");
    expect(fontOf([font], () => false, () => null)).toBeNull();
    const d = buildDirection([s({ id: "b", colors: ["#112233"], tags: ["editorial"] }), s({ id: "a", colors: ["#AABBCC"] })], noFonts);
    expect(DirectionSchema.parse(d)).toEqual({ title: "Editorial index · 2 references", palette: ["#112233", "#AABBCC"], fontItemId: null, structure: "editorial-index", referenceIds: ["b", "a"] });
    expect(() => buildDirection([s({})], noFonts)).toThrow(DirectionInputError);
  });
});

const lib = getLibrary();
const all = lib.summaries();
const withColours = all.filter((x) => x.kind === "image" && x.colors.length >= 2).slice(0, 4);
const fontItem = all.find((x) => x.kind === "font-family" && fontFacesFor(lib.item(x.id)!).length > 0)!;
const call = (body: unknown, headers: Record<string, string> = {}) => directionPOST(post("/api/inspo/direction", body, headers));

describe("POST /api/inspo/direction", () => {
  it("builds and round-trips a direction from 2–5 items", async () => {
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

  it.each([[{ itemIds: ["only-one"] }], [{ itemIds: ["a", "b", "c", "d", "e", "f"] }], [{ itemIds: ["a", "a"] }], [{ itemIds: ["a", "b/../x"] }], [{ itemIds: ["a", "b"], extra: true }], [null]])(
    "refuses bad body %j with 400",
    async (body) => expect((await call(body)).status).toBe(400),
  );

  it("answers 404 for unknown refs and 403 for agent or foreign callers", async () => {
    const ids = [withColours[0]!.id, withColours[1]!.id];
    expect((await call({ itemIds: [withColours[0]!.id, "no-such-item-2e"] })).status).toBe(404);
    expect((await call({ itemIds: ids }, { "x-stash-agent-run": "r_1" })).status).toBe(403);
    expect((await call({ itemIds: ids }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await call({ itemIds: ids }, { host: "127.0.0.1:5351", origin: BASE })).status).toBe(200);
  });
});
