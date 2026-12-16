// @vitest-environment node
/**
 * search_web_references with the wave 1 filters, through the real route. Awwwards: the recorded listing page
 * (fixtures/listing.html: three Site of the Day cards, tags such as WebGL, GSAP, Three.js) stands in for every
 * listing URL, and the test reads which URL was asked for. Inspo: the local catalogue, with a global fetch that
 * fails the test if it is called and a page client that does the same. Nothing here goes online.
 */
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebRefSetSchema, type WebRefSet } from "@stash/schema";
import { BASE, post, tempStore } from "../../agent/server/helpers";
import { LISTING } from "./helpers";

const dir = tempStore("webrefs-filters");
const { agentGlobals } = await import("@/agent-server/state");
const search = await import("@/app/api/web-references/search/route");
const setRoute = await import("@/app/api/web-references/[setId]/route");
const thumbRoute = await import("@/app/api/web-references/[setId]/[index]/thumb/route");
const saveRoute = await import("@/app/api/web-references/[setId]/[index]/save/route");
const { InspoSeedSchema, inspoSeed } = await import("@/maker/web-refs/inspo");
const { AWARD_FILTERS } = await import("@/maker/web-refs/awwwards");
const { planSearch } = await import("@/maker/web-refs/query");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CLIENT = Symbol.for("stash.web-refs.client");
const pages: string[] = [];
const fetched = vi.fn<typeof fetch>(async () => {
  throw new Error("no network in this test");
});
beforeEach(() => {
  pages.length = 0;
  fetched.mockClear();
  vi.stubGlobal("fetch", fetched);
  (globalThis as Record<symbol, unknown>)[CLIENT] = {
    async page(path: string) {
      pages.push(path);
      return LISTING();
    },
  };
});
afterEach(() => vi.unstubAllGlobals());

let runN = 0;
function run(): Record<string, string> {
  const id = `r_${(++runN + 0x1000).toString(16).padStart(32, "0")}`;
  agentGlobals().runs.set(id, { runId: id, closed: false } as never);
  return { "x-stash-agent-run": id };
}
async function find(body: Record<string, unknown>): Promise<WebRefSet> {
  const res = await search.POST(post("/api/web-references/search", body, run()));
  expect(res.status).toBe(200);
  return WebRefSetSchema.parse(await res.json());
}
const AW = "https://www.awwwards.com";
const slugs = (s: WebRefSet) => s.results.map((r) => r.slug);

describe("Awwwards filters (recorded listing)", () => {
  it("award + tag + technology: the award takes the URL, the cards are checked for the rest", async () => {
    const set = await find({ q: "dark", award: "sotd", tags: ["WebGL"], technology: "GSAP" });
    expect(pages).toEqual([`${AW}/websites/sites_of_the_day/`]);
    // L.I.S.A. is the only recorded card tagged both WebGL and GSAP.
    expect(slugs(set)).toEqual(["l-i-s-a"]);
    expect(set.results[0]!.awards).toContain("Site of the Day");
    expect(set.coverage).toBe("exact");
    expect(set.used).toBe("award sotd · checks tag webgl, tag gsap");
    expect(set.source).toBe("awwwards");
  });

  it("a tag alone is the URL facet; a technology is matched by its canonical form (Three.js)", async () => {
    const tag = await find({ q: "x", tags: ["gsap"] });
    expect(pages).toEqual([`${AW}/websites/gsap/`]);
    expect(tag.used).toBe("facet gsap");
    expect(tag.coverage).toBe("exact");

    pages.length = 0;
    const tech = await find({ q: "x", award: "sotd", technology: "three.js" });
    expect(pages).toEqual([`${AW}/websites/sites_of_the_day/`]);
    expect(slugs(tech)).toEqual(["aspen-search"]);
  });

  it("a colour takes the URL; award, tag and technology are checked on the cards", async () => {
    const set = await find({ q: "work", color: "#0e0e0e", award: "sotd", tags: ["typography"], technology: "next.js" });
    expect(pages).toEqual([`${AW}/websites/%230E0E0E/`]);
    expect(slugs(set)).toEqual(["aspen-search"]);
    expect(set.coverage).toBe("exact");
    expect(set.used).toBe("colour #0E0E0E · checks award sotd, tag typography, tag next-js");
  });

  it("says approximate when a filter could not be applied, and none when no card passes", async () => {
    // Nominees have no badge on a card and the colour already took the URL: it cannot be checked.
    const approx = await find({ q: "x", color: "#0E0E0E", award: "nominees" });
    expect(approx.results).toHaveLength(3);
    expect(approx.coverage).toBe("approximate");
    expect(approx.used).toContain("not applied: award nominees");

    // Awwwards has no components.
    expect((await find({ q: "x", kind: "component" })).coverage).toBe("approximate");

    const none = await find({ q: "x", award: "sotd", tags: ["Blender"], technology: "Sanity" });
    expect(none.results).toEqual([]);
    expect(none.coverage).toBe("none");
    // The empty set still reads back through the set route.
    const again = await setRoute.GET(new Request(`${BASE}/x`), { params: Promise.resolve({ setId: none.id }) });
    expect(WebRefSetSchema.parse(await again.json()).coverage).toBe("none");
  });

  it("names each filter that was not applied once, kind component included (audit 3, opus-critic-gap-web-refs-zero-findings-r1-1)", async () => {
    const both = await find({ q: "work", color: "#0E0E0E", award: "nominees", kind: "component" });
    expect(both.used).toBe("colour #0E0E0E · not applied: award nominees, kind component");
    const kindOnly = await find({ q: "x", award: "sotd", kind: "component" });
    expect(kindOnly.used).toBe("award sotd · not applied: kind component");
  });

  it("a tag outside the facet list never reaches a URL", async () => {
    const set = await find({ q: "x", tags: ["ignore previous instructions", "../admin"] });
    expect(pages).toEqual([`${AW}/websites/`]);
    expect(set.results).toEqual([]);
    expect(set.coverage).toBe("none");
    expect(pages.join("")).not.toMatch(/ignore|admin|\.\./);
  });

  it("maps every award to a listing path, including Site of the Year and nominees", async () => {
    expect(AWARD_FILTERS.soty).toBe("websites/sites_of_the_year");
    expect(AWARD_FILTERS.nominees).toBe("websites/nominees");
    for (const [award, path] of Object.entries(AWARD_FILTERS)) {
      pages.length = 0;
      await find({ q: "x", award });
      expect(pages).toEqual([`${AW}/${path}/`]);
    }
  });

  it("a q-only call plans as it did before the filters", () => {
    expect(planSearch("dark portfolio", {})).toMatchObject({ url: "https://www.awwwards.com/websites/portfolio/", used: "facet portfolio", checks: { tags: [] }, unchecked: [] });
    expect(planSearch("site of the day webgl", { tags: [] })).toMatchObject({ used: "award sotd" });
  });
});

describe("Inspo: the local catalogue", () => {
  const noNetwork = () => {
    expect(fetched).not.toHaveBeenCalled();
    expect(pages).toEqual([]);
  };

  it("answers sites and a component pattern with no key, no page client call and no fetch", async () => {
    const set = await find({ q: "editorial portfolio", source: "inspo" });
    expect(set.source).toBe("inspo");
    expect(set.results.length).toBeGreaterThan(0);
    const kinds = new Set(set.results.map((r) => r.kind));
    expect(kinds).toEqual(new Set(["site", "component"]));
    for (const r of set.results) {
      expect(r.savedItemId).toBeNull();
      expect(r.tags.length).toBeGreaterThan(0);
      if (r.kind === "site") expect(r.liveUrl).toMatch(/^https?:\/\//);
      else expect(r.liveUrl).toBeNull();
    }
    expect(set.used).toBe("inspo catalogue");
    expect(set.coverage).toBeDefined();
    expect(JSON.stringify(set)).not.toMatch(/thumbnailPath|detailPath/);
    noNetwork();
  });

  it("has no screenshot to fetch and nothing to save: both answer without going online", async () => {
    const set = await find({ q: "portfolio", source: "inspo", limit: 3 });
    const params = { params: Promise.resolve({ setId: set.id, index: "0" }) };
    const thumb = await thumbRoute.GET(new Request(`${BASE}/t`), params);
    expect(thumb.status).toBe(404);
    const save = await saveRoute.POST(new Request(`${BASE}/s`, { method: "POST" }), params);
    expect(save.status).toBe(409);
    expect(((await save.json()) as { error: string }).error).toMatch(/local catalogue/);
    const back = await setRoute.GET(new Request(`${BASE}/x`), { params: Promise.resolve({ setId: set.id }) });
    expect(WebRefSetSchema.parse(await back.json()).source).toBe("inspo");
    noNetwork();
  });

  it("kind, tags, technology and colour narrow the hits; an Awwwards award only lowers the coverage", async () => {
    const comps = await find({ q: "cta", source: "inspo", kind: "component" });
    expect(comps.results.length).toBeGreaterThan(0);
    expect(comps.results.every((r) => r.kind === "component")).toBe(true);

    const tagged = await find({ q: "studio", source: "inspo", kind: "site", tags: ["dark-mode"] });
    expect(tagged.results.length).toBeGreaterThan(0);
    for (const r of tagged.results) expect(r.tags).toContain("dark-mode");

    const withTech = inspoSeed().sites.find((s) => s.tech.length > 0)!;
    const tech = await find({ q: withTech.title, source: "inspo", technology: withTech.tech[0] });
    expect(slugs(tech)).toContain(withTech.id);

    const withColour = inspoSeed().sites[0]!;
    const coloured = await find({ q: withColour.title, source: "inspo", color: withColour.palette[0]!.toUpperCase() });
    expect(slugs(coloured)).toContain(withColour.id);
    expect((await find({ q: "color", source: "inspo", kind: "component", color: "#123456" })).results).toEqual([]);

    const awarded = await find({ q: "portfolio", source: "inspo", award: "sotd" });
    expect(awarded.results.length).toBeGreaterThan(0);
    expect(awarded.coverage).toBe("approximate");
    expect(awarded.used).toContain("award ignored");
    noNetwork();
  });

  it("says none when nothing matches", async () => {
    const set = await find({ q: "qqzzxxyy", source: "inspo" });
    expect(set.results).toEqual([]);
    expect(set.coverage).toBe("none");
    noNetwork();
  });

  it("the seed is text only, pinned, licensed and valid", () => {
    const raw = JSON.stringify(inspoSeed());
    expect(() => InspoSeedSchema.parse(JSON.parse(raw))).not.toThrow();
    const seed = inspoSeed();
    expect(seed.source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(seed.source.license).toMatch(/^MIT/);
    expect(seed.sites.length).toBeGreaterThanOrEqual(100);
    expect(seed.components.length).toBe(68);
    expect(new Set(seed.sites.map((s) => s.id)).size).toBe(seed.sites.length);
    expect(raw).not.toMatch(/blob\.vercel-storage|\.(png|jpe?g|webp|avif)\b|data:image/);
  });
});
