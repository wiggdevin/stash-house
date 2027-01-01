// @vitest-environment node
/** Font search on the real library: the best suited font for a brief comes first, with the notes that decide it. */
import { describe, expect, it } from "vitest";
import { getLibrary } from "@stash/data";
import { chooseFontFiles, FontFamilyPayloadSchema, type FontPick, type ItemSummary } from "@stash/schema";
import * as items from "@/app/api/items/route";
import { resolveSiteFonts } from "@/maker/site/resolve";
import { sharedFixtureStore } from "../fixture-store";

type Found = { items: ItemSummary[]; match: string; pageInfo: { total: number } };
const search = async (q: string, extra = ""): Promise<Found> =>
  (await items.GET(new Request(`http://127.0.0.1:5590/api/items?agent=1&kind=font-family&limit=5${extra}&q=${encodeURIComponent(q)}`))).json() as Promise<Found>;
const fonts = () => getLibrary().summaries().filter((s) => s.kind === "font-family");

describe("fonts in the library", () => {
  it("every font says what it is for, and pairs with fonts that exist", () => {
    for (const s of fonts()) {
      expect(s.font, s.id).toBeDefined();
      expect(s.font!.roles.length, s.id).toBeGreaterThan(0);
      for (const p of s.font!.pairsWith) expect(getLibrary().summary(p.itemId)?.kind, `${s.id} pairs with ${p.itemId}`).toBe("font-family");
    }
  });

  it("every font gives a site upright files with their real weights", () => {
    const store = sharedFixtureStore();
    for (const s of fonts()) {
      const { fonts: found, warnings } = resolveSiteFonts([s.id], (id) => getLibrary().item(id), store);
      const faces = chooseFontFiles(found[0]!.files, 4);
      expect([warnings, faces.length > 0 && faces.length <= 4, faces[0]?.style], s.id).toEqual([[], true, "normal"]);
      // Two faces that claim the same weight and style hide each other.
      expect(new Set(faces.map((f) => `${f.weight} ${f.style}`)).size, `${s.id}: ${faces.map((f) => `${f.weight} ${f.style}`).join(", ")}`).toBe(faces.length);
      const payload = FontFamilyPayloadSchema.parse(getLibrary().item(s.id)!.payload), wght = payload.axes.find((a) => a.tag === "wght");
      if (wght && payload.files.some((f) => f.variable)) expect(faces[0]!.weight, s.id).toBe(`${wght.min} ${wght.max}`);
    }
  });
});

describe("choosing a font for a brief", () => {
  const briefs: [q: string, role: string][] = [
    ["playful headline toys", "headline"], ["text fintech dashboard", "text"], ["luxury elegant headline fashion", "headline"],
    ["brutalist poster headline", "headline"], ["code editor monospace", "code"], ["body text long reading book", "text"],
  ];
  it.each(briefs)("%s", async (q, role) => {
    const found = await search(q), picks = found.items.map((s) => s.font as FontPick);
    expect(found.items.length).toBe(5);
    expect(picks.slice(0, 3).every((p) => p.roles.includes(role)), found.items.map((s) => s.title).join(", ")).toBe(true);
    expect(picks[0]!.score).toBeGreaterThanOrEqual(7);
  });

  it("does not take part of a longer word for a match, or lead with a script nobody asked for", async () => {
    expect((await search("code editor")).items.slice(0, 4).every((s) => s.font!.roles.includes("code"))).toBe(true);
    expect((await search("luxury editorial fashion")).items[0]!.font!.roles[0]).not.toBe("accent");
    expect((await search("elegant wedding invitation")).items.some((s) => s.font!.roles[0] === "accent")).toBe(true);
  });

  it("finds a font by the well-known one it stands in for, and by its own name", async () => {
    expect((await search("Cooper Black")).items[0]!.font!.alternativeTo).toContain("Cooper Black");
    expect((await search("Basteleur")).items[0]!.title).toBe("Basteleur");
  });

  it("puts the best fonts first without words, and keeps an asked-for order", async () => {
    const scores = (await search("")).items.map((s) => s.font!.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    const newest = await search("", "&sort=newest");
    expect(newest.items.map((s) => s.id)).toEqual(getLibrary().list({ kind: "font-family", sort: "newest", limit: 5 }).items.map((s) => s.id));
  });
});
