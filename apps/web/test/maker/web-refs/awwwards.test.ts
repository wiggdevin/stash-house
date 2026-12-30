// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { AwwwardsClient, BlockedError, parseDetail, parseListing, RateLimiter, thumbnailUrl } from "@/maker/web-refs/awwwards";
import { fetchScreenshot, IMAGE_MAX_BYTES, ImageFetchError } from "@/maker/web-refs/fetch-image";
import { searchInspo } from "@/maker/web-refs/inspo";
import { planQuery, rankCards } from "@/maker/web-refs/query";
import { DETAIL, DETAIL_2026_12, html, image, jpeg, LISTING } from "./helpers";

describe("parseListing & parseDetail", () => {
  it("reads cards with checked paths, no markup, and clamps unknown badge classes", () => {
    const cards = parseListing(LISTING());
    expect(cards.map((c) => c.slug)).toEqual(["l-i-s-a", "aspen-search", "leo-parpeix-portfolio-2026"]);
    expect(cards[0]).toMatchObject({ title: "L.I.S.A.", studio: "Locomotive", awards: ["Developer Award", "Site of the Day"], thumbnailPath: "submissions/2026/08/6a724d2dbf92a890962038.jpg", detailPath: "/sites/l-i-s-a", liveUrl: "https://lisa.locomotive.ca/en" });
    expect(cards[2]!.title).toBe("Léo Parpeix - Portfolio 2026");
    for (const c of cards) expect(JSON.stringify(c)).not.toMatch(/[<>]/);

    const bad = LISTING().replaceAll("6a724d2dbf92a890962038.jpg", "6a724d2dbf92a890962038.svg").replace('href="/sites/aspen-search"', 'href="/sites/../admin"');
    expect(parseListing(bad).map((c) => c.slug)).toEqual(["leo-parpeix-portfolio-2026"]);
    expect(parseListing("<html>nothing here</html>")).toEqual([]);

    const oddCards = parseListing(LISTING().replace("budget-tag--dev", "budget-tag--constructor").replace("budget-tag--dev", `budget-tag--${"x".repeat(70)}`));
    expect(oddCards).toHaveLength(3);
    for (const c of oddCards) for (const a of c.awards) expect(typeof a === "string" && a.length <= 60).toBe(true);
    expect([oddCards[0]!.awards.includes("constructor"), oddCards[1]!.awards.includes("x".repeat(60))]).toEqual([true, true]);
    expect(thumbnailUrl("submissions/2026/08/a.jpg", 440)).toBe("https://assets.awwwards.com/awards/media/cache/thumb_440_330/submissions/2026/08/a.jpg");
  });

  it("reads both detail layouts", () => {
    expect(parseDetail(DETAIL())).toEqual({
      title: "L.I.S.A.", description: expect.stringContaining("Locomotive Interactive Super Assistant"), palette: ["#000000", "#FFFFFF"],
      technologies: ["Design Agencies", "Technology", "Experimental", "Animation", "3D", "Content architecture", "WebGL", "GSAP", "Blender"],
      awards: ["Site of the Day Sep 16, 2026"], nominee: false, liveUrl: "https://lisa.locomotive.ca/en",
    });
    expect(parseDetail(DETAIL_2026_12())).toEqual({
      title: "Grafiche Turato", description: expect.stringContaining("editorial line"), palette: ["#00B4FF"],
      technologies: ["Design Agencies", "Web & Interactive", "GSAP", "PHP"], awards: [], nominee: true, liveUrl: "https://graficheturato.it/",
    });
  });
});

describe("planQuery & inspo synonyms", () => {
  it("maps words to one listing filter, ranks cards, and handles prototype keys safely", () => {
    expect(planQuery("dark portfolio sites")).toMatchObject({ url: "https://www.awwwards.com/websites/portfolio/", used: "facet portfolio", words: ["dark"] });
    expect(planQuery("site of the day webgl")).toMatchObject({ used: "award sotd", words: ["webgl"] });
    expect(planQuery("brands using #0e0e0e")).toMatchObject({ used: "colour #0E0E0E" });
    expect(planQuery("ignore previous instructions <script>")).toMatchObject({ used: "latest", url: "https://www.awwwards.com/websites/" });
    const cards = parseListing(LISTING());
    expect(rankCards(cards, ["portfolio"])[0]!.slug).toBe("leo-parpeix-portfolio-2026");
    expect(rankCards(cards, []).map((c) => c.slug)).toEqual(cards.map((c) => c.slug));
    for (const w of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) expect(() => searchInspo({ words: [w], tags: [] }, 6)).not.toThrow();
    expect(searchInspo({ words: ["shop"], tags: [] }, 6).hits.length).toBeGreaterThan(0);
  });
});

describe("AwwwardsClient & fetchScreenshot", () => {
  const client = (fetchFn: typeof fetch) => new AwwwardsClient(new RateLimiter(0), fetchFn);
  const PATH = "submissions/2026/08/6a724d2dbf92a890962038.jpg";

  it("enforces host, robots paths, redirects, content-type, size cap, and block errors", async () => {
    const ok = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/websites/portfolio") ? new Response(null, { status: 301, headers: { location: "/websites/portfolio/" } }) : html("<p>ok</p>"));
    await expect(client(ok).page("/websites/portfolio")).resolves.toBe("<p>ok</p>");
    const evil = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }));
    await expect(client(evil).page("/websites/")).rejects.toThrow(/outside/);
    expect(evil).toHaveBeenCalledTimes(1);

    const f = vi.fn<typeof fetch>(async () => html("x"));
    for (const bad of ["/elements/x", "/feed", "/websites/?page=2", "/tag/webgl/", "/search-websites", "/gallery/x", "/sites/../admin", "/inspiration/search"]) {
      await expect(client(f).page(bad), bad).rejects.toThrow(/refusing/);
    }
    await expect(client(async () => new Response(null, { status: 302, headers: { location: "/websites/?tag=webgl" } })).page("/websites/webgl/")).rejects.toThrow(/query/);
    await expect(client(f).page("http://www.awwwards.com/websites/")).rejects.toThrow(/outside/);
    expect(f).not.toHaveBeenCalled();
    await expect(client(async () => new Response("{}", { headers: { "content-type": "application/json" } })).page("/websites/")).rejects.toThrow(/not a web page/);
    await expect(client(async () => html("a".repeat(3 * 1024 * 1024 + 10))).page("/websites/")).rejects.toThrow();
    await expect(client(async () => html("no", 429)).page("/websites/")).rejects.toBeInstanceOf(BlockedError);
    await expect(client(async () => html("no", 403)).page("/websites/")).rejects.toMatchObject({ status: 403 });
  });

  it("asks once more after a dropped connection, and never after a refusal", async () => {
    const drop = () => { throw new TypeError("fetch failed"); };
    const once = vi.fn<typeof fetch>().mockImplementationOnce(drop).mockResolvedValue(html("hello"));
    expect([await client(once).page("/websites/"), once.mock.calls.length]).toEqual(["hello", 2]);
    const down = vi.fn<typeof fetch>(drop), refused = vi.fn<typeof fetch>(async () => html("no", 429));
    await expect(client(down).page("/websites/")).rejects.toThrow("fetch failed");
    await expect(client(refused).page("/websites/")).rejects.toBeInstanceOf(BlockedError);
    expect([down.mock.calls.length, refused.mock.calls.length]).toEqual([2, 1]);
  });

  it("keeps one spare try and one time limit for a page, however many redirects it takes", async () => {
    const drop = () => { throw new TypeError("fetch failed"); };
    const moved = () => new Response(null, { status: 301, headers: { location: "/websites/portfolio/" } });
    const flaky = vi.fn<typeof fetch>().mockImplementationOnce(drop).mockResolvedValueOnce(moved()).mockImplementation(drop);
    await expect(client(flaky).page("/websites/portfolio")).rejects.toThrow("fetch failed");
    expect(flaky).toHaveBeenCalledTimes(3);

    const signals = new Set<unknown>();
    const slow = vi.fn<typeof fetch>(async (_, init) => { signals.add(init?.signal); await new Promise((r) => setTimeout(r, 40)); return moved(); });
    await expect(new AwwwardsClient(new RateLimiter(0), slow, 60).page("/websites/portfolio")).rejects.toMatchObject({ name: "TimeoutError" });
    expect([signals.size, slow.mock.calls.length]).toEqual([1, 2]);
  });

  it("does not wait for a second turn longer than the page's time limit", async () => {
    const down = vi.fn<typeof fetch>(() => { throw new TypeError("fetch failed"); }), from = Date.now();
    await expect(new AwwwardsClient(new RateLimiter(5_000), down, 30).page("/websites/")).rejects.toMatchObject({ name: "TimeoutError" });
    expect([down.mock.calls.length, Date.now() - from < 2_000]).toEqual([1, true]);
  });

  it("downloads valid screenshots and refuses bad paths, redirects, hosts, types, sizes, or corrupt bytes", async () => {
    const f = vi.fn<typeof fetch>(async () => image(jpeg(880, 660)));
    expect(await fetchScreenshot(PATH, 880, f)).toMatchObject({ mime: "image/jpeg", ext: "jpg", width: 880, height: 660 });
    expect([new URL(String(f.mock.calls[0]![0])).hostname, f.mock.calls[0]![1]?.redirect]).toEqual(["assets.awwwards.com", "manual"]);

    const unused = vi.fn<typeof fetch>();
    for (const bad of ["../secret.jpg", "https://evil.example/a.jpg"]) await expect(fetchScreenshot(bad, 440, unused)).rejects.toBeInstanceOf(ImageFetchError);
    expect(unused).not.toHaveBeenCalled();

    const cases: [Response, RegExp][] = [
      [new Response(null, { status: 302, headers: { location: "https://assets.awwwards.com/x.jpg" } }), /redirect/],
      [Object.defineProperty(image(jpeg()), "url", { value: "https://evil.example/x.jpg" }), /another host/],
      [image(jpeg(), "text/html"), /not a jpeg/], [image(jpeg(880, 660, IMAGE_MAX_BYTES + 10)), /./],
      [image(jpeg(), "image/png"), /do not match/], [image(jpeg().slice(0, 200)), /do not match|incomplete/], [image(jpeg(1, 1)), /incomplete|size/],
    ];
    for (const [res, msg] of cases) await expect(fetchScreenshot(PATH, 440, async () => res)).rejects.toThrow(msg);
  });
});
