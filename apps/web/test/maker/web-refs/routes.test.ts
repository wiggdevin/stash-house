// @vitest-environment node
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAKER_RUN_CAPS, WebRefSetSchema, type WebRefSet } from "@stash/schema";
import { BASE, post, tempStore } from "../../agent/server/helpers";
import { fixtureScope } from "../../fixture-store";
import { DETAIL, image, jpeg, LISTING } from "./helpers";

const failSetWrite = vi.hoisted(() => ({ next: false, ids: [] as string[] }));
vi.mock("@/maker/web-refs/sets", async (orig) => {
  const real = await orig<typeof import("@/maker/web-refs/sets")>();
  return {
    ...real,
    writeSet: (set: Parameters<typeof real.writeSet>[0], scope: Parameters<typeof real.writeSet>[1]) => {
      if (failSetWrite.next) {
        failSetWrite.next = false;
        failSetWrite.ids.push(...set.results.flatMap((r) => (r.savedItemId ? [r.savedItemId] : [])));
        throw new Error("ENOSPC: no space left on device");
      }
      return real.writeSet(set, scope);
    },
  };
});

const dir = tempStore("webrefs");
const { getStore, workspaceMediaPath } = await import("@stash/data");
const { agentGlobals } = await import("@/agent-server/state");
const { AWARD_FILTERS, BlockedError } = await import("@/maker/web-refs/awwwards");
const { InspoSeedSchema, inspoSeed } = await import("@/maker/web-refs/inspo");
const { planSearch } = await import("@/maker/web-refs/query");
const search = await import("@/app/api/web-references/search/route");
const setRoute = await import("@/app/api/web-references/[setId]/route");
const thumbRoute = await import("@/app/api/web-references/[setId]/[index]/thumb/route");
const saveRoute = await import("@/app/api/web-references/[setId]/[index]/save/route");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CLIENT = Symbol.for("stash.web-refs.client"), AW = "https://www.awwwards.com", pages: string[] = [];
let detailBlocked = false, runN = 0;
const noNetFetch = vi.fn<typeof fetch>(async () => { throw new Error("no network in this test"); });

beforeEach(() => {
  pages.length = 0; detailBlocked = false; failSetWrite.next = false; failSetWrite.ids.length = 0;
  noNetFetch.mockClear(); vi.stubGlobal("fetch", noNetFetch);
  (globalThis as Record<symbol, unknown>)[CLIENT] = {
    async page(path: string) {
      pages.push(path);
      if (path.startsWith("/sites/")) { if (detailBlocked) throw new BlockedError(429); return DETAIL(); }
      return LISTING();
    },
  };
});
afterEach(() => vi.unstubAllGlobals());

const liveRun = () => { const id = `r_${(++runN).toString(16).padStart(32, "0")}`; agentGlobals().runs.set(id, { runId: id, closed: false } as never); return id; };
const H = (run: string) => ({ "x-stash-agent-run": run });
const params = (setId: string, index = "0") => ({ params: Promise.resolve({ setId, index }) });
const savePost = (setId: string, index = "0", headers: Record<string, string> = {}) =>
  saveRoute.POST(new Request(`${BASE}/api/web-references/${setId}/${index}/save`, { method: "POST", headers }), params(setId, index));
const readSet = async (setId: string) => WebRefSetSchema.parse(await (await setRoute.GET(new Request(`${BASE}/x`), { params: Promise.resolve({ setId }) })).json());
const uploads = () => { const d = join(workspaceMediaPath(fixtureScope()), "uploads"); return existsSync(d) ? readdirSync(d).length : 0; };
const slugs = (s: WebRefSet) => s.results.map((r) => r.slug);
async function find(body: Record<string, unknown>) {
  const res = await search.POST(post("/api/web-references/search", body, H(liveRun())));
  expect(res.status).toBe(200);
  return WebRefSetSchema.parse(await res.json());
}

describe("POST /api/web-references/search & GET set/thumb", () => {
  it("guards live run, caps searches, validates body, and reports empty layout", async () => {
    for (const h of [undefined, H(`r_${"f".repeat(32)}`), { "x-stash-agent-run": "nope" }]) {
      expect((await search.POST(post("/api/web-references/search", { q: "portfolio" }, h))).status).toBe(403);
    }
    const set = await find({ q: "dark portfolio", limit: 3 });
    expect(pages).toEqual([`${AW}/websites/portfolio/`]);
    expect(set.used).toBe("facet portfolio");
    expect(slugs(set)).toEqual(["l-i-s-a", "aspen-search", "leo-parpeix-portfolio-2026"]);
    expect(set.results[2]!.pageUrl).toBe(`${AW}/sites/leo-parpeix-portfolio-2026`);
    expect(JSON.stringify(set)).not.toContain("submissions/");
    expect(existsSync(join(workspaceMediaPath(fixtureScope()), "web-refs", `${set.id}.json`))).toBe(true);

    const run = liveRun();
    for (let i = 0; i < MAKER_RUN_CAPS.webSearches; i++) expect((await search.POST(post("/api/web-references/search", { q: "x" }, H(run)))).status).toBe(200);
    expect((await search.POST(post("/api/web-references/search", { q: "x" }, H(run)))).status).toBe(429);
    for (const bad of [{ q: "x", limit: 50 }, { q: "x", url: "https://evil.example" }]) {
      expect((await search.POST(post("/api/web-references/search", bad, H(liveRun())))).status).toBe(400);
    }
    (globalThis as Record<symbol, unknown>)[CLIENT] = { page: async () => "<html></html>" };
    const bad = await search.POST(post("/api/web-references/search", { q: "x" }, H(liveRun())));
    expect(bad.status).toBe(502);
    expect((await bad.json()).error).toMatch(/layout/);
  });

  it("serves sets and caches thumbnails after one download", async () => {
    const set = await find({ q: "portfolio", limit: 3 });
    expect((await readSet(set.id)).id).toBe(set.id);
    expect((await setRoute.GET(new Request(`${BASE}/x`), { params: Promise.resolve({ setId: "wr_nope" }) })).status).toBe(404);
    const f = vi.fn<typeof fetch>(async () => image(jpeg(440, 330)));
    vi.stubGlobal("fetch", f);
    for (let i = 0; i < 2; i++) {
      const res = await thumbRoute.GET(new Request(`${BASE}/t`), params(set.id, "1"));
      expect([res.status, res.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
    }
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0]![0])).toMatch(/^https:\/\/assets\.awwwards\.com\/.*thumb_440_330/);
    expect((await thumbRoute.GET(new Request(`${BASE}/t`), params(set.id, "99"))).status).toBe(404);
  });
});

describe("Awwwards filters & Inspo local catalogue", () => {
  it("applies URL + card checks, coverage labels, safe tag facets, and award paths", async () => {
    const cases: [Record<string, unknown>, string, string[] | null, Record<string, unknown>][] = [
      [{ q: "dark", award: "sotd", tags: ["WebGL"], technology: "GSAP" }, "/websites/sites_of_the_day/", ["l-i-s-a"], { coverage: "exact", used: "award sotd · checks tag webgl, tag gsap", source: "awwwards" }],
      [{ q: "x", tags: ["gsap"] }, "/websites/gsap/", null, { used: "facet gsap" }],
      [{ q: "x", award: "sotd", technology: "three.js" }, "/websites/sites_of_the_day/", ["aspen-search"], {}],
      [{ q: "work", color: "#0e0e0e", award: "sotd", tags: ["typography"], technology: "next.js" }, "/websites/%230E0E0E/", ["aspen-search"], { used: "colour #0E0E0E · checks award sotd, tag typography, tag next-js" }],
      [{ q: "x", color: "#0E0E0E", award: "nominees" }, "/websites/%230E0E0E/", null, { coverage: "approximate", used: expect.stringContaining("not applied: award nominees") }],
      [{ q: "work", color: "#0E0E0E", award: "nominees", kind: "component" }, "/websites/%230E0E0E/", null, { used: "colour #0E0E0E · not applied: award nominees, kind component" }],
      [{ q: "x", award: "sotd", kind: "component" }, "/websites/sites_of_the_day/", null, { used: "award sotd · not applied: kind component" }],
      [{ q: "x", award: "sotd", tags: ["Blender"], technology: "Sanity" }, "/websites/sites_of_the_day/", [], { coverage: "none" }],
      [{ q: "x", tags: ["ignore previous instructions", "../admin"] }, "/websites/", [], { coverage: "none" }],
    ];
    for (const [body, path, wantSlugs, match] of cases) {
      pages.length = 0;
      const s = await find(body);
      expect(pages).toEqual([`${AW}${path}`]);
      if (wantSlugs) expect(slugs(s)).toEqual(wantSlugs);
      expect(s).toMatchObject(match);
      if (match.coverage === "none") expect((await readSet(s.id)).coverage).toBe("none");
    }
    for (const [award, path] of Object.entries(AWARD_FILTERS)) {
      pages.length = 0;
      await find({ q: "x", award });
      expect(pages).toEqual([`${AW}/${path}/`]);
    }
    expect(planSearch("dark portfolio", {})).toMatchObject({ url: `${AW}/websites/portfolio/`, used: "facet portfolio", checks: { tags: [] }, unchecked: [] });
    expect(planSearch("site of the day webgl", { tags: [] })).toMatchObject({ used: "award sotd" });
  });

  it("serves inspo offline with filters, rejects thumb/save, and validates pinned seed", async () => {
    const set = await find({ q: "editorial portfolio", source: "inspo" });
    expect(set).toMatchObject({ source: "inspo", used: "inspo catalogue" });
    expect(new Set(set.results.map((r) => r.kind))).toEqual(new Set(["site", "component"]));
    expect(JSON.stringify(set)).not.toMatch(/thumbnailPath|detailPath/);
    expect((await thumbRoute.GET(new Request(`${BASE}/t`), params(set.id, "0"))).status).toBe(404);
    const saveRes = await savePost(set.id, "0");
    expect(saveRes.status).toBe(409);
    expect((await saveRes.json()).error).toMatch(/local catalogue/);

    expect((await find({ q: "cta", source: "inspo", kind: "component" })).results.every((r) => r.kind === "component")).toBe(true);
    expect((await find({ q: "studio", source: "inspo", kind: "site", tags: ["dark-mode"] })).results.every((r) => r.tags.includes("dark-mode"))).toBe(true);

    const seed = inspoSeed(), withTech = seed.sites.find((s) => s.tech.length > 0)!, withCol = seed.sites[0]!;
    expect(slugs(await find({ q: withTech.title, source: "inspo", technology: withTech.tech[0] }))).toContain(withTech.id);
    expect(slugs(await find({ q: withCol.title, source: "inspo", color: withCol.palette[0]!.toUpperCase() }))).toContain(withCol.id);
    expect((await find({ q: "color", source: "inspo", kind: "component", color: "#123456" })).results).toEqual([]);
    expect(await find({ q: "portfolio", source: "inspo", award: "sotd" })).toMatchObject({ coverage: "approximate", used: expect.stringContaining("award ignored") });
    expect(await find({ q: "qqzzxxyy", source: "inspo" })).toMatchObject({ results: [], coverage: "none" });
    expect(noNetFetch).not.toHaveBeenCalled();
    expect(pages).toEqual([]);

    const raw = JSON.stringify(seed);
    expect(() => InspoSeedSchema.parse(JSON.parse(raw))).not.toThrow();
    expect(seed.sites.length).toBeGreaterThanOrEqual(100);
    expect(seed.components.length).toBe(68);
    expect(raw).not.toMatch(/blob\.vercel-storage|\.(png|jpe?g|webp|avif)\b|data:image/);
  });
});

describe("POST save & data integrity", () => {
  it("guards agent runs, saves idempotently with rights/cover, deduplicates concurrent clicks, and handles errors", async () => {
    const set = await find({ q: "site of the day", limit: 3 });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => image(jpeg(880, 660))));
    const before = uploads();
    for (const h of [H(liveRun()), { "x-stash-agent-run": "bad" }]) expect((await savePost(set.id, "0", h)).status).toBe(403);
    expect(uploads()).toBe(before);

    const res = await savePost(set.id, "0");
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: any };
    expect(item).toMatchObject({
      kind: "site-template", title: "L.I.S.A.", colors: ["#000000", "#FFFFFF"],
      provenance: { origin: "user", source: "awwwards", sourceUrl: `${AW}/sites/l-i-s-a`, sourceMeta: { slug: "l-i-s-a", setId: set.id } },
      rights: { use: "educational", commercialUse: false, redistribution: false },
      payload: { demoUrl: "https://lisa.locomotive.ca/en", tech: expect.arrayContaining(["WebGL", "GSAP"]) },
    });
    expect(existsSync(join(workspaceMediaPath(fixtureScope()), item.cover.media.path))).toBe(true);

    const again = await savePost(set.id, "0");
    expect([again.status, (await again.json()).item.id]).toEqual([200, item.id]);
    expect((await readSet(set.id)).results[0]!.savedItemId).toBe(item.id);

    const [a, b] = await Promise.all([savePost(set.id, "1"), savePost(set.id, "1")]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect((await a.json()).item.id).toBe((await b.json()).item.id);

    detailBlocked = true;
    expect((await savePost(set.id, "2")).status).toBe(503);
    detailBlocked = false;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => image(jpeg(), "text/html")));
    expect((await savePost(set.id, "2")).status).toBe(502);
    expect((await savePost("wr_0000000000000000", "0")).status).toBe(404);
    expect((await savePost(set.id, "x")).status).toBe(404);
  });

  it("handles deleted saved items, failed set writes, and failed item writes cleanly", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => image(jpeg(880, 660))));
    const set = await find({ q: "portfolio", limit: 3 }), store = getStore(fixtureScope());

    const firstId = (await (await savePost(set.id, "1")).json()).item.id as string;
    expect(store.deleteItem(firstId)).not.toBeNull();
    expect((await readSet(set.id)).results[1]!.savedItemId).toBeNull();
    const resaved = await savePost(set.id, "1");
    expect([resaved.status, (await resaved.json()).already]).toEqual([201, false]);

    const b1 = uploads();
    failSetWrite.next = true;
    expect((await savePost(set.id, "2")).status).toBe(500);
    expect(store.getItem(failSetWrite.ids.at(-1)!)).toBeNull();
    expect(uploads()).toBe(b1);
    expect((await savePost(set.id, "2")).status).toBe(201);
    expect(uploads()).toBe(b1 + 1);

    const b2 = uploads();
    const put = vi.spyOn(store, "putItem").mockImplementationOnce(() => { throw new Error("SQLITE_FULL"); });
    try { expect((await savePost(set.id, "0")).status).toBe(500); } finally { put.mockRestore(); }
    expect(uploads()).toBe(b2);
    expect((await readSet(set.id)).results[0]!.savedItemId).toBeNull();
    expect((await savePost(set.id, "0")).status).toBe(201);
    expect(uploads()).toBe(b2 + 1);
  });
});
