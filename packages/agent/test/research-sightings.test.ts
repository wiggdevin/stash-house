import { describe, expect, it } from "vitest";
import { provenanceForSave, rememberResearchProvenance, REMEMBERED_RESULTS_MAX, REMEMBERED_SIGHTINGS_MAX, researchMemory } from "../src/research-provenance";
import { TOOL_HANDLERS as H } from "../src/tools";
import { makeTestCtx } from "./helpers";

// One result id names a URL. Two searches that find the same URL return the same id with different provenance: each
// is its own sighting, and a save sends the one the agent chose.

const ID = "rr_0123456789abcdef", URL_ = "https://example.com/poster.png";
const T1 = "2026-12-19T22:00:00.000Z", T2 = "2026-12-19T22:01:00.000Z", T3 = "2026-12-19T22:02:00.000Z";
const A = { source: "awwwards", query: "swiss poster", pageUrl: "https://www.awwwards.com/sites/a", retrievedAt: T1, alsoFoundIn: [] as string[] };
const B = { source: "inspo", query: "grid poster", pageUrl: "https://inspo.example/b", retrievedAt: T2, alsoFoundIn: [] as string[] };
const hit = (provenance: object, id = ID, url = URL_) => ({ id, title: "Poster", url, source: (provenance as { source: string }).source, savable: true, provenance });

function twoSearches() {
  const searches: Record<string, object> = { "swiss poster": A, "grid poster": B };
  const { ctx, calls } = makeTestCtx({
    routes: {
      "POST /agent/research": (c) => (c.body.action === "search"
        ? [200, { results: [hit(searches[c.body.query]!)], warnings: [] }]
        : [201, { item: { id: "web_1" }, deduplicated: false, provenance: { ...(c.body.provenance ?? {}), verified: false, evidence: "insufficient" } }]),
    },
  });
  return { ctx, calls, saved: () => calls.at(-1)!.body };
}

describe("save_web_asset sends the sighting the agent chose", () => {
  it("keeps both searches' sightings of one URL apart: either choice is sent as made, and an id alone stays unverified", async () => {
    const { ctx, saved } = twoSearches();
    await H.research_web(ctx, { query: "swiss poster", sources: ["awwwards"] });
    await H.research_web(ctx, { query: "grid poster", sources: ["inspo"] });

    // the first search's provenance, whole: sent as given, not the later search's
    await H.save_web_asset(ctx, { url: URL_, resultId: ID, provenance: A as never });
    expect(saved()).toEqual({ action: "save", url: URL_, resultId: ID, provenance: A });
    // the control: choosing the second sends the second
    await H.save_web_asset(ctx, { url: URL_, resultId: ID, provenance: B as never });
    expect(saved().provenance).toEqual(B);
    // the id alone fits both searches: nothing is filled in, so the route cannot verify either
    await H.save_web_asset(ctx, { url: URL_, resultId: ID });
    expect(saved()).toEqual({ action: "save", url: URL_, resultId: ID });
    // a partial claim that fits one sighting only is filled from that one, and keeps its own fields
    await H.save_web_asset(ctx, { url: URL_, resultId: ID, provenance: { source: "awwwards" } });
    expect(saved().provenance).toEqual(A);
    await H.save_web_asset(ctx, { url: URL_, resultId: ID, provenance: { source: "inspo", query: "  grid   poster " } });
    expect(saved().provenance).toEqual({ ...B, query: "  grid   poster " });
    // a claim that mixes the two fits neither, and goes as given
    const mixed = { source: "awwwards", query: "grid poster" };
    await H.save_web_asset(ctx, { url: URL_, resultId: ID, provenance: mixed as never });
    expect(saved().provenance).toEqual(mixed);
  });

  it("treats a repeat of the same search as one sighting, and the same search later as another", async () => {
    const memory = researchMemory();
    rememberResearchProvenance(memory, { results: [hit(A)] });
    rememberResearchProvenance(memory, { results: [hit({ ...A, alsoFoundIn: [] })] }); // the same sighting again
    expect(provenanceForSave(memory, ID, undefined)).toEqual(A);
    rememberResearchProvenance(memory, { results: [hit({ ...A, retrievedAt: T3 })] }); // the same query, searched again
    expect(provenanceForSave(memory, ID, undefined)).toBeUndefined();
    expect(provenanceForSave(memory, ID, { source: "awwwards" })).toEqual({ source: "awwwards" });
    expect(provenanceForSave(memory, ID, { source: "awwwards", retrievedAt: "2026-12-19T22:00:00Z" })).toEqual({ ...A, retrievedAt: "2026-12-19T22:00:00Z" });
    expect(provenanceForSave(memory, ID, { ...A, retrievedAt: T3 })).toEqual({ ...A, retrievedAt: T3 });
  });

  it("fills nothing for a result whose earlier sightings were forgotten, by eviction or by too many sightings", async () => {
    // evicted: the id comes back after 500 others pushed it out, so an earlier sighting may be gone
    const memory = researchMemory();
    rememberResearchProvenance(memory, { results: [hit(A)] });
    for (let i = 0; i < REMEMBERED_RESULTS_MAX; i++) rememberResearchProvenance(memory, { results: [hit(B, `rr_${i.toString(16).padStart(16, "0")}`, `https://example.com/${i}.png`)] });
    expect(memory.results.has(ID)).toBe(false);
    expect(provenanceForSave(memory, ID, undefined)).toBeUndefined();
    expect(provenanceForSave(memory, ID, { source: "awwwards" })).toEqual({ source: "awwwards" });
    rememberResearchProvenance(memory, { results: [hit(B)] });
    expect(provenanceForSave(memory, ID, undefined)).toBeUndefined();
    expect(provenanceForSave(memory, ID, { source: "inspo" })).toEqual({ source: "inspo" });
    expect(provenanceForSave(memory, ID, B)).toEqual(B); // a whole claim always goes as given
    // a result seen again keeps its place: the least recently seen id goes first
    const fresh = researchMemory();
    rememberResearchProvenance(fresh, { results: [hit(A)] });
    for (let i = 0; i < REMEMBERED_RESULTS_MAX - 1; i++) {
      rememberResearchProvenance(fresh, { results: [hit(B, `rr_${i.toString(16).padStart(16, "0")}`, `https://example.com/${i}.png`)] });
      if (i === 10) rememberResearchProvenance(fresh, { results: [hit(A)] });
    }
    rememberResearchProvenance(fresh, { results: [hit(B, "rr_ffffffffffffffff", "https://example.com/last.png")] });
    expect(provenanceForSave(fresh, ID, undefined)).toEqual(A);

    // too many sightings of one result: the oldest goes, and the id is no longer filled in
    const many = researchMemory();
    for (let i = 0; i <= REMEMBERED_SIGHTINGS_MAX; i++) rememberResearchProvenance(many, { results: [hit({ ...A, retrievedAt: new Date(Date.parse(T1) + i * 1000).toISOString() })] });
    expect(many.results.get(ID)!.sightings).toHaveLength(REMEMBERED_SIGHTINGS_MAX);
    expect(provenanceForSave(many, ID, { source: "awwwards", retrievedAt: T1 })).toEqual({ source: "awwwards", retrievedAt: T1 });
    expect(provenanceForSave(many, ID, { source: "awwwards", retrievedAt: "2026-12-19T22:00:08.000Z" })).toEqual({ source: "awwwards", retrievedAt: "2026-12-19T22:00:08.000Z" });
  });

  it("past the forgotten-id limit every newly seen id counts as possibly forgotten", async () => {
    const memory = researchMemory();
    for (let i = 0; i < REMEMBERED_RESULTS_MAX + 5001; i++) rememberResearchProvenance(memory, { results: [hit(B, `rr_${i.toString(16).padStart(16, "0")}`, `https://example.com/${i}.png`)] });
    expect(memory.overflow).toBe(true);
    rememberResearchProvenance(memory, { results: [hit(A)] });
    expect(provenanceForSave(memory, ID, undefined)).toBeUndefined();
  });
});
