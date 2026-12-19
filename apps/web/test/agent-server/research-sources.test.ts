// @vitest-environment node
// Source choice, provenance and save idempotency for web research. Local fixtures only, nothing reaches the network.
//
// Fixture seam (reuse it in other suites): mock `node:dns/promises` (lookup -> a public address) and stub the global
// fetch with a vi.fn (safeFetch uses a mocked global fetch instead of its pinned https client), then mock the
// search adapters `@/maker/web-refs/inspo` (searchInspo), `@/maker/web-refs/service` (searchWebReferences) and
// `@/inspo/twentyfirst` (searchComponents). General web search goes through that fetch stub at
// https://api.duckduckgo.com/?q=<query>&format=json&no_html=1&skip_disambig=1.
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStore } from "@stash/data";
import { ResearchResultItemSchema, type StashItem, type StoreScope } from "@stash/schema";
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
  recordAgentChange: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("@/maker/web-refs/inspo", async (orig) => ({
  ...(await orig<typeof import("@/maker/web-refs/inspo")>()),
  searchInspo: mocks.searchInspo,
}));
vi.mock("@/maker/web-refs/service", () => ({ searchWebReferences: mocks.searchWebReferences }));
vi.mock("@/inspo/twentyfirst", () => ({ searchComponents: mocks.searchComponents }));
vi.mock("@/app/api/_agent-receipt", () => ({ recordAgentChange: mocks.recordAgentChange }));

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

    const out = await saveWebAsset(scope, { url: image, resultId: shot.id });
    const item = out.item as StashItem;
    expect(out.provenance).toEqual({ source: "url", query: null, pageUrl: page, retrievedAt: found.retrievedAt, resultId: shot.id, alsoFoundIn: [], verified: true, evidence: "matched" });
    expect(item.provenance.sourceMeta.research).toEqual(out.provenance);
    expect(item.rights.attribution).toContain(`found on ${page}`);
    expect(item.rights.basis).toContain("research source: url");

    // A claim that contradicts the server's sighting is kept as the client's word, never as verified fact.
    const forged = await saveWebAsset(scope, { url: other, resultId: second.id, provenance: { source: "web", query: "forged", pageUrl: "https://elsewhere.example/" } });
    const forgedItem = forged.item as StashItem;
    expect(forged.provenance).toEqual({ source: "web", query: "forged", pageUrl: "https://elsewhere.example/", retrievedAt: null, resultId: second.id, alsoFoundIn: [], verified: false, evidence: "unmatched" });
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
    expect(out.provenance).toMatchObject({ source: "awwwards", query: "dark grid", pageUrl: "https://www.awwwards.com/sites/x", alsoFoundIn: ["inspo"], verified: false, evidence: "missing" });
  });

  it("never verifies against another user's research", async () => {
    const url = "https://private.example/site";
    mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(6), pageUrl: url, liveUrl: url }] });
    routeFetch({ [url]: () => png(13) });
    const other: StoreScope = { workspaceId: scope.workspaceId, userId: `${scope.userId}-other` };
    const found = await researchWeb(other, { query: "private", sources: ["inspo"] });

    const out = await saveWebAsset(scope, { url, resultId: found.results[0]!.id });
    expect(out.provenance).toMatchObject({ resultId: found.results[0]!.id, source: null, verified: false, evidence: "missing" });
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

  it("matches by id alone only when every sighting agrees, and stays unverified otherwise", async () => {
    const agreeing = "https://agree.example/a.png", split = "https://split.example/a.png";
    routeFetch({ [agreeing]: () => png(32), [split]: () => png(33) });
    mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(10), pageUrl: agreeing, liveUrl: agreeing }] });
    await researchWeb(scope, { query: "same", sources: ["inspo"] });
    const again = await researchWeb(scope, { query: "same", sources: ["inspo"] });
    expect((await saveWebAsset(scope, { url: agreeing, resultId: again.results[0]!.id })).provenance)
      .toMatchObject({ source: "inspo", query: "same", verified: true, evidence: "matched" });

    mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(11), pageUrl: split, liveUrl: split }] });
    const one = await researchWeb(scope, { query: "one", sources: ["inspo"] });
    await researchWeb(scope, { query: "two", sources: ["inspo"] });
    const idOnly = await saveWebAsset(scope, { url: split, resultId: one.results[0]!.id });
    expect(idOnly.provenance).toMatchObject({ source: null, query: null, verified: false, evidence: "ambiguous" });
  });

  it("refuses a claim the server never saw, and forgets sightings past the age and count bounds", async () => {
    const url = "https://bounded.example/a.png", sibling = "https://bounded.example/c.png";
    routeFetch({ [url]: () => png(34), [`${url}?v=1`]: () => png(36), [sibling]: () => png(37), "https://bounded.example/b.png": () => png(35) });
    mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(12), pageUrl: url, liveUrl: url }, { ...inspoHit(14), pageUrl: sibling, liveUrl: sibling }] });
    const seen = await researchWeb(scope, { query: "q0", sources: ["inspo"] });
    const seenA = seen.results.find((r) => r.url === url)!;
    const claimOf = (query: string) => ({ ...seenA.provenance, query });

    // Every save below is a new item, so each provenance is this call's verdict and not a stored duplicate's.
    const unseen = await saveWebAsset(scope, { url: `${url}?v=1`, resultId: researchResultId(`${url}?v=1`), provenance: claimOf("never searched") });
    expect(unseen).toMatchObject({ provenance: { verified: false, evidence: "missing" } });
    expect(unseen.deduplicated).toBeFalsy();
    const wrongSource = await saveWebAsset(scope, { url: sibling, provenance: { source: "awwwards" } });
    expect(wrongSource).toMatchObject({ provenance: { source: "awwwards", verified: false, evidence: "unmatched" } });
    expect(wrongSource.deduplicated).toBeFalsy();

    for (let i = 1; i <= 8; i++) await researchWeb(scope, { query: `q${i}`, sources: ["inspo"] });
    const evicted = await saveWebAsset(scope, { url, resultId: seenA.id, provenance: seenA.provenance });
    expect(evicted.deduplicated).toBeFalsy();
    expect(evicted.provenance).toMatchObject({ query: "q0", verified: false, evidence: "unmatched" });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(13), pageUrl: "https://bounded.example/b.png", liveUrl: "https://bounded.example/b.png" }] });
      const fresh = await researchWeb(scope, { query: "late", sources: ["inspo"] });
      vi.setSystemTime(Date.now() + 6 * 60 * 60 * 1000 + 1);
      const stale = await saveWebAsset(scope, { url: "https://bounded.example/b.png", resultId: fresh.results[0]!.id });
      expect(stale.provenance).toMatchObject({ verified: false, evidence: "missing" });
    } finally {
      vi.useRealTimers();
    }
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

    const before = pageCalls();
    const legacy = await researchWeb(scope, { url: "https://mixed.example/page", sources: ["web"] });
    expect(legacy.sources?.searched).toEqual(["url"]);
    const fetchMode = await researchWeb(scope, { query: "grids", url: "https://mixed.example/page", mode: "fetch", sources: ["search"] });
    expect(fetchMode.results[0]?.source).toBe("url");
    expect(pageCalls()).toBe(before + 2);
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
    expect(out.results.find((r) => r.url === "https://case.example/Work")!.provenance.alsoFoundIn).toBeUndefined();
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
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ resultId, provenance }));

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

  it("records the item and the board save as separate undoable changes, and nothing on a repeat", async () => {
    const store = getStore(scope);
    const boardA = store.createBoard({ title: "Receipts A" }), boardB = store.createBoard({ title: "Receipts B" });
    const url = "https://receipt.example/a.png";
    routeFetch({ [url]: () => png(77) });
    const run = { "x-stash-agent-run": `r_${"a".repeat(32)}` };

    const created = await route.POST(jsonReq({ action: "save", url, boardId: boardA.id }, run));
    expect(created.status).toBe(201);
    const body = await created.json() as { item: { id: string }; saveIds: string[] };
    expect(mocks.recordAgentChange.mock.calls.map((c) => c[1])).toEqual([
      { action: "create_item", itemId: body.item.id },
      { action: "add_saves", boardId: boardA.id, saveIds: body.saveIds },
    ]);

    mocks.recordAgentChange.mockClear();
    const onSecondBoard = await route.POST(jsonReq({ action: "save", url, boardId: boardB.id }, run));
    expect(onSecondBoard.status).toBe(200);
    const second = await onSecondBoard.json() as { saveIds: string[] };
    expect(mocks.recordAgentChange.mock.calls.map((c) => c[1])).toEqual([{ action: "add_saves", boardId: boardB.id, saveIds: second.saveIds }]);

    mocks.recordAgentChange.mockClear();
    expect((await route.POST(jsonReq({ action: "save", url, boardId: boardB.id }, run))).status).toBe(200);
    expect(mocks.recordAgentChange).not.toHaveBeenCalled();
  });
});
