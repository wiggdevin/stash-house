// @vitest-environment node
// Source choice, provenance and save idempotency for web research. Local fixtures only, nothing reaches the network.
//
// Fixture seam (reuse it in other suites): mock `node:dns/promises` (lookup -> a public address) and stub the global
// fetch with a vi.fn (safeFetch uses a mocked global fetch instead of its pinned https client), then mock the
// search adapters `@/maker/web-refs/inspo` (searchInspo), `@/maker/web-refs/service` (searchWebReferences) and
// `@/inspo/twentyfirst` (searchComponents). General web search goes through that fetch stub at
// https://api.duckduckgo.com/?q=<query>&format=json&no_html=1&skip_disambig=1. Agent-run saves and their undo
// records are covered with real live runs in research-journal.test.ts.
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUserItem, getStore } from "@stash/data";
import { CreateItemInputSchema, ResearchResultItemSchema, type ResearchSaveProvenance, type StashItem, type StoreScope } from "@stash/schema";
import { solidPng } from "@/agent-server/providers/mock";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const dir = tempStore("research-sources");
const scope: StoreScope = fixtureScope();

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  searchInspo: vi.fn(),
  searchWebReferences: vi.fn(),
  searchComponents: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("@/maker/web-refs/inspo", async (orig) => ({
  ...(await orig<typeof import("@/maker/web-refs/inspo")>()),
  searchInspo: mocks.searchInspo,
}));
vi.mock("@/maker/web-refs/service", () => ({ searchWebReferences: mocks.searchWebReferences }));
vi.mock("@/inspo/twentyfirst", () => ({ searchComponents: mocks.searchComponents }));

const research = await import("@/agent-server/research");
const { researchResultId, researchSourceOf, researchWeb, saveWebAsset } = research;
const route = await import("@/app/api/agent/research/route");

type InspoHit = { slug: string; title: string; tags: string[]; pageUrl: string; liveUrl: string | null; kind: "site" | "component" };
const inspoHit = (i: number, host = "inspo.example"): InspoHit => ({
  slug: `site-${i}`, title: `Inspo site ${i}`, tags: ["minimal"], pageUrl: `https://${host}/${i}`, liveUrl: `https://${host}/${i}`, kind: "site",
});
const awwwardsHit = (i: number, host = "live.example") => ({
  title: `Awwwards site ${i}`, liveUrl: `https://${host}/${i}`, pageUrl: `https://www.awwwards.com/sites/site-${i}`, studio: "Studio", awards: ["SOTD"], tags: ["portfolio"],
});

const html = (body: string, head = "") => new Response(`<html><head>${head}</head><body>${body}</body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
const png = (seed: number) => new Response(new Uint8Array(solidPng(16, 16, [seed % 256, (seed * 7) % 256, (seed * 13) % 256])), { status: 200, headers: { "content-type": "image/png" } });

/** A fetch stub answering by URL; anything unrouted fails the test loudly. */
function routeFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const fn = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const answer = routes[url];
    if (!answer) throw new Error(`unrouted fetch ${url}`);
    return answer();
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const jsonReq = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${BASE}/api/agent/research`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.stubEnv("TWENTYFIRST_API_KEY", "");
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mocks.searchInspo.mockReturnValue({ hits: [] });
  mocks.searchWebReferences.mockResolvedValue({ results: [] });
  mocks.searchComponents.mockResolvedValue({ mode: "results", query: "", results: [] });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const m of Object.values(mocks)) m.mockReset();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("explicit source choice", () => {
  it("normalises aliases and refuses unknown names, inherited object keys included", async () => {
    expect(researchSourceOf("Awwwards")).toBe("awwwards");
    expect(researchSourceOf(" catalog ")).toBe("inspo");
    expect(researchSourceOf("21st.dev")).toBe("21st");
    expect(researchSourceOf("page")).toBe("url");
    for (const name of ["awwards", "constructor", "__proto__", "toString", ""]) expect(researchSourceOf(name)).toBeNull();

    const fetchFn = routeFetch({});
    for (const sources of [["awwards"], ["inspo", "constructor"], ["__proto__"]]) {
      await expect(researchWeb(scope, { query: "grid", sources })).rejects.toMatchObject({ status: 400, extra: { reason: "unknown_source" } });
    }
    expect(fetchFn).not.toHaveBeenCalled();
    expect(mocks.searchInspo).not.toHaveBeenCalled();
  });

  it("runs only the chosen sources and lets a single chosen source fill the whole limit", async () => {
    const fetchFn = routeFetch({});
    mocks.searchInspo.mockReturnValue({ hits: Array.from({ length: 20 }, (_, i) => inspoHit(i)) });

    const out = await researchWeb(scope, { query: "minimal portfolio", sources: ["catalog"], limit: 20 });

    expect(out.sources).toEqual({ requested: ["inspo"], searched: ["inspo"], skipped: [], failed: [] });
    expect(mocks.searchInspo).toHaveBeenCalledWith(expect.objectContaining({ kind: "site" }), 20);
    expect(mocks.searchWebReferences).not.toHaveBeenCalled();
    expect(mocks.searchComponents).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled(); // no general web search
    expect(out.results).toHaveLength(20);
    expect(out.results.every((r) => r.source === "inspo" && r.provenance.source === "inspo")).toBe(true);
  });

  it("keeps the shared per-source caps when no source is chosen", async () => {
    routeFetch({ "https://api.duckduckgo.com/?q=grid&format=json&no_html=1&skip_disambig=1": () => Response.json({}) });
    await researchWeb(scope, { query: "grid", limit: 20 });
    expect(mocks.searchInspo).toHaveBeenCalledWith(expect.anything(), 8);
    expect(mocks.searchWebReferences).toHaveBeenCalledWith(expect.objectContaining({ limit: 6 }), scope);
    expect(mocks.searchComponents).not.toHaveBeenCalled(); // no key, not chosen
  });

  it("runs 21st.dev when chosen without a key and reports a links-only answer as a failure", async () => {
    routeFetch({});
    mocks.searchComponents.mockResolvedValue({ mode: "links", query: "button", reason: "no_key", home: "https://21st.dev/" });
    const out = await researchWeb(scope, { query: "button", sources: ["21st"] });
    expect(mocks.searchComponents).toHaveBeenCalledWith("button");
    expect(out.sources?.failed).toEqual([{ source: "21st", reason: "no_key", retryable: false }]);
    expect(out.warnings.some((w) => /links only \(no_key\)/.test(w))).toBe(true);
  });

  it("refuses a choice that cannot run before any network call", async () => {
    const fetchFn = routeFetch({});
    await expect(researchWeb(scope, { url: "https://studio.example/work", mode: "fetch", sources: ["awwwards"] }))
      .rejects.toMatchObject({ status: 400, extra: { reason: "source_conflict" } });
    await expect(researchWeb(scope, { query: "grid", sources: ["url"] }))
      .rejects.toMatchObject({ status: 400, extra: { reason: "source_unusable", skipped: [{ source: "url", reason: "no url given" }] } });
    await expect(researchWeb(scope, { query: "buttons", mode: "images", sources: ["21st"] }))
      .rejects.toMatchObject({ status: 400, extra: { reason: "source_unusable" } });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.searchComponents).not.toHaveBeenCalled();
  });

  it("skips chosen sources that cannot run alongside ones that can, and says why", async () => {
    routeFetch({});
    mocks.searchInspo.mockReturnValue({ hits: [inspoHit(1, "skip.example")] });
    const out = await researchWeb(scope, { query: "buttons", mode: "images", sources: ["21st", "inspo", "url"] });
    expect(out.sources).toMatchObject({
      requested: ["21st", "inspo", "url"],
      searched: ["inspo"],
      skipped: [{ source: "21st", reason: "21st.dev has no image results" }, { source: "url", reason: "no url given" }],
    });
    expect(mocks.searchComponents).not.toHaveBeenCalled();
  });

  it("does not inspect a given url unless url (or the legacy web) is chosen", async () => {
    const fetchFn = routeFetch({ "https://studio.example/page": () => html("", "<title>Studio page</title>") });
    mocks.searchInspo.mockReturnValue({ hits: [inspoHit(2, "urlskip.example")] });

    const inspoOnly = await researchWeb(scope, { query: "grid", url: "https://studio.example/page", sources: ["inspo"] });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(inspoOnly.results.map((r) => r.source)).toEqual(["inspo"]);
    expect(inspoOnly.warnings).toContain('url not inspected: source "url" was not chosen');

    const legacyWeb = await researchWeb(scope, { url: "https://studio.example/page", mode: "fetch", sources: ["web"] });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(legacyWeb.sources?.searched).toEqual(["url"]);
    expect(legacyWeb.results[0]).toMatchObject({ title: "Studio page", source: "url" });
  });

  it("isolates a failing source and keeps the others' results", async () => {
    routeFetch({});
    mocks.searchInspo.mockReturnValue({ hits: [inspoHit(3, "iso.example")] });
    mocks.searchWebReferences.mockRejectedValue(new Error("Awwwards could not be read"));
    const out = await researchWeb(scope, { query: "grid", sources: ["awwwards", "inspo"] });
    expect(out.results.map((r) => r.url)).toEqual(["https://iso.example/3"]);
    expect(out.sources?.failed).toEqual([{ source: "awwwards", reason: "Awwwards could not be read", retryable: false }]);
    expect(out.warnings).toContain("Awwwards unavailable: Awwwards could not be read");
  });
});

describe("result provenance", () => {
  it("gives every result a stable id, a savable flag and provenance that meets the shared contract", async () => {
    routeFetch({
      "https://gallery.example/work": () => html(
        '<img src="/shot-a.png" alt="Shot A"><video src="https://cdn.gallery.example/reel.mp4"></video>',
        '<title>Gallery</title><meta property="og:image" content="https://gallery.example/hero.jpg">',
      ),
    });
    mocks.searchInspo.mockReturnValue({ hits: [
      { ...inspoHit(4, "prov.example") },
      { slug: "old", title: "Plain http site", tags: [], pageUrl: "http://plain.example/", liveUrl: "http://plain.example/", kind: "site" },
      { slug: "component-hero", title: "Hero section", tags: ["hero"], pageUrl: "inspo:component/hero", liveUrl: null, kind: "component" },
    ] });
    mocks.searchWebReferences.mockResolvedValue({ results: [awwwardsHit(1, "prov-live.example")] });

    const out = await researchWeb(scope, { query: "gallery", url: "https://gallery.example/work", sources: ["url", "inspo", "awwwards"], limit: 20 });

    for (const r of out.results) expect(ResearchResultItemSchema.safeParse(r).success).toBe(true);
    const byUrl = new Map(out.results.map((r) => [r.url, r]));
    expect(byUrl.get("https://gallery.example/work")?.provenance).toMatchObject({ source: "url", query: null, pageUrl: null });
    expect(byUrl.get("https://gallery.example/shot-a.png")?.provenance).toMatchObject({ source: "url", pageUrl: "https://gallery.example/work" });
    expect(byUrl.get("https://cdn.gallery.example/reel.mp4")?.provenance.pageUrl).toBe("https://gallery.example/work");
    expect(byUrl.get("https://prov-live.example/1")?.provenance).toMatchObject({ source: "awwwards", query: "gallery", pageUrl: "https://www.awwwards.com/sites/site-1" });
    expect(byUrl.get("https://prov.example/4")?.provenance).toMatchObject({ source: "inspo", query: "gallery", pageUrl: null });
    expect(byUrl.get("http://plain.example/")?.savable).toBe(false);
    expect(byUrl.get("https://prov.example/4")?.savable).toBe(true);
    // A catalogue component note has no web page: left out before ranking, never sent as a broken link.
    expect(out.results.some((r) => r.url.startsWith("inspo:"))).toBe(false);
    expect(out.results.every((r) => r.provenance.retrievedAt === out.retrievedAt)).toBe(true);
    expect(byUrl.get("https://prov.example/4")?.id).toBe(researchResultId("https://prov.example/4"));
    expect(byUrl.get("https://prov.example/4")?.id).toMatch(/^rr_[0-9a-f]{16}$/);
  });

  it("merges a URL found by two sources into one result that names both", async () => {
    routeFetch({});
    const shared = "https://both.example/site";
    mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(5), pageUrl: shared, liveUrl: shared }] });
    mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(5), liveUrl: shared }] });

    const first = await researchWeb(scope, { query: "both", sources: ["awwwards", "inspo"] });
    expect(first.results).toHaveLength(1);
    expect(first.results[0]!.provenance.source).toBe("awwwards");
    expect(first.results[0]!.provenance.alsoFoundIn).toEqual(["inspo"]);

    const again = await researchWeb(scope, { query: "both", sources: ["inspo"] });
    expect(again.results[0]!.id).toBe(first.results[0]!.id);
  });
});

describe("save with provenance", () => {
  it("records verified provenance and credits the page an extracted image was found on", async () => {
    const page = "https://verified.example/work", image = "https://verified.example/shot.png", other = "https://verified.example/other.png";
    routeFetch({
      [page]: () => html('<img src="/shot.png" alt="Shot"><img src="/other.png" alt="Other">', "<title>Verified Studio</title>"),
      [image]: () => png(11),
      [other]: () => png(14),
    });
    const found = await researchWeb(scope, { url: page, mode: "images" });
    const shot = found.results.find((r) => r.url === image)!;
    const second = found.results.find((r) => r.url === other)!;

    const out = await saveWebAsset(scope, { url: image, resultId: shot.id, provenance: JSON.parse(JSON.stringify(shot.provenance)) });
    const item = out.item as StashItem;
    expect(out.provenance).toEqual({ source: "url", query: null, pageUrl: page, retrievedAt: found.retrievedAt, resultId: shot.id, alsoFoundIn: [], verified: true, evidence: "matched" });
    expect(item.provenance.sourceMeta.research).toEqual(out.provenance);
    expect(item.rights.attribution).toContain(`found on ${page}`);
    expect(item.rights.basis).toContain("research source: url");

    // A claim that contradicts the server's sighting is kept as the client's word, never as verified fact.
    const forged = await saveWebAsset(scope, { url: other, resultId: second.id, provenance: { source: "web", query: "forged", pageUrl: "https://elsewhere.example/", retrievedAt: found.retrievedAt! } });
    const forgedItem = forged.item as StashItem;
    expect(forged.provenance).toEqual({ source: "web", query: "forged", pageUrl: "https://elsewhere.example/", retrievedAt: found.retrievedAt, resultId: second.id, alsoFoundIn: [], verified: false, evidence: "unmatched" });
    expect(forgedItem.rights.attribution).not.toContain("found on");
    expect(forgedItem.rights.basis).toContain("unverified research source: web");
  });

  it("keeps an unmatched claim as unverified, cleaned provenance", async () => {
    const url = "https://claimed.example/a.png";
    routeFetch({ [url]: () => png(12) });
    const out = await saveWebAsset(scope, {
      url,
      resultId: researchResultId("https://claimed.example/other.png"),
      provenance: { source: "awwwards", query: "dark\u0000 grid", pageUrl: "https://www.awwwards.com/sites/x", alsoFoundIn: ["awwwards", "inspo"] },
    });
    expect(out.provenance).toMatchObject({ source: "awwwards", query: "dark grid", pageUrl: "https://www.awwwards.com/sites/x", alsoFoundIn: ["inspo"], verified: false, evidence: "unmatched" });
  });

  it("never verifies against another user's research", async () => {
    const url = "https://private.example/site", echoed = "https://private.example/echoed";
    mocks.searchInspo.mockReturnValue({ hits: [url, echoed].map((u, n) => ({ ...inspoHit(6 + n), pageUrl: u, liveUrl: u })) });
    routeFetch({ [url]: () => png(13), [echoed]: () => png(15) });
    const other: StoreScope = { workspaceId: scope.workspaceId, userId: `${scope.userId}-other` };
    const found = await researchWeb(other, { query: "private", sources: ["inspo"] });
    const of = (u: string) => found.results.find((r) => r.url === u)!;

    const out = await saveWebAsset(scope, { url, resultId: of(url).id });
    expect(out.provenance).toMatchObject({ resultId: of(url).id, source: null, verified: false, evidence: "insufficient" });
    // Their search echoed in full: this person holds no sighting of it and has dropped none.
    const copied = await saveWebAsset(scope, { url: echoed, resultId: of(echoed).id, provenance: JSON.parse(JSON.stringify(of(echoed).provenance)) });
    expect(copied.provenance).toMatchObject({ source: "inspo", query: "private", verified: false, evidence: "missing" });
  });

  it("refuses a malformed resultId or an unknown provenance source", async () => {
    const fetchFn = routeFetch({});
    await expect(saveWebAsset(scope, { url: "https://bad.example/x.png", resultId: "rr_nothex" })).rejects.toMatchObject({ status: 400 });
    await expect(saveWebAsset(scope, { url: "https://bad.example/x.png", provenance: { source: "pinterest" as never } }))
      .rejects.toMatchObject({ status: 400, extra: { reason: "unknown_source" } });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("saves 8 of 20 results and retries the failed subset without duplicate items or board saves", async () => {
    const store = getStore(scope);
    const board = store.createBoard({ title: "Research picks" });
    mocks.searchInspo.mockReturnValue({ hits: Array.from({ length: 12 }, (_, i) => inspoHit(i, "pick-inspo.example")) });
    mocks.searchWebReferences.mockResolvedValue({ results: Array.from({ length: 12 }, (_, i) => awwwardsHit(i, "pick-live.example")) });

    const found = await researchWeb(scope, { query: "portfolio", sources: ["inspo", "awwwards"], limit: 20 });
    expect(found.results).toHaveLength(20);
    expect(mocks.searchWebReferences).toHaveBeenCalledWith(expect.objectContaining({ limit: 12 }), scope);
    const picked = found.results.filter((r) => r.savable).slice(0, 8);
    expect(picked).toHaveLength(8);

    const failing = new Set(picked.slice(2, 5).map((r) => r.url));
    let down = true;
    routeFetch(Object.fromEntries(picked.map((r, i) => [r.url, () => (down && failing.has(r.url) ? new Response("busy", { status: 503 }) : png(100 + i))])));
    const save = (r: (typeof picked)[number]) => saveWebAsset(scope, { url: r.url, resultId: r.id, provenance: r.provenance, boardId: board.id });

    const first = await Promise.allSettled(picked.map(save));
    expect(first.filter((s) => s.status === "rejected")).toHaveLength(3);
    const firstIds = new Map(first.flatMap((s, i) => (s.status === "fulfilled" ? [[picked[i]!.url, (s.value.item as StashItem).id] as const] : [])));

    down = false;
    const retried = await Promise.all(picked.filter((r) => failing.has(r.url)).map(save));
    expect(retried.every((o) => !o.deduplicated && o.saveIds?.length === 1)).toBe(true);

    // A blanket retry of all 8 creates nothing new and adds no board saves.
    const again = await Promise.all(picked.map(save));
    expect(again.every((o) => o.deduplicated && o.saveIds?.length === 0)).toBe(true);
    for (const [url, id] of firstIds) expect((again[picked.findIndex((r) => r.url === url)]!.item as StashItem).id).toBe(id);

    const saved = store.listItems().filter((i) => picked.some((r) => r.url === i.provenance.sourceUrl));
    expect(saved).toHaveLength(8);
    expect(store.listSaves(board.id)).toHaveLength(8);
    for (const item of saved) {
      const r = picked.find((p) => p.url === item.provenance.sourceUrl)!;
      expect(item.provenance.sourceMeta.research).toMatchObject({ source: r.provenance.source, resultId: r.id, verified: true });
    }
  });

  it("serialises concurrent saves of one page so its preview is stored once", async () => {
    const page = "https://race.example/", og = "https://race.example/og.png";
    let inFlight = 0, most = 0;
    routeFetch({
      [page]: async () => {
        most = Math.max(most, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        return html("", `<title>Race</title><meta property="og:image" content="${og}">`);
      },
      [og]: async () => { await new Promise((r) => setTimeout(r, 5)); inFlight--; return png(200); },
    });
    const outs = await Promise.all([1, 2, 3].map(() => saveWebAsset(scope, { url: page })));
    expect(most).toBe(1); // one save of this URL at a time
    expect(outs.filter((o) => !o.deduplicated)).toHaveLength(1);
    expect(new Set(outs.map((o) => (o.item as StashItem).id)).size).toBe(1);
    expect(getStore(scope).listItems().filter((i) => i.provenance.sourceUrl === page)).toHaveLength(1);
  });

  it("marks a busy or unreachable remote host as retryable and a refused request as not", async () => {
    let answer: () => Response | Promise<Response> = () => new Response("busy", { status: 503 });
    routeFetch({ "https://flaky.example/a.png": () => answer() });
    await expect(saveWebAsset(scope, { url: "https://flaky.example/a.png" })).rejects.toMatchObject({ status: 502, code: null, extra: { retryable: true, remoteStatus: 503 } });
    answer = () => { throw new TypeError("fetch failed"); };
    await expect(saveWebAsset(scope, { url: "https://flaky.example/a.png" })).rejects.toMatchObject({ status: 502, extra: { retryable: true } });
    answer = () => new Response("gone", { status: 404 });
    await expect(saveWebAsset(scope, { url: "https://flaky.example/a.png" })).rejects.toMatchObject({ status: 502, extra: { retryable: false, remoteStatus: 404 } });

    answer = () => new Response("busy", { status: 429 });
    const res = await route.POST(jsonReq({ action: "save", url: "https://flaky.example/a.png" }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "remote host returned HTTP 429", code: null, retryable: true, remoteStatus: 429 });
    const refused = await route.POST(jsonReq({ action: "save", url: "https://flaky.example/a.png", boardId: "b_missing" }));
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ retryable: false });
  });
});

describe("review regressions (Studio review of 53a22ba)", () => {
  it("keeps each sighting of one URL and verifies the one a save refers to", async () => {
    const url = "https://seen-twice.example/site";
    routeFetch({ [url]: () => png(31) });
    mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(9), liveUrl: url }] });
    const viaAwwwards = await researchWeb(scope, { query: "first query", sources: ["awwwards"] });
    mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(9), pageUrl: url, liveUrl: url }] });
    const viaInspo = await researchWeb(scope, { query: "second query", sources: ["inspo"] });
    const first = viaAwwwards.results[0]!, second = viaInspo.results[0]!;
    expect(first.id).toBe(second.id);

    // Saving the first result keeps the first sighting: Awwwards, its page and its query.
    const saved = await saveWebAsset(scope, { url, resultId: first.id, provenance: first.provenance });
    expect(saved.provenance).toMatchObject({
      source: "awwwards", query: "first query", pageUrl: "https://www.awwwards.com/sites/site-9", retrievedAt: first.provenance.retrievedAt, verified: true, evidence: "matched",
    });
  });

  it("honors an explicit source with a text query and a url, and keeps URL-only legacy web inspection", async () => {
    const ddg = (q: string) => `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
    const fetchFn = routeFetch({
      [ddg("grids")]: () => Response.json({ Heading: "Grids", AbstractURL: "https://web.example/grids", AbstractText: "About grids" }),
      "https://mixed.example/page": () => html("", "<title>Mixed page</title>"),
    });
    const pageCalls = () => fetchFn.mock.calls.filter(([u]) => String(u) === "https://mixed.example/page").length;

    for (const alias of ["search", "images", "web"]) {
      const out = await researchWeb(scope, { query: "grids", url: "https://mixed.example/page", sources: [alias], limit: 1 });
      expect(out.results.map((r) => [r.source, r.url])).toEqual([["web", "https://web.example/grids"]]);
      expect(out.sources?.searched).toEqual(["web"]);
      expect(out.warnings).toContain('url not inspected: source "url" was not chosen');
    }
    expect(pageCalls()).toBe(0);

    for (const alias of ["page", "fetch", "url"]) {
      const out = await researchWeb(scope, { query: "grids", url: "https://mixed.example/page", sources: [alias], limit: 1 });
      expect(out.results.map((r) => r.source)).toEqual(["url"]);
      expect(out.sources).toMatchObject({ searched: ["url"], skipped: [] });
    }
    expect(mocks.searchInspo).not.toHaveBeenCalled();
    expect(mocks.searchWebReferences).not.toHaveBeenCalled();
    expect(fetchFn.mock.calls.filter(([u]) => String(u).startsWith("https://api.duckduckgo.com/")).length).toBe(3);

    // Mode "fetch" with a text query and a url still honors the choice: without "url" it is refused before any fetch.
    const calls = fetchFn.mock.calls.length, pagesBefore = pageCalls();
    for (const alias of ["web", "search", "images"]) {
      await expect(researchWeb(scope, { query: "grids", url: "https://mixed.example/page", mode: "fetch", sources: [alias] }))
        .rejects.toMatchObject({ status: 400, extra: { reason: "source_conflict" } });
    }
    expect(fetchFn.mock.calls.length).toBe(calls);
    const chosenUrl = await researchWeb(scope, { query: "grids", url: "https://mixed.example/page", mode: "fetch", sources: ["url"] });
    expect(chosenUrl.sources).toMatchObject({ searched: ["url"] });
    expect(pageCalls()).toBe(pagesBefore + 1);

    // URL-only requests keep the legacy "web" inspection, in any mode and when the url comes as the query.
    for (const request of [
      { url: "https://mixed.example/page", sources: ["web"] },
      { url: "https://mixed.example/page", mode: "fetch" as const, sources: ["search"] },
      { query: "https://mixed.example/page", sources: ["web"] },
    ]) {
      const out = await researchWeb(scope, request);
      expect(out.sources?.searched).toEqual(["url"]);
      expect(out.results[0]?.source).toBe("url");
    }
    expect(pageCalls()).toBe(pagesBefore + 4);
    expect(mocks.searchInspo).not.toHaveBeenCalled();
    expect(mocks.searchWebReferences).not.toHaveBeenCalled();
  });

  it("uses one URL identity for ids, de-duplication, ranking and alsoFoundIn", async () => {
    expect(researchResultId("https://BARE.example")).toBe(researchResultId("https://bare.example/"));
    expect(researchResultId("https://bare.example/#top")).toBe(researchResultId("https://bare.example/"));
    expect(researchResultId("https://case.example/Work")).not.toBe(researchResultId("https://case.example/work"));
    routeFetch({});
    mocks.searchWebReferences.mockResolvedValue({ results: [
      { ...awwwardsHit(20), liveUrl: "https://BARE.example" },
      { ...awwwardsHit(21), liveUrl: "https://case.example/Work" },
    ] });
    mocks.searchInspo.mockReturnValue({ hits: [
      { ...inspoHit(20), pageUrl: "https://bare.example/", liveUrl: "https://bare.example/" },
      { ...inspoHit(21), pageUrl: "https://case.example/work", liveUrl: "https://case.example/work" },
    ] });
    const out = await researchWeb(scope, { query: "identity", sources: ["awwwards", "inspo"], limit: 10 });
    expect(out.results.map((r) => r.url).sort()).toEqual(["https://bare.example/", "https://case.example/Work", "https://case.example/work"]);
    expect(new Set(out.results.map((r) => r.id)).size).toBe(3);
    const bare = out.results.find((r) => r.url === "https://bare.example/")!;
    expect(bare.id).toBe(researchResultId("https://bare.example"));
    expect(bare.provenance.source).toBe("awwwards");
    expect(bare.provenance.alsoFoundIn).toEqual(["inspo"]);
    expect(out.results.find((r) => r.url === "https://case.example/Work")!.provenance.alsoFoundIn).toEqual([]);
  });

  it("never hands one link's item or provenance to another URL with identical HTML or preview image", async () => {
    const same = () => html("<p>Coming soon</p>", "<title>Coming soon</title>");
    const ogShared = (title: string) => () => html("", `<title>${title}</title><meta property="og:image" content="https://cdn.parked.example/og.png">`);
    routeFetch({
      "https://parked-a.example/": same, "https://parked-b.example/": same,
      "https://studio-a.example/": ogShared("Studio A"), "https://studio-b.example/": ogShared("Studio B"),
      "https://cdn.parked.example/og.png": () => png(40),
      "https://img-a.example/x.png": () => png(41), "https://img-b.example/x.png": () => png(41),
    });

    const a = await saveWebAsset(scope, { url: "https://parked-a.example/", provenance: { source: "web", query: "a" } });
    const b = await saveWebAsset(scope, { url: "https://parked-b.example/", provenance: { source: "web", query: "b" } });
    expect(b.deduplicated).toBe(false);
    expect((b.item as StashItem).id).not.toBe((a.item as StashItem).id);
    expect(b.provenance).toMatchObject({ query: "b" });

    // The shared preview image saved on its own first: a page that uses it is still its own item.
    const og = await saveWebAsset(scope, { url: "https://cdn.parked.example/og.png" });
    expect((og.item as StashItem).kind).toBe("image");
    const sa = await saveWebAsset(scope, { url: "https://studio-a.example/" });
    const sb = await saveWebAsset(scope, { url: "https://studio-b.example/" });
    expect(sa.deduplicated).toBe(false);
    expect((sa.item as StashItem).kind).toBe("site-template");
    expect(sb.deduplicated).toBe(false);
    expect((sb.item as StashItem).title).toBe("Studio B");

    // Identical image bytes at another URL are a real duplicate, and the response says how it matched.
    const ia = await saveWebAsset(scope, { url: "https://img-a.example/x.png" });
    const ib = await saveWebAsset(scope, { url: "https://img-b.example/x.png", provenance: { source: "web", query: "other" } });
    expect(ib).toMatchObject({ deduplicated: true, matchedBy: "content" });
    expect((ib.item as StashItem).id).toBe((ia.item as StashItem).id);
    expect(ib.provenance).toBeNull(); // the existing item's own provenance, not this request's claim
    expect(await saveWebAsset(scope, { url: "https://parked-a.example" })).toMatchObject({ deduplicated: true, matchedBy: "url" });
  });

  it("matches a research save's requested URL after its redirect moves, and reads that URL only from research saves (Astra review of 9ae94d5)", async () => {
    let hops = 0;
    const page = () => html("<p>Moved</p>", "<title>Moved</title>");
    routeFetch({
      "https://hop.example/r": () => new Response(null, { status: 302, headers: { location: `/landing?n=${++hops}` } }),
      "https://hop.example/landing?n=1": page, "https://hop.example/landing?n=2": page,
      "https://claimed.example/page": () => new Response(null, { status: 302, headers: { location: "/landing" } }),
      "https://claimed.example/landing": page,
      "https://import.example/item": () => new Response(null, { status: 302, headers: { location: "/moved" } }),
      "https://import.example/moved": page,
    });
    const first = await saveWebAsset(scope, { url: "https://hop.example/r" });
    expect(first).toMatchObject({ deduplicated: false });
    expect((first.item as StashItem).provenance).toMatchObject({ source: "web-research", sourceUrl: "https://hop.example/landing?n=1", sourceMeta: { originalUrl: "https://hop.example/r" } });
    const again = await saveWebAsset(scope, { url: "https://hop.example/r" });
    expect(hops).toBe(2);
    expect(again).toMatchObject({ deduplicated: true, matchedBy: "url" });
    expect((again.item as StashItem).id).toBe((first.item as StashItem).id);

    // An item from elsewhere whose metadata happens to name a URL (even in the same keys) is not a research save of it.
    const elsewhere = getStore(scope).putItem(buildUserItem(CreateItemInputSchema.parse({
      kind: "link", title: "Imported elsewhere", tags: [], payload: { url: "https://import.example/item", description: null },
    }), { origin: { source: "import", sourceUrl: "https://import.example/item", rights: (first.item as StashItem).rights, sourceMeta: { originalUrl: "https://claimed.example/page", finalUrl: "https://import.example/item" } } }));
    const claimed = await saveWebAsset(scope, { url: "https://claimed.example/page" });
    expect(claimed.deduplicated).toBe(false);
    expect((claimed.item as StashItem).id).not.toBe(elsewhere.id);
    // Any item stored under the URL a save asks for still matches it, as before, wherever that URL now redirects.
    expect(await saveWebAsset(scope, { url: "https://import.example/item" })).toMatchObject({ deduplicated: true, matchedBy: "url", item: { id: elsewhere.id } });
    // Nor is a research item saved before the final URL was recorded: it keeps matching by its final URL only.
    const legacy = getStore(scope).putItem(buildUserItem(CreateItemInputSchema.parse({
      kind: "link", title: "Older research save", tags: [], payload: { url: "https://legacy.example/landing", description: null },
    }), { origin: { source: "web-research", sourceUrl: "https://legacy.example/landing", rights: (first.item as StashItem).rights, sourceMeta: { originalUrl: "https://legacy.example/start" } } }));
    routeFetch({ "https://legacy.example/start": () => new Response(null, { status: 302, headers: { location: "/moved" } }), "https://legacy.example/moved": page });
    const fresh = await saveWebAsset(scope, { url: "https://legacy.example/start" });
    expect(fresh.deduplicated).toBe(false);
    expect((fresh.item as StashItem).id).not.toBe(legacy.id);
  });

  it("prefers an item stored under the save's final URL to one matched by the URL it was requested with", async () => {
    const listOrder = () => getStore(scope).listItems().map((i) => i.id);
    let hop = 0;
    const page = (title: string) => () => html("", `<title>${title}</title>`);
    routeFetch({
      "https://brand.example/us/": page("US"), "https://brand.example/en/": page("EN"),
      "https://brand.example/": () => new Response(null, { status: 302, headers: { location: ++hop === 1 ? "/en/" : "/us/" } }),
    });
    // The /en/ item is made a second later, so it is the newer one whatever the library's order of equal times.
    vi.useFakeTimers({ toFake: ["Date"] });
    let us!: Awaited<ReturnType<typeof saveWebAsset>>, en!: Awaited<ReturnType<typeof saveWebAsset>>;
    try {
      vi.setSystemTime(Date.now() + 300_000);
      us = await saveWebAsset(scope, { url: "https://brand.example/us/" });
      vi.setSystemTime(Date.now() + 1_000);
      en = await saveWebAsset(scope, { url: "https://brand.example/" });
    } finally {
      vi.useRealTimers();
    }
    expect(listOrder().indexOf((en.item as StashItem).id)).toBeLessThan(listOrder().indexOf((us.item as StashItem).id));
    expect((en.item as StashItem).provenance.sourceUrl).toBe("https://brand.example/en/");
    expect((en.item as StashItem).id).not.toBe((us.item as StashItem).id);
    // Now the redirect lands on /us/: the item stored under /us/ is the match, though the newer /en/ item was requested
    // with the same URL.
    const again = await saveWebAsset(scope, { url: "https://brand.example/" });
    expect(hop).toBe(2);
    expect(again).toMatchObject({ deduplicated: true, matchedBy: "url" });
    expect((again.item as StashItem).id).toBe((us.item as StashItem).id);
  });

  it("tells images apart by their bytes when a requested URL redirects to a new image each time", async () => {
    let hop = 0;
    routeFetch({
      "https://pics.example/latest": () => new Response(null, { status: 302, headers: { location: `/img/${++hop}.png` } }),
      "https://pics.example/img/1.png": () => png(250), "https://pics.example/img/2.png": () => png(251), "https://pics.example/img/3.png": () => png(250),
      "https://pics.example/img/4.png": () => png(252), "https://pics.example/img/5.png": () => png(253),
    });
    const a = await saveWebAsset(scope, { url: "https://pics.example/latest" });
    const b = await saveWebAsset(scope, { url: "https://pics.example/latest" });
    expect((a.item as StashItem).kind).toBe("image");
    expect(b.deduplicated).toBe(false);
    expect((b.item as StashItem).id).not.toBe((a.item as StashItem).id);
    // The first image again, from a third final URL: the same bytes are the same item.
    const c = await saveWebAsset(scope, { url: "https://pics.example/latest" });
    expect(c).toMatchObject({ deduplicated: true, matchedBy: "content" });
    expect((c.item as StashItem).id).toBe((a.item as StashItem).id);
    // Saved as a link, the same requested URL is not answered by one of its images.
    const asLink = await saveWebAsset(scope, { url: "https://pics.example/latest", kind: "link" });
    expect(asLink.deduplicated).toBe(false);
    expect((asLink.item as StashItem).kind).toBe("link");
    // Nor is a new image answered by that link: media go by their bytes.
    const d = await saveWebAsset(scope, { url: "https://pics.example/latest" });
    expect(hop).toBe(5);
    expect(d.deduplicated).toBe(false);
    expect((d.item as StashItem).kind).toBe("image");
  });

  it("does not answer a requested URL that now serves its own page with the item its earlier redirect landed on", async () => {
    let gated = true;
    routeFetch({
      "https://gate.example/a": () => (gated ? new Response(null, { status: 302, headers: { location: "/login" } }) : html("<p>The article</p>", "<title>Article</title>")),
      "https://gate.example/login": () => html("<p>Sign in</p>", "<title>Sign in</title>"),
    });
    const login = await saveWebAsset(scope, { url: "https://gate.example/a" });
    expect((login.item as StashItem).provenance.sourceUrl).toBe("https://gate.example/login");
    // The page opens now: saving it is the page itself, not the sign-in landing saved before.
    gated = false;
    const page = await saveWebAsset(scope, { url: "https://gate.example/a" });
    expect(page.deduplicated).toBe(false);
    expect((page.item as StashItem).provenance.sourceUrl).toBe("https://gate.example/a");
    expect((page.item as StashItem).id).not.toBe((login.item as StashItem).id);
    // From then on the page is found under its own URL.
    expect(await saveWebAsset(scope, { url: "https://gate.example/a" })).toMatchObject({ deduplicated: true, matchedBy: "url", item: { id: (page.item as StashItem).id } });

    // Likewise when another URL now redirects to the page: the earlier landing does not answer for the page.
    routeFetch({
      "https://gate.example/b": () => (gated ? new Response(null, { status: 302, headers: { location: "/login-b" } }) : html("<p>Another article</p>", "<title>Another</title>")),
      "https://gate.example/login-b": () => html("<p>Sign in</p>", "<title>Sign in</title>"),
      "https://gate.example/short-b": () => new Response(null, { status: 302, headers: { location: "/b" } }),
    });
    gated = true;
    const loginB = await saveWebAsset(scope, { url: "https://gate.example/b" });
    gated = false;
    const viaShort = await saveWebAsset(scope, { url: "https://gate.example/short-b" });
    expect(viaShort.deduplicated).toBe(false);
    expect((viaShort.item as StashItem).provenance.sourceUrl).toBe("https://gate.example/b");
    expect((viaShort.item as StashItem).id).not.toBe((loginB.item as StashItem).id);
  });

  it("reports which failed sources may be retried", async () => {
    const ddg = `https://api.duckduckgo.com/?q=retry&format=json&no_html=1&skip_disambig=1`;
    routeFetch({ [ddg]: () => new Response("busy", { status: 503 }), "https://gone.example/page": () => new Response("gone", { status: 404 }) });
    mocks.searchWebReferences.mockRejectedValue(Object.assign(new Error("Awwwards refused the search (HTTP 429); try again later"), { status: 503 }));
    mocks.searchComponents.mockResolvedValue({ mode: "links", query: "retry", reason: "unavailable", home: "https://21st.dev/" });
    const out = await researchWeb(scope, { query: "retry", url: "https://gone.example/page", sources: ["url", "web", "awwwards", "21st"] });
    const failed = Object.fromEntries((out.sources?.failed ?? []).map((f) => [f.source, f.retryable]));
    expect(failed).toEqual({ url: false, web: true, awwwards: true, "21st": true });
  });
});

describe("re-review regressions (Studio re-review of 5b193d9)", () => {
  // A UI or agent client echoes a result's provenance as it received it, through JSON.
  const echo = (r: { provenance: unknown }) => JSON.parse(JSON.stringify(r.provenance));
  const fakeClock = (start: number) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
  };

  it("keeps a shown Awwwards result through repeated Inspo searches, and never verifies by id alone", async () => {
    // The re-review's case: a URL seen on Awwwards, then many times on Inspo for another query.
    const urls = ["a", "b", "c", "d"].map((k) => `https://repeated.example/${k}`);
    const [a, b, c, d] = urls as [string, string, string, string];
    routeFetch(Object.fromEntries(urls.map((u, i) => [u, () => png(150 + i)])));
    const t0 = Date.now() + 30_000;
    fakeClock(t0);
    try {
      mocks.searchWebReferences.mockResolvedValue({ results: urls.map((u, i) => ({ ...awwwardsHit(160 + i), liveUrl: u })) });
      const first = await researchWeb(scope, { query: "first query", sources: ["awwwards"] });
      mocks.searchInspo.mockReturnValue({ hits: urls.map((u, i) => ({ ...inspoHit(160 + i), pageUrl: u, liveUrl: u })) });
      const inspo: Awaited<ReturnType<typeof researchWeb>>[] = [];
      for (let i = 1; i <= 20; i++) {
        vi.setSystemTime(t0 + i * 1000);
        inspo.push(await researchWeb(scope, { query: "other query", sources: ["inspo"] }));
      }
      const of = (out: typeof first, url: string) => out.results.find((r) => r.url === url)!;

      // By id alone the save names a URL, not a search: never verified, whatever is held.
      const idOnly = await saveWebAsset(scope, { url: a, resultId: of(first, a).id });
      expect(idOnly.provenance).toMatchObject({ source: null, query: null, resultId: of(first, a).id, verified: false, evidence: "insufficient" });
      // Repeating a search costs a time, not the earlier result's place: the Awwwards result still verifies as itself.
      expect((await saveWebAsset(scope, { url: b, resultId: of(first, b).id, provenance: echo(of(first, b)) })).provenance)
        .toMatchObject({ source: "awwwards", query: "first query", retrievedAt: first.retrievedAt, verified: true, evidence: "matched" });
      // Only the last 16 times of one search are kept: the first Inspo time is gone, the latest is held.
      expect((await saveWebAsset(scope, { url: c, resultId: of(inspo[0]!, c).id, provenance: echo(of(inspo[0]!, c)) })).provenance)
        .toMatchObject({ source: "inspo", retrievedAt: inspo[0]!.retrievedAt, verified: false, evidence: "expired" });
      expect((await saveWebAsset(scope, { url: d, resultId: of(inspo[19]!, d).id, provenance: echo(of(inspo[19]!, d)) })).provenance)
        .toMatchObject({ source: "inspo", query: "other query", retrievedAt: inspo[19]!.retrievedAt, verified: true, evidence: "matched" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never verifies an evicted Awwwards sighting as the later Inspo ones, by id or by claim", async () => {
    const urls = ["a", "b", "c", "d", "e"].map((k) => `https://evicted.example/${k}`);
    const [a, b, c, d, e] = urls as [string, string, string, string, string];
    routeFetch(Object.fromEntries(urls.map((u, i) => [u, () => png(50 + i)])));
    const t0 = Date.now() + 60_000;
    fakeClock(t0);
    try {
      mocks.searchWebReferences.mockResolvedValue({ results: urls.map((u, i) => ({ ...awwwardsHit(60 + i), liveUrl: u })) });
      const first = await researchWeb(scope, { query: "first query", sources: ["awwwards"] });
      mocks.searchInspo.mockReturnValue({ hits: urls.map((u, i) => ({ ...inspoHit(60 + i), pageUrl: u, liveUrl: u })) });
      let latest = first;
      // Eight other Inspo searches: with the Awwwards one that is nine kinds of sighting, one past the 8 kept.
      for (let i = 1; i <= 8; i++) {
        vi.setSystemTime(t0 + i * 1000);
        latest = await researchWeb(scope, { query: `other query ${i}`, sources: ["inspo"] });
      }
      const of = (out: typeof first, url: string) => out.results.find((r) => r.url === url)!;

      // By id alone: the id names the URL, and the only sightings left are Inspo's.
      const idOnly = await saveWebAsset(scope, { url: a, resultId: of(first, a).id });
      expect(idOnly.provenance).toMatchObject({ source: null, query: null, resultId: of(first, a).id, verified: false, evidence: "insufficient" });
      // The original result, echoed in full or in part: its sighting was evicted, so it is expired, never re-attributed.
      const full = await saveWebAsset(scope, { url: b, resultId: of(first, b).id, provenance: echo(of(first, b)) });
      expect(full.provenance).toMatchObject({ source: "awwwards", query: "first query", retrievedAt: first.retrievedAt, verified: false, evidence: "expired" });
      expect((full.item as StashItem).rights.attribution).not.toContain("found on");
      const partial = await saveWebAsset(scope, { url: c, provenance: { source: "awwwards", retrievedAt: first.retrievedAt! } });
      expect(partial.provenance).toMatchObject({ source: "awwwards", verified: false, evidence: "expired" });
      for (const out of [idOnly, full, partial]) expect(out.deduplicated).toBeFalsy();

      // What is still held verifies in full. In part it fits, but stays the client's unverified claim, with nothing filled in.
      expect((await saveWebAsset(scope, { url: d, resultId: of(latest, d).id, provenance: echo(of(latest, d)) })).provenance)
        .toMatchObject({ source: "inspo", query: "other query 8", retrievedAt: latest.retrievedAt, verified: true, evidence: "matched" });
      expect((await saveWebAsset(scope, { url: e, provenance: { source: "inspo", retrievedAt: latest.retrievedAt! } })).provenance)
        .toEqual({ source: "inspo", query: null, pageUrl: null, retrievedAt: latest.retrievedAt, resultId: null, alsoFoundIn: [], verified: false, evidence: "insufficient" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never verifies an expired sighting as a later one, and needs retrievedAt to verify at all", async () => {
    const urls = ["g", "h", "i", "j", "k"].map((k) => `https://expired.example/${k}`);
    const [g, h, i, j, k] = urls as [string, string, string, string, string];
    routeFetch(Object.fromEntries(urls.map((u, n) => [u, () => png(70 + n)])));
    const t0 = Date.now() + 120_000;
    fakeClock(t0);
    try {
      mocks.searchWebReferences.mockResolvedValue({ results: urls.map((u, n) => ({ ...awwwardsHit(70 + n), liveUrl: u })) });
      const first = await researchWeb(scope, { query: "first query", sources: ["awwwards"] });
      vi.setSystemTime(t0 + 5 * 60 * 60 * 1000);
      mocks.searchInspo.mockReturnValue({ hits: urls.map((u, n) => ({ ...inspoHit(70 + n), pageUrl: u, liveUrl: u })) });
      const later = await researchWeb(scope, { query: "later query", sources: ["inspo"] });
      vi.setSystemTime(t0 + 6 * 60 * 60 * 1000 + 1);
      const of = (out: typeof first, url: string) => out.results.find((r) => r.url === url)!;

      expect((await saveWebAsset(scope, { url: g, resultId: of(first, g).id })).provenance).toMatchObject({ source: null, verified: false, evidence: "insufficient" });
      expect((await saveWebAsset(scope, { url: h, resultId: of(first, h).id, provenance: echo(of(first, h)) })).provenance)
        .toMatchObject({ source: "awwwards", query: "first query", verified: false, evidence: "expired" });
      expect((await saveWebAsset(scope, { url: i, resultId: of(later, i).id, provenance: echo(of(later, i)) })).provenance)
        .toMatchObject({ source: "inspo", query: "later query", verified: true, evidence: "matched" });
      // Without retrievedAt a claim cannot name a search: it fits the held Inspo sighting but is not verified by it.
      expect((await saveWebAsset(scope, { url: j, provenance: { source: "inspo", query: "later query", pageUrl: null, alsoFoundIn: [] } })).provenance)
        .toMatchObject({ source: "inspo", query: "later query", retrievedAt: null, verified: false, evidence: "insufficient" });
      expect((await saveWebAsset(scope, { url: k, provenance: { source: "awwwards", query: "first query" } })).provenance)
        .toMatchObject({ source: "awwwards", verified: false, evidence: "insufficient" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches alsoFoundIn as a set and keeps same-millisecond sightings apart when a claim leaves it out", async () => {
    fakeClock(Date.now() + 180_000);
    try {
      let seed = 0;
      /** Awwwards+Inspo then Awwwards alone (or the reverse), same query, same millisecond. */
      const pair = async (url: string, reverse = false) => {
        mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(90), liveUrl: url }] });
        mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(90), pageUrl: url, liveUrl: url }] });
        const run = (sources: string[]) => researchWeb(scope, { query: "same query", sources }).then((o) => o.results[0]!);
        const [both, alone] = reverse
          ? await run(["awwwards"]).then(async (x) => [await run(["awwwards", "inspo"]), x] as const)
          : await run(["awwwards", "inspo"]).then(async (x) => [x, await run(["awwwards"])] as const);
        expect([both.provenance.retrievedAt, both.provenance.source, both.provenance.alsoFoundIn, alone.provenance.alsoFoundIn])
          .toEqual([alone.provenance.retrievedAt, "awwwards", ["inspo"], []]);
        return { both: echo(both), alone: echo(alone) };
      };
      const save = async (url: string, provenance: ResearchSaveProvenance) => {
        routeFetch({ [url]: () => png(200 + seed++) });
        const out = await saveWebAsset(scope, { url, provenance });
        expect(out.deduplicated).toBeFalsy();
        return out.provenance;
      };
      const u = (n: number) => `https://same-ms.example/${n}`;

      expect(await save(u(1), (await pair(u(1))).both)).toMatchObject({ alsoFoundIn: ["inspo"], verified: true, evidence: "matched" });
      expect(await save(u(2), (await pair(u(2))).alone)).toMatchObject({ alsoFoundIn: [], verified: true, evidence: "matched" });
      const { alsoFoundIn: _omitted, ...withoutOthers } = (await pair(u(3))).both;
      expect(await save(u(3), withoutOthers)).toMatchObject({ verified: false, evidence: "ambiguous" });
      expect(await save(u(4), { ...(await pair(u(4))).both, alsoFoundIn: ["inspo", "awwwards", "inspo"] })).toMatchObject({ alsoFoundIn: ["inspo"], verified: true, evidence: "matched" });
      expect(await save(u(5), { ...(await pair(u(5))).both, alsoFoundIn: ["web"] })).toMatchObject({ verified: false, evidence: "unmatched" });
      const { retrievedAt: _time, ...timeless } = (await pair(u(6))).both;
      expect(await save(u(6), timeless)).toMatchObject({ alsoFoundIn: ["inspo"], verified: false, evidence: "insufficient" });
      // The searches in the other order give the same answers.
      const reversed = await pair(u(7), true);
      expect(await save(u(7), reversed.both)).toMatchObject({ alsoFoundIn: ["inspo"], verified: true, evidence: "matched" });
      const { alsoFoundIn: _gone, ...reversedWithout } = (await pair(u(8), true)).alone;
      expect(await save(u(8), reversedWithout)).toMatchObject({ verified: false, evidence: "ambiguous" });

      // The same search twice in one millisecond is one sighting, not two.
      const twice = u(10);
      mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(92), pageUrl: twice, liveUrl: twice }] });
      const once = (await researchWeb(scope, { query: "twice query", sources: ["inspo"] })).results[0]!;
      await researchWeb(scope, { query: "twice query", sources: ["inspo"] });
      expect(await save(twice, echo(once))).toMatchObject({ verified: true, evidence: "matched" });

      // Two other sources, claimed in the other order.
      const three = u(9), ddg = `https://api.duckduckgo.com/?q=${encodeURIComponent("three query")}&format=json&no_html=1&skip_disambig=1`;
      routeFetch({ [ddg]: () => Response.json({ Heading: "Three", AbstractURL: three, AbstractText: "Three sources" }) });
      mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(91), liveUrl: three }] });
      mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(91), pageUrl: three, liveUrl: three }] });
      const all = (await researchWeb(scope, { query: "three query", sources: ["web", "inspo", "awwwards"] })).results[0]!;
      await researchWeb(scope, { query: "three query", sources: ["web"] });
      expect([all.provenance.source, all.provenance.alsoFoundIn]).toEqual(["web", ["inspo", "awwwards"]]);
      const saved = await save(three, { ...echo(all), alsoFoundIn: ["awwwards", "inspo"] });
      expect(saved).toMatchObject({ source: "web", verified: true, evidence: "matched" });
      expect([...saved!.alsoFoundIn].sort()).toEqual(["awwwards", "inspo"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("verifies only a full echo; a partial claim is labelled but never verified or filled in (Astra review of dabe82a)", async () => {
    const urls = Array.from({ length: 13 }, (_, n) => `https://partial.example/${n}`);
    routeFetch(Object.fromEntries(urls.map((u, n) => [u, () => png(230 + n)])));
    const t0 = Date.now() + 200_000;
    fakeClock(t0);
    try {
      mocks.searchWebReferences.mockResolvedValue({ results: urls.map((u, n) => ({ ...awwwardsHit(230 + n), liveUrl: u })) });
      const found = await researchWeb(scope, { query: "contract query", sources: ["awwwards"], limit: 25 });
      // The same URL from a second Awwwards search in the same millisecond, for another query.
      const twin = urls[9]!;
      mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(239), liveUrl: twin }] });
      await researchWeb(scope, { query: "twin query", sources: ["awwwards"] });
      const at = found.retrievedAt!;
      const of = (u: string) => found.results.find((r) => r.url === u)!;
      const saved = async (n: number, provenance: ResearchSaveProvenance) => {
        const out = await saveWebAsset(scope, { url: urls[n]!, provenance });
        expect(out.deduplicated).toBeFalsy();
        return out;
      };

      // A full echo verifies, and the record is exactly the echo.
      const full = await saved(0, echo(of(urls[0]!)));
      expect(full.provenance).toEqual({ ...echo(of(urls[0]!)), resultId: of(urls[0]!).id, verified: true, evidence: "matched" });
      expect((full.item as StashItem).rights.attribution).toContain("found on");

      // Each partial claim fits the one held search, yet stays the client's own claim: unverified, nothing filled in.
      const page = of(urls[1]!).provenance.pageUrl;
      const partials: [number, ResearchSaveProvenance, Record<string, unknown>][] = [
        [1, { source: "awwwards", retrievedAt: at }, { query: null, pageUrl: null, alsoFoundIn: [] }],
        [2, { source: "awwwards", query: "contract query", retrievedAt: at }, { query: "contract query", pageUrl: null }],
        [3, { source: "awwwards", query: "contract query", pageUrl: of(urls[3]!).provenance.pageUrl, retrievedAt: at }, { query: "contract query" }],
        [4, { source: "awwwards", retrievedAt: at, alsoFoundIn: [] }, { query: null, pageUrl: null }],
        [5, { source: "awwwards", pageUrl: of(urls[5]!).provenance.pageUrl, retrievedAt: at, alsoFoundIn: [] }, { query: null, pageUrl: of(urls[5]!).provenance.pageUrl }],
        [12, { source: "awwwards", query: "contract query", retrievedAt: at, alsoFoundIn: [] }, { query: "contract query", pageUrl: null }],
      ];
      expect(page).not.toBeNull();
      for (const [n, claim, fields] of partials) {
        const out = await saved(n, claim);
        expect(out.provenance).toMatchObject({ source: "awwwards", retrievedAt: at, ...fields, verified: false, evidence: "insufficient" });
        expect((out.item as StashItem).rights.attribution).not.toContain("found on");
        expect((out.item as StashItem).rights.basis).toContain("unverified research source: awwwards");
      }
      // A partial claim that contradicts what is held is unmatched; one that fits two searches is ambiguous.
      expect((await saved(6, { source: "inspo", retrievedAt: at })).provenance).toMatchObject({ verified: false, evidence: "unmatched" });
      expect((await saved(7, { source: "awwwards", retrievedAt: new Date(t0 + 1).toISOString() })).provenance).toMatchObject({ verified: false, evidence: "unmatched" });
      // A null query is a given value, so it contradicts the held "contract query" rather than leaving it out.
      expect((await saved(11, { source: "awwwards", query: null, retrievedAt: at })).provenance).toMatchObject({ query: null, verified: false, evidence: "unmatched" });
      expect((await saved(9, { source: "awwwards", retrievedAt: at })).provenance).toMatchObject({ verified: false, evidence: "ambiguous" });
      // The full echo of either twin still verifies as itself.
      expect((await saved(8, echo(of(urls[8]!)))).provenance).toMatchObject({ query: "contract query", verified: true, evidence: "matched" });

      // Past the age bound a partial claim names lost evidence: expired. A later search keeps the result itself held,
      // so only its first sighting is lost (dropping the whole result would move this person's horizon past the real
      // clock the next tests run on).
      vi.setSystemTime(t0 + 5 * 60 * 60 * 1000);
      mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(240), liveUrl: urls[10]! }] });
      await researchWeb(scope, { query: "later query", sources: ["awwwards"] });
      vi.setSystemTime(t0 + 6 * 60 * 60 * 1000 + 1);
      expect((await saved(10, { source: "awwwards", retrievedAt: at })).provenance).toMatchObject({ verified: false, evidence: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("matches query and page after normalising them, and refuses a claim that differs in either", async () => {
    const urls = [1, 2, 3, 4].map((n) => `https://fields.example/${n}`);
    routeFetch(Object.fromEntries(urls.map((u, n) => [u, () => png(500 + n)])));
    mocks.searchWebReferences.mockResolvedValue({ results: urls.map((u, n) => ({ ...awwwardsHit(110 + n), liveUrl: u })) });
    const found = await researchWeb(scope, { query: "field query", sources: ["awwwards"] });
    const of = (url: string) => echo(found.results.find((r) => r.url === url)!);
    const [f1, f2, f3, f4] = urls as [string, string, string, string];

    expect((await saveWebAsset(scope, { url: f1, provenance: { ...of(f1), query: "field\u0000 query" } })).provenance).toMatchObject({ query: "field query", verified: true, evidence: "matched" });
    const page = of(f2).pageUrl as string;
    expect((await saveWebAsset(scope, { url: f2, provenance: { ...of(f2), pageUrl: `${page.replace("www.awwwards.com", "WWW.AWWWARDS.COM")}#credits` } })).provenance)
      .toMatchObject({ pageUrl: page, verified: true, evidence: "matched" });
    expect((await saveWebAsset(scope, { url: f3, provenance: { ...of(f3), query: "another query" } })).provenance).toMatchObject({ query: "another query", verified: false, evidence: "unmatched" });
    expect((await saveWebAsset(scope, { url: f4, provenance: { ...of(f4), pageUrl: "https://www.awwwards.com/sites/elsewhere" } })).provenance)
      .toMatchObject({ pageUrl: "https://www.awwwards.com/sites/elsewhere", verified: false, evidence: "unmatched" });
  });

  it("keeps a partial claim ambiguous when a sighting of the same instant was dropped", async () => {
    const t0 = Date.now() + 240_000;
    fakeClock(t0);
    try {
      const urls = [1, 2, 3].map((n) => `https://dropped-twin.example/${n}`);
      const twins = new Map<string, { both: ResearchSaveProvenance; alone: ResearchSaveProvenance }>();
      for (const url of urls) {
        mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(95), liveUrl: url }] });
        mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(95), pageUrl: url, liveUrl: url }] });
        const both = (await researchWeb(scope, { query: "twin query", sources: ["awwwards", "inspo"] })).results[0]!;
        const alone = (await researchWeb(scope, { query: "twin query", sources: ["awwwards"] })).results[0]!;
        twins.set(url, { both: echo(both), alone: echo(alone) });
      }
      // Seven later searches, each its own kind of sighting, push the first of the twins (Awwwards+Inspo) out of the 8
      // kept per result.
      mocks.searchInspo.mockReturnValue({ hits: urls.map((url, n) => ({ ...inspoHit(96 + n), pageUrl: url, liveUrl: url })) });
      for (let n = 1; n <= 7; n++) {
        vi.setSystemTime(t0 + n * 1000);
        await researchWeb(scope, { query: `filler ${n}`, sources: ["inspo"] });
      }
      routeFetch(Object.fromEntries(urls.map((url, n) => [url, () => png(300 + n)])));
      const [x1, x2, x3] = urls as [string, string, string];
      const { alsoFoundIn: _left, ...partial } = twins.get(x1)!.alone;
      expect((await saveWebAsset(scope, { url: x1, provenance: partial })).provenance).toMatchObject({ verified: false, evidence: "ambiguous" });
      expect((await saveWebAsset(scope, { url: x2, provenance: twins.get(x2)!.alone })).provenance).toMatchObject({ alsoFoundIn: [], verified: true, evidence: "matched" });
      expect((await saveWebAsset(scope, { url: x3, provenance: twins.get(x3)!.both })).provenance).toMatchObject({ alsoFoundIn: ["inspo"], verified: false, evidence: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts sightings that differ only in form as one, so they never push out another", async () => {
    const url = "https://same-form.example/a";
    routeFetch({ [url]: () => png(610) });
    const t0 = Date.now() + 210_000;
    fakeClock(t0);
    try {
      mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(140), pageUrl: url, liveUrl: url }] });
      const shown = (await researchWeb(scope, { query: "shown query", sources: ["inspo"] })).results[0]!;
      // Eight Awwwards searches whose query and page differ only in form (control characters, host case, fragment):
      // one kind of sighting, not eight, so the Inspo one is still held.
      for (let i = 1; i <= 8; i++) {
        vi.setSystemTime(t0 + i * 1000);
        const host = i % 2 ? "WWW.AWWWARDS.COM" : "www.awwwards.com";
        mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(140), liveUrl: url, pageUrl: `https://${host}/sites/same-form#v${i}` }] });
        await researchWeb(scope, { query: i % 2 ? "form query" : "form\u0000 query", sources: ["awwwards"] });
      }
      expect((await saveWebAsset(scope, { url, resultId: shown.id, provenance: echo(shown) })).provenance)
        .toMatchObject({ source: "inspo", query: "shown query", verified: true, evidence: "matched" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps each person's research to their share, so one person's searching never drops or relabels another's", async () => {
    const memoryKey = Symbol.for("stash.research.provenance.v4");
    type Held = { people: Map<string, { results: Map<string, unknown>; lostUpTo: number }>; size: number };
    type Result = Awaited<ReturnType<typeof researchWeb>>["results"][number];
    const held = () => (globalThis as unknown as Record<symbol, Held>)[memoryKey]!;
    const t0 = Date.now() + 270_000;
    fakeClock(t0);
    // A fresh memory, so the counts below are this test's alone.
    delete (globalThis as Record<symbol, unknown>)[memoryKey];
    try {
      const [m1, m2] = ["m1", "m2"].map((k) => `https://share-mine.example/${k}`) as [string, string];
      mocks.searchWebReferences.mockResolvedValue({ results: [m1, m2].map((u, n) => ({ ...awwwardsHit(130 + n), liveUrl: u })) });
      const mine = await researchWeb(scope, { query: "my query", sources: ["awwwards"] });

      // Three others each look at 2025 pages, 25 a search: past the 2000 kept per person, and together past the 5000.
      let tick = 0;
      const heavy = async (who: string) => {
        const them: StoreScope = { workspaceId: scope.workspaceId, userId: `${scope.userId}-share-${who}` };
        let first: Result | undefined;
        for (let n = 0; n < 81; n++) {
          vi.setSystemTime(t0 + ++tick);
          mocks.searchInspo.mockReturnValue({ hits: Array.from({ length: 25 }, (_, i) => inspoHit(n * 25 + i, `${who}.share.example`)) });
          const out = await researchWeb(them, { query: `${who} query`, sources: ["inspo"], limit: 25 });
          expect(out.results).toHaveLength(25);
          first ??= out.results[0];
        }
        return held().people.get(`${them.workspaceId}\n${them.userId}`)!;
      };
      // Alone, one person past their share gives up their oldest results, and remembers when.
      const one = await heavy("one");
      expect(one.results.size).toBe(2000);
      expect(one.lostUpTo).toBe(t0 + 1);
      expect(held().size).toBe(2002);
      await heavy("two");
      await heavy("three");
      expect(held().size).toBe(5000);
      expect(held().size).toBe([...held().people.values()].reduce((n, person) => n + person.results.size, 0));
      for (const person of held().people.values()) expect(person.results.size).toBeLessThanOrEqual(2000);

      // Mine are the oldest of all, yet still held and read as before: in full verified, in part consistent (nothing of
      // mine was dropped, so not ambiguous).
      routeFetch({ [m1]: () => png(180), [m2]: () => png(181) });
      const of = (u: string) => mine.results.find((r) => r.url === u)!;
      expect((await saveWebAsset(scope, { url: m1, resultId: of(m1).id, provenance: echo(of(m1)) })).provenance)
        .toMatchObject({ source: "awwwards", query: "my query", verified: true, evidence: "matched" });
      expect((await saveWebAsset(scope, { url: m2, provenance: { source: "awwwards", retrievedAt: mine.retrievedAt! } })).provenance)
        .toMatchObject({ source: "awwwards", query: null, verified: false, evidence: "insufficient" });

      // Past my own share, my oldest go, and a claim for one of them reads as expired, not as never seen.
      const before = held().size;
      let myFirst: Result | undefined;
      for (let n = 0; n < 81; n++) {
        vi.setSystemTime(t0 + ++tick);
        mocks.searchInspo.mockReturnValue({ hits: Array.from({ length: 25 }, (_, i) => inspoHit(n * 25 + i, "me.share.example")) });
        const out = await researchWeb(scope, { query: "my heavy query", sources: ["inspo"], limit: 25 });
        myFirst ??= out.results[0];
      }
      expect(held().size).toBe(before);
      routeFetch({ [myFirst!.url]: () => png(182) });
      expect((await saveWebAsset(scope, { url: myFirst!.url, resultId: myFirst!.id, provenance: echo(myFirst!) })).provenance)
        .toMatchObject({ source: "inspo", query: "my heavy query", verified: false, evidence: "expired" });
    } finally {
      vi.useRealTimers();
      // The tests after this one start from an empty memory rather than one filled in the fake future.
      delete (globalThis as Record<symbol, unknown>)[memoryKey];
    }
  });

  it("remembers that a whole result was forgotten, so an old claim for it is expired rather than unmatched", async () => {
    const url = "https://forgotten.example/a", other = "https://forgotten.example/other";
    routeFetch({ [url]: () => png(400) });
    const t0 = Date.now() + 300_000;
    fakeClock(t0);
    // A fresh memory, so the age sweep reaches this result's entry (the sweep stops at the first entry still in date).
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("stash.research.provenance.v4")];
    try {
      mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(97), liveUrl: url }] });
      const first = (await researchWeb(scope, { query: "old query", sources: ["awwwards"] })).results[0]!;
      vi.setSystemTime(t0 + 6 * 60 * 60 * 1000 + 1);
      // Any later search drops entries past the age bound whole; this result is then seen afresh by Inspo.
      mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(98), liveUrl: other }] });
      await researchWeb(scope, { query: "unrelated", sources: ["awwwards"] });
      mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(97), pageUrl: url, liveUrl: url }] });
      await researchWeb(scope, { query: "new query", sources: ["inspo"] });
      expect((await saveWebAsset(scope, { url, provenance: echo(first) })).provenance).toMatchObject({ source: "awwwards", verified: false, evidence: "expired" });
    } finally {
      vi.useRealTimers();
      // This test moved the memory's horizon into the fake future; start the tests after it from a fresh memory.
      delete (globalThis as Record<symbol, unknown>)[Symbol.for("stash.research.provenance.v4")];
    }
  });

  it("marks a URL unsavable when save would refuse it on sight, and still refuses it", async () => {
    const page = "https://ports.example/work";
    const fetchFn = routeFetch({
      [page]: () => html(
        '<img src="https://cdn.ports.example:8443/a.png" alt="A"><img src="https://cdn.ports.example:443/b.png" alt="B"><img src="https://localhost/c.png" alt="C">',
        "<title>Ports</title>",
      ),
    });
    const out = await researchWeb(scope, { url: page, mode: "images", limit: 20 });
    const savable = Object.fromEntries(out.results.map((r) => [r.url, r.savable]));
    expect(savable).toMatchObject({ [page]: true, "https://cdn.ports.example:8443/a.png": false, "https://cdn.ports.example/b.png": true });
    expect(savable["https://localhost/c.png"]).toBe(false);
    const portId = out.results.find((r) => r.url === "https://cdn.ports.example:8443/a.png")!.id;
    await expect(saveWebAsset(scope, { url: "https://cdn.ports.example:8443/a.png", resultId: portId }))
      .rejects.toMatchObject({ status: 400, message: "non-standard ports are not allowed" });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("tells a 21st.dev rate limit from a refused key", async () => {
    const cases = [
      [{ reason: "refused", status: 429 }, "refused (HTTP 429)", true],
      [{ reason: "refused", status: 401 }, "refused (HTTP 401)", false],
      [{ reason: "refused", status: 403 }, "refused (HTTP 403)", false],
      [{ reason: "unavailable", status: 503 }, "unavailable (HTTP 503)", true],
      [{ reason: "unavailable", status: 404 }, "unavailable (HTTP 404)", false],
      [{ reason: "unavailable" }, "unavailable", true],
      [{ reason: "no_key" }, "no_key", false],
    ] as const;
    routeFetch({});
    for (const [answer, reason, retryable] of cases) {
      mocks.searchComponents.mockResolvedValueOnce({ mode: "links", query: "hero", home: "https://21st.dev/", ...answer });
      const out = await researchWeb(scope, { query: "hero", sources: ["21st"] });
      expect(out.sources?.failed).toEqual([{ source: "21st", reason, retryable }]);
    }

    // Through the real adapter, with 21st.dev's answer faked at the fetch seam and a fake key.
    const actual = await vi.importActual<typeof import("@/inspo/twentyfirst")>("@/inspo/twentyfirst");
    mocks.searchComponents.mockImplementation((q: string) => actual.searchComponents(q));
    vi.stubEnv("TWENTYFIRST_API_KEY", "fake-key-for-tests");
    for (const status of [429, 401, 403]) {
      const fetchFn = routeFetch({ [actual.TWENTYFIRST_ENDPOINT]: () => Response.json({ error: "no" }, { status }) });
      const out = await researchWeb(scope, { query: `hero ${status}`, sources: ["21st"] });
      expect(out.sources?.failed).toEqual([{ source: "21st", reason: `refused (HTTP ${status})`, retryable: status === 429 }]);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(out)).not.toContain("fake-key-for-tests");
    }
  });

  it("reports every attempted 21st.dev search that answers links only, on a default search too, and still leaves it out without a key (Astra review of 14338f6)", async () => {
    const ddg = (q: string) => `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&skip_disambig=1`;
    // Both default forms: sources left out, and an empty list (the route drops it; researchWeb treats it the same).
    const forms = [["omitted", {}], ["empty", { sources: [] as string[] }]] as const;
    const actual = await vi.importActual<typeof import("@/inspo/twentyfirst")>("@/inspo/twentyfirst");
    const endpointCalls = (fetchFn: ReturnType<typeof routeFetch>) => fetchFn.mock.calls.filter(([u]) => String(u) === actual.TWENTYFIRST_ENDPOINT).length;

    // No key: a default search leaves 21st.dev out, as before. It is not searched, not called and not a failure.
    mocks.searchComponents.mockImplementation((q: string) => actual.searchComponents(q));
    for (const [form, sources] of forms) {
      const q = `default ${form} without key`;
      const fetchFn = routeFetch({ [ddg(q)]: () => Response.json({}) });
      const out = await researchWeb(scope, { query: q, ...sources });
      expect(out.sources).toEqual({ requested: null, searched: ["web", "inspo", "awwwards"], skipped: [], failed: [] });
      expect(out.warnings.some((w) => w.includes("21st.dev"))).toBe(false);
      expect(mocks.searchComponents).not.toHaveBeenCalled();
      expect(endpointCalls(fetchFn)).toBe(0);
    }

    // With a key, through the real adapter with 21st.dev's answer faked at the fetch seam: one request per search, and
    // a links-only answer is a failure classified exactly as for an explicit choice.
    vi.stubEnv("TWENTYFIRST_API_KEY", "fake-key-for-tests");
    const statuses = [
      [429, "refused (HTTP 429)", true],
      [401, "refused (HTTP 401)", false],
      [403, "refused (HTTP 403)", false],
      [503, "unavailable (HTTP 503)", true],
      [404, "unavailable (HTTP 404)", false],
    ] as const;
    for (const [form, sources] of forms) {
      for (const [status, reason, retryable] of statuses) {
        const q = `default ${form} ${status}`;
        const fetchFn = routeFetch({ [ddg(q)]: () => Response.json({}), [actual.TWENTYFIRST_ENDPOINT]: () => Response.json({ error: "no" }, { status }) });
        const out = await researchWeb(scope, { query: q, ...sources });
        expect(out.sources).toEqual({ requested: null, searched: ["web", "inspo", "awwwards", "21st"], skipped: [], failed: [{ source: "21st", reason, retryable }] });
        expect(out.warnings).toContain(`21st.dev search returned links only (${reason})`);
        expect(endpointCalls(fetchFn)).toBe(1);
        expect(JSON.stringify(out)).not.toContain("fake-key-for-tests");
      }
    }

    // The same through the route, for both forms, and an explicit choice reports the same 429 as before.
    for (const body of [{ query: "route omitted 429" }, { query: "route empty 429", sources: [] }, { query: "route explicit 429", sources: ["21st"] }]) {
      routeFetch({ [ddg(body.query)]: () => Response.json({}), [actual.TWENTYFIRST_ENDPOINT]: () => Response.json({ error: "no" }, { status: 429 }) });
      const res = await route.POST(jsonReq(body));
      expect(res.status).toBe(200);
      const out = (await res.json()) as { sources: { failed: unknown[] } };
      expect(out.sources.failed).toEqual([{ source: "21st", reason: "refused (HTTP 429)", retryable: true }]);
    }

    // Answers the adapter gives without an HTTP status, on a default search: no answer may pass later, and a key that
    // went missing between the plan and the call is not retryable.
    for (const [form, sources] of forms) {
      for (const [answer, retryable] of [[{ reason: "unavailable" }, true], [{ reason: "no_key" }, false]] as const) {
        routeFetch({ [ddg(`default ${form} ${answer.reason}`)]: () => Response.json({}) });
        mocks.searchComponents.mockResolvedValueOnce({ mode: "links", query: "q", home: "https://21st.dev/", ...answer });
        const out = await researchWeb(scope, { query: `default ${form} ${answer.reason}`, ...sources });
        expect(out.sources?.failed).toEqual([{ source: "21st", reason: answer.reason, retryable }]);
      }
    }
  });

  // Last in this block: it replaces the in-memory sightings and loads the module again, as a process restart does.
  it("treats a restart as lost evidence, so a later sighting never verifies an earlier result", async () => {
    const url = "https://restart.example/a", other = "https://restart.example/b", fresh = "https://restart.example/c", fresh2 = "https://restart.example/d";
    routeFetch({ [url]: () => png(91), [other]: () => png(92), [fresh]: () => png(93), [fresh2]: () => png(94) });
    mocks.searchWebReferences.mockResolvedValue({ results: [{ ...awwwardsHit(80), liveUrl: url }, { ...awwwardsHit(81), liveUrl: other }] });
    const before = await researchWeb(scope, { query: "before restart", sources: ["awwwards"] });
    await new Promise((r) => setTimeout(r, 5));
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("stash.research.provenance.v4")];
    vi.resetModules();
    const restarted = await import("@/agent-server/research");

    // The first search after the restart takes a while. The memory started with the module, not with that search's
    // answer, so what the search hands out verifies in full, and a partial claim of it is not taken for lost evidence.
    mocks.searchWebReferences.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { results: [{ ...awwwardsHit(82), liveUrl: fresh }, { ...awwwardsHit(83), liveUrl: fresh2 }] };
    });
    const slow = await restarted.researchWeb(scope, { query: "slow search", sources: ["awwwards"] });
    mocks.searchInspo.mockReturnValue({ hits: [url, other].map((u, n) => ({ ...inspoHit(80 + n), pageUrl: u, liveUrl: u })) });
    await restarted.researchWeb(scope, { query: "after restart", sources: ["inspo"] });
    const of = (u: string) => before.results.find((r) => r.url === u)!;

    expect((await restarted.saveWebAsset(scope, { url, resultId: of(url).id })).provenance).toMatchObject({ source: null, verified: false, evidence: "insufficient" });
    expect((await restarted.saveWebAsset(scope, { url: other, resultId: of(other).id, provenance: echo(of(other)) })).provenance)
      .toMatchObject({ source: "awwwards", query: "before restart", verified: false, evidence: "expired" });
    expect((await restarted.saveWebAsset(scope, { url: fresh, provenance: { source: "awwwards", retrievedAt: slow.retrievedAt! } })).provenance)
      .toMatchObject({ source: "awwwards", verified: false, evidence: "insufficient" });
    const second = slow.results.find((r) => r.url === fresh2)!;
    expect((await restarted.saveWebAsset(scope, { url: fresh2, resultId: second.id, provenance: echo(second) })).provenance)
      .toMatchObject({ source: "awwwards", query: "slow search", verified: true, evidence: "matched" });
  });
});

describe("/api/agent/research route", () => {
  it("validates sources, folds aliases and treats an empty list as every source", async () => {
    const spy = vi.spyOn(research, "researchWeb").mockResolvedValue({ results: [], warnings: [] });

    expect((await route.POST(jsonReq({ query: "grid", sources: ["Awwwards", "catalog", "awwwards"] }))).status).toBe(200);
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ sources: ["awwwards", "inspo"] }));

    expect((await route.POST(jsonReq({ query: "grid", sources: [] }))).status).toBe(200);
    expect(spy.mock.lastCall?.[1]).not.toHaveProperty("sources");

    for (const sources of [["awwards"], ["constructor"], ["__proto__"], "web"]) {
      const res = await route.POST(jsonReq({ query: "grid", sources }));
      expect(res.status).toBe(400);
    }
    const res = await route.POST(jsonReq({ query: "grid", sources: ["pinterest"] }));
    expect(JSON.stringify(await res.json())).toMatch(/unknown research source/);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("marks bad input as not retryable, for search and save", async () => {
    const search = vi.spyOn(research, "researchWeb"), save = vi.spyOn(research, "saveWebAsset");
    const bodies: unknown[] = [
      {}, { query: "  " }, { query: "grid", limit: 0 }, { query: "grid", sources: ["nope"] }, { query: "grid", mode: "crawl" }, [1, 2],
      { action: "save" }, { action: "save", url: "not a url" }, { action: "save", url: "https://x.example/a.png", resultId: "rr_bad" },
      { action: "save", url: "https://x.example/a.png", provenance: { source: "inspo", retrievedAt: "yesterday" } },
    ];
    for (const body of bodies) {
      const res = await route.POST(jsonReq(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ retryable: false });
    }
    const notJson = await route.POST(new Request(`${BASE}/api/agent/research`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" }));
    expect([notJson.status, (await notJson.json()).retryable]).toEqual([400, false]);
    expect(search).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    // A URL the schema accepts but save refuses on sight (plain http) is just as permanent, and nothing is fetched.
    const fetchFn = routeFetch({});
    const plain = await route.POST(jsonReq({ action: "save", url: "http://plain.example/a.png" }));
    expect([plain.status, (await plain.json()).retryable]).toEqual([400, false]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("marks internal failures as not retryable", async () => {
    vi.spyOn(research, "saveWebAsset").mockRejectedValue(new Error("disk I/O error"));
    const res = await route.POST(jsonReq({ action: "save", url: "https://internal.example/a.png" }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal error", code: "internal", retryable: false });
  });

  it("answers an unusable choice with 400 and its reason", async () => {
    routeFetch({});
    const res = await route.POST(jsonReq({ query: "grid", sources: ["url"] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: "source_unusable" });
  });

  it("validates save input and passes provenance through", async () => {
    const spy = vi.spyOn(research, "saveWebAsset").mockResolvedValue({ item: { id: "u_x", title: "X" }, deduplicated: true, provenance: null });
    const provenance = { source: "inspo", query: "grid", pageUrl: null, retrievedAt: "2026-12-19T20:00:00.000Z", alsoFoundIn: ["awwwards"] };
    const resultId = researchResultId("https://route.example/a");

    expect((await route.POST(jsonReq({ action: "save", url: "https://route.example/a", resultId, provenance }))).status).toBe(200);
    // Without a run header the save commits without recording a change for undo.
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ resultId, provenance }), {});

    for (const bad of [
      { kind: "site-template" },
      { resultId: "rr_123" },
      { provenance: { ...provenance, source: "21st.dev" } },
      { provenance: { ...provenance, extra: true } },
      { provenance: { ...provenance, pageUrl: "javascript:alert(1)" } },
    ]) {
      expect((await route.POST(jsonReq({ action: "save", url: "https://route.example/a", ...bad }))).status).toBe(400);
    }
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("research filename & entity decoding audit fixes", () => {
  it("handles malformed percent escapes in URL filenames and decodes entities in one pass with codepoints", async () => {
    expect(research.cleanText("&#128512; &amp;lt;hi&amp;gt; &amp;#39;")).toBe("😀 &lt;hi&gt; &#39;");
    const png = solidPng(4, 4, [10, 20, 30]);
    const pctUrl = "https://files.example/summer-50%-off.png";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(png), {
      status: 200,
      headers: { "content-type": "image/png" },
    })));
    const inspected = await research.researchWeb(scope, { url: pctUrl, mode: "fetch" });
    expect(inspected.results[0]?.title).toBe("summer-50%-off.png");
    const saved = await research.saveWebAsset(scope, { url: pctUrl });
    expect((saved.item as { title: string }).title).toBe("summer-50%-off.png");
  });
});
