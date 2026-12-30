// @vitest-environment node
/** Font ranking on made-up fonts, so it runs without the library. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import * as items from "@/app/api/items/route";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "font-match-"));
const font = (id: string, note: Record<string, unknown> | null, extra: Record<string, unknown> = {}) => ({
  id, source: "fixture", boards: [], title: id, tags: [], kind: "image", packetType: "font-family", file: null, remote: `https://example.test/${id}.jpg`,
  poster: null, width: 10, height: 10, sourceUrl: "https://example.test/", run: "2026-01-01", ...(note && { font: { voice: [], roles: ["headline"], bestFor: [], avoid: [], alternativeTo: [], pairsWith: [], ...note } }), ...extra,
});
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [],
  items: [
    font("Grot", { score: 6, voice: ["cheerful"], alternativeTo: ["Cooper Black"] }),
    font("Quill", { score: 9, roles: ["text"], voice: ["calm"], bestFor: ["fintech"] }),
    font("Poster", { score: 9.5, avoid: ["body text", "fintech"] }, { note: "Loud. Never for body text or fintech." }),
    font("Coda", { score: 8, roles: ["code"] }, { tags: ["code"] }),
    font("Vogue", { score: 9, voice: ["editorial"] }, { tags: ["code", "orbit"] }),
    font("Orbit", null),
    font("Late", { score: 5, voice: ["calm"] }, { run: "2026-02-01" }),
    { ...font("photo", null), packetType: undefined, title: "Headline poster" },
  ],
}));
vi.stubEnv("STASH_DATA_HOME", home);
afterAll(() => vi.unstubAllEnvs());
const search = async (q: string, extra = "&kind=font-family") => {
  const r = await (await items.GET(new Request(`http://127.0.0.1:5590/api/items?agent=1${extra}&q=${encodeURIComponent(q)}`))).json() as { items: { id: string }[]; match: string; pageInfo: { nextCursor: string | null } };
  return { ...r, ids: r.items.map((s) => s.id) };
};

it("finds a font by its notes alone: job, character, use and the font it stands in for", async () => {
  expect((await search("text")).ids).toEqual(["Quill", "Poster"]);
  expect((await search("cheerful")).ids).toEqual(["Grot"]);
  expect((await search("Cooper Black")).ids).toEqual(["Grot"]);
  expect((await search("body")).ids[0]).toBe("Quill");
});

it("reads a list with commas as the words in it", async () => {
  const list = await search("calm, fintech"), phrase = await search("calm fintech");
  expect(list.ids[0]).toBe("Quill"); expect(list.ids).toEqual(phrase.ids);
  expect((await search("calm, fintech", "&kind=font-family&match=all")).ids).toEqual(["Quill"]);
});

it("puts a font below the others for a job it should be kept from", async () => {
  expect((await search("fintech")).ids).toEqual(["Quill", "Poster"]);
});

it("ignores words that fit every font, and still lists by quality when nothing else is said", async () => {
  expect((await search("a cheerful font")).ids).toEqual(["Grot"]);
  expect((await search("font zzznothing")).ids).toEqual([]);
  expect((await search("best font")).ids.slice(0, 2)).toEqual(["Poster", "Quill"]);
});

it("matches whole words and lets a font without notes be found by name", async () => {
  expect((await search("code editor")).ids[0]).toBe("Coda");
  expect((await search("Orbit")).ids[0]).toBe("Orbit");
});

it("widens a thin result to a shortlist, but not against an asked-for order or match, and pages without repeats", async () => {
  const wide = await search("calm fintech");
  expect([wide.match, wide.ids[0], wide.ids.includes("Late")]).toEqual(["any", "Quill", true]);
  expect((await search("calm fintech", "&kind=font-family&match=all")).ids).toEqual(["Quill"]);
  expect((await search("calm fintech", "&kind=font-family&sort=newest")).ids).toEqual(["Quill"]);
  const seen: string[] = [];
  for (let cursor: string | null = "0"; cursor !== null;) { const p = await search("calm fintech", `&kind=font-family&limit=1&cursor=${cursor}`); seen.push(...p.ids); cursor = p.pageInfo.nextCursor; }
  expect(seen).toEqual(wide.ids);
});

it("leaves a search over more than fonts as it was", async () => {
  expect((await search("poster", "&kinds=image,font-family")).ids).toEqual(["Poster", "photo"]);
});
