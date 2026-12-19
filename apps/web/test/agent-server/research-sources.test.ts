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
    expect(mocks.searchInspo).toHaveBeenCalledWith(expect.anything(), 20);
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
    expect(out.sources?.failed).toEqual([{ source: "21st", reason: "no_key" }]);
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
    expect(out.sources?.failed).toEqual([{ source: "awwwards", reason: "Awwwards could not be read" }]);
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
    const page = "https://verified.example/work", image = "https://verified.example/shot.png";
    routeFetch({ [page]: () => html('<img src="/shot.png" alt="Shot">', "<title>Verified Studio</title>"), [image]: () => png(11) });
    const found = await researchWeb(scope, { url: page, mode: "images" });
    const shot = found.results.find((r) => r.url === image)!;

    const out = await saveWebAsset(scope, { url: image, resultId: shot.id, provenance: { source: "web", query: "forged" } });
    const item = out.item as StashItem;
    expect(out.provenance).toEqual({ source: "url", query: null, pageUrl: page, retrievedAt: found.retrievedAt, resultId: shot.id, alsoFoundIn: [], verified: true });
    expect(item.provenance.sourceMeta.research).toEqual(out.provenance);
    expect(item.rights.attribution).toContain(`found on ${page}`);
    expect(item.rights.basis).toContain("research source: url");
  });

  it("keeps an unmatched claim as unverified, cleaned provenance", async () => {
    const url = "https://claimed.example/a.png";
    routeFetch({ [url]: () => png(12) });
    const out = await saveWebAsset(scope, {
      url,
      resultId: researchResultId("https://claimed.example/other.png"),
      provenance: { source: "awwwards", query: "dark\u0000 grid", pageUrl: "https://www.awwwards.com/sites/x", alsoFoundIn: ["awwwards", "inspo"] },
    });
    expect(out.provenance).toMatchObject({ source: "awwwards", query: "dark grid", pageUrl: "https://www.awwwards.com/sites/x", alsoFoundIn: ["inspo"], verified: false });
  });

  it("never verifies against another user's research", async () => {
    const url = "https://private.example/site";
    mocks.searchInspo.mockReturnValue({ hits: [{ ...inspoHit(6), pageUrl: url, liveUrl: url }] });
    routeFetch({ [url]: () => png(13) });
    const other: StoreScope = { workspaceId: scope.workspaceId, userId: `${scope.userId}-other` };
    const found = await researchWeb(other, { query: "private", sources: ["inspo"] });

    const out = await saveWebAsset(scope, { url, resultId: found.results[0]!.id });
    expect(out.provenance).toMatchObject({ resultId: found.results[0]!.id, source: null, verified: false });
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
