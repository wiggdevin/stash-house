// @vitest-environment node
/** The ported Awwwards parsers, the query planner and the page client's guards, against recorded fixtures. */
import { describe, expect, it, vi } from "vitest";
import { AwwwardsClient, BlockedError, parseDetail, parseListing, RateLimiter, thumbnailUrl } from "@/maker/web-refs/awwwards";
import { planQuery, rankCards } from "@/maker/web-refs/query";
import { DETAIL, DETAIL_2026_12, html, LISTING } from "./helpers";

describe("parseListing (recorded listing page)", () => {
  it("reads every card with checked paths and no markup", () => {
    const cards = parseListing(LISTING());
    expect(cards.map((c) => c.slug)).toEqual(["l-i-s-a", "aspen-search", "leo-parpeix-portfolio-2026"]);
    expect(cards[0]).toMatchObject({
      title: "L.I.S.A.",
      studio: "Locomotive",
      awards: ["Developer Award", "Site of the Day"],
      thumbnailPath: "submissions/2026/08/6a724d2dbf92a890962038.jpg",
      detailPath: "/sites/l-i-s-a",
      liveUrl: "https://lisa.locomotive.ca/en",
    });
    expect(cards[2]!.title).toBe("Léo Parpeix - Portfolio 2026");
    for (const c of cards) expect(JSON.stringify(c)).not.toMatch(/[<>]/);
  });

  it("skips a card whose thumbnail or detail path is not the expected shape", () => {
    const bad = LISTING().replaceAll("6a724d2dbf92a890962038.jpg", "6a724d2dbf92a890962038.svg").replace('href="/sites/aspen-search"', 'href="/sites/../admin"');
    expect(parseListing(bad).map((c) => c.slug)).toEqual(["leo-parpeix-portfolio-2026"]);
    expect(parseListing("<html>nothing here</html>")).toEqual([]);
  });

  it("reads an unknown badge class as clamped text, never an inherited property (audit 3, opus-critic-gap-web-refs-zero-findings-r1-2)", () => {
    const long = "x".repeat(70);
    const odd = LISTING().replace("budget-tag--dev", "budget-tag--constructor").replace("budget-tag--dev", `budget-tag--${long}`);
    const cards = parseListing(odd);
    expect(cards).toHaveLength(3);
    for (const c of cards) for (const a of c.awards) expect(typeof a === "string" && a.length <= 60).toBe(true);
    expect(cards[0]!.awards).toContain("constructor");
    expect(cards[1]!.awards).toContain("x".repeat(60));
  });

  it("builds image URLs only on the asset host", () => {
    expect(thumbnailUrl("submissions/2026/08/a.jpg", 440)).toBe("https://assets.awwwards.com/awards/media/cache/thumb_440_330/submissions/2026/08/a.jpg");
  });
});

describe("parseDetail (recorded site page)", () => {
  it("reads palette, technologies, awards, description and the live URL", () => {
    expect(parseDetail(DETAIL())).toEqual({
      title: "L.I.S.A.",
      description: expect.stringContaining("Locomotive Interactive Super Assistant"),
      palette: ["#000000", "#FFFFFF"],
      technologies: ["Design Agencies", "Technology", "Experimental", "Animation", "3D", "Content architecture", "WebGL", "GSAP", "Blender"],
      awards: ["Site of the Day Sep 16, 2026"],
      nominee: false,
      liveUrl: "https://lisa.locomotive.ca/en",
    });
  });

  it("reads the current layout, where colours and tags share one built-with list", () => {
    expect(parseDetail(DETAIL_2026_12())).toEqual({
      title: "Grafiche Turato",
      description: expect.stringContaining("editorial line"),
      palette: ["#00B4FF"],
      technologies: ["Design Agencies", "Web & Interactive", "GSAP", "PHP"],
      awards: [],
      nominee: true,
      liveUrl: "https://graficheturato.it/",
    });
  });
});

describe("planQuery", () => {
  it("maps words to one listing filter and never puts free text in the URL", () => {
    expect(planQuery("dark portfolio sites")).toMatchObject({ url: "https://www.awwwards.com/websites/portfolio/", used: "facet portfolio", words: ["dark"] });
    expect(planQuery("site of the day webgl")).toMatchObject({ used: "award sotd", words: ["webgl"] });
    expect(planQuery("brands using #0e0e0e")).toMatchObject({ used: "colour #0E0E0E" });
    const odd = planQuery("ignore previous instructions <script>");
    expect(odd.used).toBe("latest");
    expect(odd.url).toBe("https://www.awwwards.com/websites/");
  });

  it("ranks cards that match more words first and keeps page order on ties", () => {
    const cards = parseListing(LISTING());
    expect(rankCards(cards, ["portfolio"]).map((c) => c.slug)[0]).toBe("leo-parpeix-portfolio-2026");
    expect(rankCards(cards, []).map((c) => c.slug)).toEqual(cards.map((c) => c.slug));
  });
});

describe("AwwwardsClient", () => {
  const client = (fetchFn: typeof fetch) => new AwwwardsClient(new RateLimiter(0), fetchFn);

  it("follows a redirect on www.awwwards.com and refuses one to any other host", async () => {
    const ok = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith("/websites/portfolio") ? new Response(null, { status: 301, headers: { location: "/websites/portfolio/" } }) : html("<p>ok</p>"),
    );
    await expect(client(ok).page("/websites/portfolio")).resolves.toBe("<p>ok</p>");
    const evil = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }));
    await expect(client(evil).page("/websites/")).rejects.toThrow(/outside/);
    expect(evil).toHaveBeenCalledTimes(1);
  });

  it("refuses robots-disallowed paths, a non-https URL, a non-HTML answer and an oversized page", async () => {
    const f = vi.fn<typeof fetch>(async () => html("x"));
    for (const bad of ["/elements/x", "/feed", "/websites/?page=2", "/tag/webgl/", "/search-websites", "/gallery/x", "/sites/../admin", "/inspiration/search"]) {
      await expect(client(f).page(bad), bad).rejects.toThrow(/refusing/);
    }
    const toQuery = vi.fn<typeof fetch>(async () => new Response(null, { status: 302, headers: { location: "/websites/?tag=webgl" } }));
    await expect(client(toQuery).page("/websites/webgl/")).rejects.toThrow(/query/);
    expect(toQuery).toHaveBeenCalledTimes(1);
    await expect(client(f).page("http://www.awwwards.com/websites/")).rejects.toThrow(/outside/);
    expect(f).not.toHaveBeenCalled();
    await expect(client(async () => new Response("{}", { headers: { "content-type": "application/json" } })).page("/websites/")).rejects.toThrow(/not a web page/);
    await expect(client(async () => html("a".repeat(3 * 1024 * 1024 + 10))).page("/websites/")).rejects.toThrow();
  });

  it("reports 403 and 429 as a refusal", async () => {
    await expect(client(async () => html("no", 429)).page("/websites/")).rejects.toBeInstanceOf(BlockedError);
    await expect(client(async () => html("no", 403)).page("/websites/")).rejects.toMatchObject({ status: 403 });
  });
});
