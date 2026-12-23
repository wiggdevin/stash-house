// @vitest-environment node
// Synthetic gallery pages only, in the shapes the real ones use. DNS and fetch are stubbed; nothing goes online.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { png } from "../assistant/fixtures";

const mocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
const { getStore, createCredential } = await import("@stash/data");
const { parseCards, pickFromSrcset } = await import("@/inspiration/server/parse");
const { topicsOf, forgetPagesForTests } = await import("@/inspiration/server/sources");
const { blend } = await import("@/inspiration/server/service");
const root = await import("@/app/api/inspiration/route"), one = await import("@/app/api/inspiration/[id]/route");
const thumb = await import("@/app/api/inspiration/[id]/[index]/thumb/route"), save = await import("@/app/api/inspiration/[id]/[index]/save/route");
const ingest = await import("@/app/api/assistant/inspiration/route"), guard = await import("@/assistant-server/guard");

const BASE = "http://127.0.0.1:5590", store = () => getStore(fixtureScope());
const at = (id: string, index?: number | string) => ({ params: Promise.resolve({ id, index: String(index) }) }) as never;
const req = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => new Request(BASE + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const collect = (brief: unknown) => root.POST(req("/api/inspiration", "POST", { brief }));
const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });

const REBRAND = `<script>"<a href='/bento/fake'><img src='https://cdn.rebrand.gallery/images/x.jpg'>"</script>
<a href="/bento/northern-oil"><img src="https://cdn.rebrand.gallery/images/logo.png?w=64"><img alt="x > y" src="https://cdn.rebrand.gallery/images/oil.jpg?auto=format&amp;w=800"></a>
<a href="/bento/cellar-wine"><img src="https://cdn.rebrand.gallery/images/cellar.jpg?w=800"></a>
<a href="/about"><img src="https://cdn.rebrand.gallery/images/about.jpg"></a>`;
const HTTPSTER = `<img src="/assets/media/aa/ad.webp"><a href="https://ads.example.com/">Ad</a>
<img src="/assets/media/aa/vine.webp"><a href="/website/vine/">Vine &amp; Co</a><img src="/assets/media/aa/fig.webp"><a href="/website/fig/">Fig</a>`;
let pages: Record<string, () => Response>, asked: string[];
beforeEach(() => {
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  forgetPagesForTests(); guard.resetAssistantRateForTests(); vi.stubEnv("STASH_AUTH_MODE", "open");
  asked = [];
  pages = { "https://www.rebrand.gallery/industries/food": () => html(REBRAND), "https://httpster.net/type/food-drink/": () => html(HTTPSTER) };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    return pages[url]?.() ?? new Response("no", { status: 404 });
  }));
  (globalThis as Record<symbol, unknown>)[Symbol.for("stash.web-refs.client")] = { page: async () => { throw new Error("refused"); } };
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); delete (globalThis as Record<symbol, unknown>)[Symbol.for("stash.web-refs.client")]; });

describe("reading galleries", () => {
  it("names the subjects of a brief in order", () => {
    expect(topicsOf("a Wine management application")).toEqual(["food", "app"]);
    expect(topicsOf("real estate, for a hotel")).toEqual(["property", "hospitality"]);
    expect(topicsOf("something calm")).toEqual([]);
  });
  it("pairs each card link with its own picture, ignoring scripts, logos, ads and other links", () => {
    const rebrand = parseCards(REBRAND, "https://www.rebrand.gallery/industries/food", { detail: /^\/bento\/[^/]+$/, image: /^https:\/\/cdn\.rebrand\.gallery\/images\/(?!.*[?&]w=64\b)/, order: "link-first" }, 9);
    expect(rebrand.map((c) => [c.title, c.pageUrl, c.imageUrl])).toEqual([
      ["Northern Oil", "https://www.rebrand.gallery/bento/northern-oil", "https://cdn.rebrand.gallery/images/oil.jpg?auto=format&w=800"],
      ["Cellar Wine", "https://www.rebrand.gallery/bento/cellar-wine", "https://cdn.rebrand.gallery/images/cellar.jpg?w=800"],
    ]);
    const before = parseCards(HTTPSTER, "https://httpster.net/type/food-drink/", { detail: /^\/website\//, image: /\/assets\/media\//, order: "image-first" }, 9);
    expect(before.map((c) => [c.title, c.imageUrl.split("/").at(-1)])).toEqual([["Vine & Co", "vine.webp"], ["Fig", "fig.webp"]]);
  });
  it("picks a middle srcset size from addresses that hold commas", () => {
    expect(pickFromSrcset("https://a.test/width=400,fit=cover/x.jpg 400w, https://a.test/width=840,fit=cover/x.jpg 840w, https://a.test/width=2000,fit=cover/x.jpg 2000w")).toBe("https://a.test/width=840,fit=cover/x.jpg");
    expect(pickFromSrcset(null)).toBeNull();
  });
  const G = "https://g.test/", LINK = { detail: /^\/c\//, image: /\/i\//, order: "link-first" as const }, IMAGE = { ...LINK, order: "image-first" as const };
  const pairs = (page: string, rule: typeof LINK | typeof IMAGE) => parseCards(page, G, rule, 9).map((c) => [new URL(c.pageUrl).pathname, new URL(c.imageUrl).pathname]);
  it("never gives a card the picture of another link", () => {
    expect(pairs(`<a href="/c/1">One</a><a href="/about"><img src="/i/about.png"></a><a href="/c/2"><img src="/i/2.png"></a>`, LINK)).toEqual([["/c/2", "/i/2.png"]]);
    expect(pairs(`<a href="/c/1">One</a><a name="top"><img src="/i/top.png"></a>`, LINK)).toEqual([]);
    expect(pairs(`<a href="/about"><img src="/i/about.png"></a><a href="/c/1">One</a>`, IMAGE)).toEqual([]);
    expect(pairs(`<img src="/i/1.png"><a href="/c/1">One</a><img src="/i/logo.png"><a href="/c/1">One again</a><a href="/c/2">Two</a>`, IMAGE)).toEqual([["/c/1", "/i/1.png"]]);
    // A link to another part of the gallery between a picture and its card changes nothing.
    expect(pairs(`<img src="/i/1.png"><a href="/type/food">Food</a><a href="/c/1">One</a>`, IMAGE)).toEqual([["/c/1", "/i/1.png"]]);
  });
  it("reads on after a tag, script or comment that never closes", () => {
    const card = `<a href="/c/1"><img src="/i/1.png"></a>`;
    for (const broken of ["<script>", "<!-- ", `<img alt="a"b" src="/x.png">`, "<a", "<img src='"]) expect(pairs(`${broken} ${card}`, LINK), broken).toEqual([["/c/1", "/i/1.png"]]);
  });
  const MB3 = 3 * 1024 * 1024, fill = (s: string, head = "", tail = "") => head + s.repeat(Math.floor((MB3 - head.length - tail.length) / s.length)) + tail;
  it.each([
    ["scripts that never close", fill("<script>")], ["mixed openers that never close", fill("<script><style><template><noscript>")], ["comments that never close", fill("<!--")],
    ["closers with long gaps", fill("</script" + " ".repeat(500), "<script>")], ["tags that never end", fill("<a ")], ["quotes that never end", fill(`<a "`) + "'"], ["alternating quotes", fill(`<a "<img '`)],
    ["one far quote", fill("<img ", `<a "`, `"`)], ["one end for every tag", fill("<a ", "", ">")], ["a giant attribute", fill(" src='", `<a href="/c/1"><img alt="`, `">`)], ["attribute names without values", fill(" src = ", "<img ", ">")],
    ["blank attributes", fill(" ", "<img src", ">")], ["a srcset without a space", fill("a", `<img srcset="`, `">`)], ["a srcset of near misses", fill("a 1", `<img srcset="`, `">`)], ["a srcset of digits", fill("1", `<img srcset="a `, `">`)],
    ["a srcset of many candidates", fill("a 1w,", `<img srcset="`, `">`)], ["very many cards", fill(`<a href="/c/1">x</a><img src="/i/1">`)],
  ])("reads 3 MB of %s in time that grows with the page, not its square", (_, page) => {
    const t = performance.now();
    parseCards(page, G, LINK, 9);
    parseCards(page, G, IMAGE, 9);
    expect(performance.now() - t).toBeLessThan(8_000);
  }, 60_000);
  it("blends sources in turn, best match first, without repeats", () => {
    const f = (title: string, n = title) => ({ title, pageUrl: `https://p.test/${n}`, imageUrl: `https://i.test/${n}`, tags: [] });
    const out = blend("wine cellar", [{ source: "A", status: "ok", detail: "", finds: [f("Oil"), f("Wine")] }, { source: "B", status: "ok", detail: "", finds: [f("Same", "Wine"), f("Tea")] }]);
    expect(out.map((r) => [r.source, r.title])).toEqual([["A", "Wine"], ["A", "Oil"], ["B", "Tea"]]);
  });
});

describe("collections", () => {
  it("collects, reports every source, keeps the library untouched and reads each page once", async () => {
    const items = store().listItems().length, res = await collect("a wine app"), c = await res.json();
    expect(res.status).toBe(201);
    expect(c.results.map((r: { source: string; title: string; savedItemId: null }) => [r.source, r.title, r.savedItemId])).toEqual([["Rebrand Gallery", "Cellar Wine", null], ["Httpster", "Vine & Co", null], ["Rebrand Gallery", "Northern Oil", null], ["Httpster", "Fig", null]]);
    const status = Object.fromEntries(c.sources.map((s: { source: string; status: string }) => [s.source, s.status]));
    expect(status).toMatchObject({ "Rebrand Gallery": "ok", Httpster: "ok", Awwwards: "failed", "Navbar Gallery": "failed", Pinterest: "skipped", Savee: "skipped" });
    expect(store().listItems()).toHaveLength(items);
    await collect("wine labels");
    expect(asked.filter((u) => u.endsWith("/industries/food"))).toHaveLength(1);
    const list = (await (await root.GET(req("/api/inspiration"))).json()).collections;
    expect(list.map((x: { brief: string }) => x.brief)).toEqual(expect.arrayContaining(["wine labels", "a wine app"]));
  });
  it("answers 502 and keeps nothing when no gallery can be read, and 400 for a bad brief", async () => {
    pages = {};
    const n = store().listInspiration(500).length;
    expect((await collect("a wine app")).status).toBe(502);
    expect((await collect("  ")).status).toBe(400);
    expect(store().listInspiration(500)).toHaveLength(n);
  });
  it("saves one find once with where it was found, and forgets the mark when the item leaves", async () => {
    const c = await (await collect("a wine app")).json(), path = `/api/inspiration/${c.id}/0/save`, image = c.results[0].imageUrl as string;
    pages[image] = () => new Response(Buffer.from(png(640, 480)), { headers: { "content-type": "image/png" } });
    expect((await save.POST(req(path, "POST", undefined, { "x-stash-agent-run": "r_1" }), at(c.id, 0))).status).toBe(403);
    const [a, b] = await Promise.all([save.POST(req(path, "POST"), at(c.id, 0)), save.POST(req(path, "POST"), at(c.id, 0))]);
    const [x, y] = [await a!.json(), await b!.json()];
    expect([a!.status, b!.status, x.already, y.already, x.itemId === y.itemId]).toEqual([201, 200, false, true, true]);
    expect(store().getItem(x.itemId)).toMatchObject({ title: "Cellar Wine", kind: "image", provenance: { sourceMeta: { research: { pageUrl: "https://www.rebrand.gallery/bento/cellar-wine", query: "a wine app", verified: true } } } });
    expect(store().getItem(x.itemId)?.rights).toBeTruthy();
    const read = async () => (await (await one.GET(req(`/api/inspiration/${c.id}`), at(c.id))).json()).results[0].savedItemId;
    expect(await read()).toBe(x.itemId);
    store().deleteItem(x.itemId);
    expect(await read()).toBeNull();
  });
  it("serves pictures only from the collection and refuses what is not one", async () => {
    const c = await (await collect("a wine app")).json(), get = (i: number | string, id = c.id) => thumb.GET(req(`/api/inspiration/${id}/${i}/thumb`), at(id, i));
    pages[c.results[1].imageUrl] = () => new Response("<svg xmlns='http://www.w3.org/2000/svg'/>", { headers: { "content-type": "image/svg+xml" } });
    pages[c.results[2].imageUrl] = () => new Response(Buffer.from(png(10, 10)), { headers: { "content-type": "image/png" } });
    const good = await get(2);
    expect([good.status, good.headers.get("content-type"), good.headers.get("x-content-type-options")]).toEqual([200, "image/png", "nosniff"]);
    expect([(await get(1)).status, (await get(99)).status, (await get("x")).status, (await get(0, "ic_nope")).status]).toEqual([502, 404, 404, 404]);
    expect((await save.POST(req(`/api/inspiration/${c.id}/1/save`, "POST"), at(c.id, 1))).status).toBe(502);
  });
  it("deletes for a person, not for an agent run", async () => {
    const c = await (await collect("a wine app")).json(), del = (h = {}) => one.DELETE(req(`/api/inspiration/${c.id}`, "DELETE", undefined, h), at(c.id));
    expect([(await del({ "x-stash-agent-run": "r_1" })).status, (await del()).status, (await del()).status]).toEqual([403, 200, 404]);
  });
});

describe("a store from before collections", () => {
  it("answers 503 with the command to run on every route, before any site is asked", async () => {
    const id = "ic_0123456789abcdef", token = createCredential(store(), { kind: "assistant", name: "Older store", scopes: ["library:read", "saves:create"] } as never).token;
    const spy = vi.spyOn(Object.getPrototypeOf(store()), "hasInspiration").mockReturnValue(false);
    try {
      const answers = [
        await collect("a wine app"), await root.GET(req("/api/inspiration")), await one.GET(req(`/api/inspiration/${id}`), at(id)), await one.DELETE(req(`/api/inspiration/${id}`, "DELETE"), at(id)),
        await thumb.GET(req(`/api/inspiration/${id}/0/thumb`), at(id, 0)), await save.POST(req(`/api/inspiration/${id}/0/save`, "POST"), at(id, 0)),
        await ingest.POST(req("/api/assistant/inspiration", "POST", { brief: "x", results: [{ source: "Pinterest", title: "Pin", pageUrl: "https://www.pinterest.com/pin/1/", imageUrl: "https://i.pinimg.com/1.jpg" }] }, { authorization: `Bearer ${token}` })),
      ];
      for (const res of answers) expect([res.status, (await res.json()).error]).toEqual([503, expect.stringContaining("node tools/workspaces/migrate.mjs --phase inspiration --data")]);
      expect(asked).toEqual([]);
    } finally { spy.mockRestore(); }
  });
});

describe("finds from an agent with a browser", () => {
  const find = (n: number, over = {}) => ({ source: "Pinterest", title: `Pin ${n}`, pageUrl: `https://www.pinterest.com/pin/${n}/`, imageUrl: `https://i.pinimg.com/736x/${n}.jpg`, ...over });
  const cred = (scopes = ["library:read", "saves:create"]) => createCredential(store(), { kind: "assistant", name: "Test client", scopes } as never).token;
  const send = (token: string, body: unknown) => ingest.POST(req("/api/assistant/inspiration", "POST", body, { authorization: `Bearer ${token}` }));
  it("starts a collection, adds to it without repeats, and marks the page as a claim", async () => {
    const token = cred(), items = store().listItems().length, first = await send(token, { brief: "wine labels", results: [find(1), find(1)] }), made = await first.json();
    expect([first.status, made.added, made.href]).toEqual([201, 1, `/inspiration/${made.id}`]);
    const more = await (await send(token, { collectionId: made.id, results: [find(1), find(2), find(3, { source: "Savee" })] })).json();
    expect([more.added, more.count, more.left]).toEqual([2, 3, 0]);
    const c = await (await one.GET(req(`/api/inspiration/${made.id}`), at(made.id))).json();
    expect(c.sources.map((s: { source: string; count: number }) => [s.source, s.count])).toEqual([["Pinterest", 2], ["Savee", 1]]);
    expect(c.results.every((r: { foundBy: string }) => r.foundBy === "agent")).toBe(true);
    expect(store().listItems()).toHaveLength(items);
  });
  it("counts what does not fit under the limit", async () => {
    const token = cred(), made = await (await send(token, { brief: "many", results: Array.from({ length: 119 }, (_, i) => find(i)) })).json();
    expect(await (await send(token, { collectionId: made.id, results: [find(200), find(201), find(202)] })).json()).toMatchObject({ added: 1, left: 2, count: 120 });
  });
  it("refuses private addresses, plain http, both or neither target, a missing scope and unknown collections", async () => {
    const token = cred(), status = async (body: unknown, t = token) => (await send(t, body)).status;
    expect(await status({ brief: "x", results: [find(1, { imageUrl: "https://127.0.0.1/a.png" })] })).toBe(400);
    expect(await status({ brief: "x", results: [find(1, { pageUrl: "http://www.pinterest.com/pin/1/" })] })).toBe(400);
    expect(await status({ results: [find(1)] })).toBe(400);
    expect(await status({ brief: "x", collectionId: "ic_0123456789abcdef", results: [find(1)] })).toBe(400);
    expect(await status({ collectionId: "ic_0123456789abcdef", results: [find(1)] })).toBe(404);
    expect(await status({ brief: "x", results: [find(1)] }, cred(["library:read"]))).toBe(403);
  });
});
