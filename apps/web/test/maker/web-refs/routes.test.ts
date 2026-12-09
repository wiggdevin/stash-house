// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * /api/web-references routes against recorded pages: a fake page client stands in for Awwwards and a stubbed fetch
 * for the image host. Search needs a live run and is capped; only a person (no agent run header) can save.
 */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAKER_RUN_CAPS, WebRefSetSchema } from "@stash/schema";
import { BASE, post, tempStore } from "../../agent/server/helpers";
import { DETAIL, image, jpeg, LISTING } from "./helpers";

const dir = tempStore("webrefs");
const { getStore, workspaceMediaPath } = await import("@stash/data");
const { agentGlobals } = await import("@/agent-server/state");
const { BlockedError } = await import("@/maker/web-refs/awwwards");
const search = await import("@/app/api/web-references/search/route");
const setRoute = await import("@/app/api/web-references/[setId]/route");
const thumbRoute = await import("@/app/api/web-references/[setId]/[index]/thumb/route");
const saveRoute = await import("@/app/api/web-references/[setId]/[index]/save/route");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CLIENT = Symbol.for("stash.web-refs.client");
const pages: string[] = [];
let detailBlocked = false;
beforeEach(() => {
  pages.length = 0;
  detailBlocked = false;
  (globalThis as Record<symbol, unknown>)[CLIENT] = {
    async page(path: string) {
      pages.push(path);
      if (path.startsWith("/sites/")) {
        if (detailBlocked) throw new BlockedError(429);
        return DETAIL();
      }
      return LISTING();
    },
  };
});
afterEach(() => vi.unstubAllGlobals());

let runN = 0;
function liveRun(): string {
  const id = `r_${(++runN).toString(16).padStart(32, "0")}`;
  agentGlobals().runs.set(id, { runId: id, closed: false } as never);
  return id;
}
const H = (run: string) => ({ "x-stash-agent-run": run });
const params = (setId: string, index = "0") => ({ params: Promise.resolve({ setId, index }) });
const savePost = (setId: string, index = "0", headers: Record<string, string> = {}) =>
  saveRoute.POST(new Request(`${BASE}/api/web-references/${setId}/${index}/save`, { method: "POST", headers }), params(setId, index));

async function newSet(q = "portfolio", limit = 3) {
  const res = await search.POST(post("/api/web-references/search", { q, limit }, H(liveRun())));
  expect(res.status).toBe(200);
  return WebRefSetSchema.parse(await res.json());
}

describe("POST /api/web-references/search", () => {
  it("answers only a live run, reads one listing page and hides internal paths", async () => {
    expect((await search.POST(post("/api/web-references/search", { q: "portfolio" }))).status).toBe(403);
    expect((await search.POST(post("/api/web-references/search", { q: "portfolio" }, H(`r_${"f".repeat(32)}`)))).status).toBe(403);
    expect((await search.POST(post("/api/web-references/search", { q: "portfolio" }, { "x-stash-agent-run": "nope" }))).status).toBe(403);

    const set = await newSet("dark portfolio");
    expect(pages).toEqual(["https://www.awwwards.com/websites/portfolio/"]);
    expect(set.used).toBe("facet portfolio");
    expect(set.results.map((r) => r.slug)).toEqual(["l-i-s-a", "aspen-search", "leo-parpeix-portfolio-2026"]);
    expect(set.results[2]!.pageUrl).toBe("https://www.awwwards.com/sites/leo-parpeix-portfolio-2026");
    expect(set.results.every((r) => r.savedItemId === null)).toBe(true);
    expect(JSON.stringify(set)).not.toContain("submissions/");
    expect(existsSync(join(workspaceMediaPath(fixtureScope()), "web-refs", `${set.id}.json`))).toBe(true);
  });

  it("caps searches per run and refuses a bad body", async () => {
    const run = liveRun();
    for (let i = 0; i < MAKER_RUN_CAPS.webSearches; i++) expect((await search.POST(post("/api/web-references/search", { q: "x" }, H(run)))).status).toBe(200);
    expect((await search.POST(post("/api/web-references/search", { q: "x" }, H(run)))).status).toBe(429);
    expect((await search.POST(post("/api/web-references/search", { q: "x", limit: 50 }, H(liveRun())))).status).toBe(400);
    expect((await search.POST(post("/api/web-references/search", { q: "x", url: "https://evil.example" }, H(liveRun())))).status).toBe(400);
  });

  it("says so when the page has no readable sites", async () => {
    (globalThis as Record<symbol, unknown>)[CLIENT] = { page: async () => "<html></html>" };
    const res = await search.POST(post("/api/web-references/search", { q: "x" }, H(liveRun())));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/layout/);
  });
});

describe("GET set and thumb", () => {
  it("serves the set and caches each thumbnail after one download", async () => {
    const set = await newSet();
    const got = await setRoute.GET(new Request(`${BASE}/api/web-references/${set.id}`), { params: Promise.resolve({ setId: set.id }) });
    expect(WebRefSetSchema.parse(await got.json()).id).toBe(set.id);
    expect((await setRoute.GET(new Request(`${BASE}/x`), { params: Promise.resolve({ setId: "wr_nope" }) })).status).toBe(404);

    const f = vi.fn<typeof fetch>(async () => image(jpeg(440, 330)));
    vi.stubGlobal("fetch", f);
    for (let i = 0; i < 2; i++) {
      const res = await thumbRoute.GET(new Request(`${BASE}/t`), params(set.id, "1"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/jpeg");
    }
    expect(f).toHaveBeenCalledTimes(1);
    expect(String(f.mock.calls[0]![0])).toMatch(/^https:\/\/assets\.awwwards\.com\/.*thumb_440_330/);
    expect((await thumbRoute.GET(new Request(`${BASE}/t`), params(set.id, "99"))).status).toBe(404);
  });
});

describe("POST save", () => {
  it("refuses an agent run, then saves a site-template with the screenshot cover and reference-only rights", async () => {
    const set = await newSet("site of the day");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => image(jpeg(880, 660))));
    const uploads = () => (existsSync(join(workspaceMediaPath(fixtureScope()), "uploads")) ? readdirSync(join(workspaceMediaPath(fixtureScope()), "uploads")).length : 0);
    const before = uploads();
    expect((await savePost(set.id, "0", H(liveRun()))).status).toBe(403);
    expect((await savePost(set.id, "0", { "x-stash-agent-run": "bad" })).status).toBe(403);
    expect(uploads()).toBe(before);
    expect(pages.some((p) => p.startsWith("/sites/"))).toBe(false);

    const res = await savePost(set.id, "0");
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: any };
    expect(pages.filter((p) => p.startsWith("/sites/"))).toEqual(["/sites/l-i-s-a"]);
    expect(item).toMatchObject({
      kind: "site-template",
      title: "L.I.S.A.",
      colors: ["#000000", "#FFFFFF"],
      provenance: { origin: "user", source: "awwwards", sourceUrl: "https://www.awwwards.com/sites/l-i-s-a", sourceMeta: { slug: "l-i-s-a", liveUrl: "https://lisa.locomotive.ca/en", setId: set.id } },
      rights: { use: "educational", commercialUse: false, redistribution: false },
      payload: { demoUrl: "https://lisa.locomotive.ca/en", tech: expect.arrayContaining(["WebGL", "GSAP"]) },
    });
    expect(item.rights.note).toMatch(/Reference only, not for commercial use/);
    expect(item.cover).toMatchObject({ media: { root: "store", path: expect.stringMatching(/^uploads\/u_[0-9a-f]{32}\.jpg$/) }, width: 880, height: 660 });
    expect(existsSync(join(workspaceMediaPath(fixtureScope()), item.cover.media.path))).toBe(true);
    expect(getStore(fixtureScope()).getItem(item.id)?.id).toBe(item.id);

    // Idempotent: the same pick answers with the same item and fetches nothing.
    const again = await savePost(set.id, "0");
    expect(again.status).toBe(200);
    expect(((await again.json()) as { item: { id: string } }).item.id).toBe(item.id);
    const after = await setRoute.GET(new Request(`${BASE}/x`), { params: Promise.resolve({ setId: set.id }) });
    expect(WebRefSetSchema.parse(await after.json()).results[0]!.savedItemId).toBe(item.id);
  });

  it("two clicks at once make one item", async () => {
    const set = await newSet();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => image(jpeg())));
    const [a, b] = await Promise.all([savePost(set.id, "1"), savePost(set.id, "1")]);
    const ids = await Promise.all([a.json(), b.json()]).then((r) => r.map((x: any) => x.item.id));
    expect(ids[0]).toBe(ids[1]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
  });

  it("stops on a refusal from Awwwards and saves nothing when the screenshot is bad", async () => {
    const set = await newSet();
    detailBlocked = true;
    const blocked = await savePost(set.id, "2");
    expect(blocked.status).toBe(503);
    expect((await blocked.json()).error).toMatch(/refused/);
    detailBlocked = false;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => image(jpeg(), "text/html")));
    const bad = await savePost(set.id, "2");
    expect(bad.status).toBe(502);
    expect((await savePost("wr_0000000000000000", "0")).status).toBe(404);
    expect((await savePost(set.id, "x")).status).toBe(404);
  });
});
