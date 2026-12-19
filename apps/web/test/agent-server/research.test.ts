// @vitest-environment node
import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { getStore, workspaceMediaPath } from "@stash/data";
import type { StashItem, StoreScope } from "@stash/schema";
import { solidPng } from "@/agent-server/providers/mock";
import { fixtureScope } from "../fixture-store";
import { tempStore } from "../agent/server/helpers";

const dir = tempStore("research");
const scope: StoreScope = fixtureScope();

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  searchInspo: vi.fn(),
  searchWebReferences: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({
  lookup: mocks.lookup,
}));

vi.mock("@/maker/web-refs/inspo", async (orig) => {
  const actual = await orig<typeof import("@/maker/web-refs/inspo")>();
  return {
    ...actual,
    searchInspo: mocks.searchInspo,
  };
});

vi.mock("@/maker/web-refs/service", () => ({
  searchWebReferences: mocks.searchWebReferences,
}));

const { assertSafePublicUrl, researchWeb, saveWebAsset } = await import("@/agent-server/research");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mocks.lookup.mockReset();
  mocks.searchInspo.mockReset();
  mocks.searchWebReferences.mockReset();
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Move 6: research.ts contract, ranking & transactional cleanup", () => {
  it("supports URL-only inspection without query and mode='fetch'", async () => {
    mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const html = `<html><head><title>Minimal Studio</title><meta property="og:description" content="Swiss grid references" /><meta property="og:image" content="https://example.com/hero.jpg" /></head><body><img src="/shot1.png" alt="Shot One" /></body></html>`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })),
    );

    const out = await researchWeb(scope, { url: "https://example.com/work", mode: "fetch" });
    expect(out.warnings).toEqual([]);
    expect(out.results[0]).toMatchObject({
      title: "Minimal Studio",
      url: "https://example.com/work",
      source: "url",
      imageUrl: "https://example.com/hero.jpg",
    });
    expect(out.results.some((r) => r.url === "https://example.com/shot1.png")).toBe(true);
    expect(mocks.searchInspo).not.toHaveBeenCalled();

    // fetch mode without URL warns cleanly and skips search adapters
    const missingUrl = await researchWeb(scope, { query: "swiss grid", mode: "fetch" });
    expect(missingUrl.results).toEqual([]);
    expect(missingUrl.warnings[0]).toMatch(/fetch mode requires/i);
  });

  it("ranks external web results ahead of local inspo so inspo never fills the entire limit", async () => {
    mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mocks.searchInspo.mockReturnValue({
      hits: Array.from({ length: 8 }, (_, i) => ({
        title: `Local Inspo ${i}`,
        pageUrl: `https://inspo.example/${i}`,
        liveUrl: `https://inspo.example/${i}`,
        kind: "site",
        tags: ["minimal"],
      })),
    });
    mocks.searchWebReferences.mockResolvedValue({ results: [] });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          Heading: "Brutalist Web Design",
          AbstractText: "Overview of brutalist websites",
          AbstractURL: "https://web.example/brutalism",
          Image: "https://web.example/thumb.png",
          RelatedTopics: [
            { Text: "Grid Systems - Classic typography", FirstURL: "https://web.example/grids" },
            { Text: "Poster Layouts - Bold contrast", FirstURL: "https://web.example/posters" },
          ],
        }),
      ),
    );

    const searchOut = await researchWeb(scope, { query: "brutalist layout", mode: "search", limit: 4 });
    expect(searchOut.results).toHaveLength(4);
    // General web hit MUST appear first and not be crowded out by local inspo
    expect(searchOut.results[0]?.source).toBe("web");
    const webCount = searchOut.results.filter((r) => r.source === "web").length;
    const inspoCount = searchOut.results.filter((r) => r.source === "inspo").length;
    expect(webCount).toBeGreaterThanOrEqual(2);
    expect(inspoCount).toBeLessThan(4);

    // mode="images" prioritizes items that have imageUrl first
    const imagesOut = await researchWeb(scope, { query: "brutalist layout", mode: "images", limit: 4 });
    expect(imagesOut.results[0]?.imageUrl).toBe("https://web.example/thumb.png");
  });

  it("keeps item and media intact and reports boardWarning if board save fails after item creation", async () => {
    mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const store = getStore(scope);
    const board = store.createBoard({ title: "Moodboard" });
    const png = solidPng(24, 24, [120, 40, 200]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "image/png" } })),
    );

    vi.spyOn(store, "addSaves").mockImplementationOnce(() => {
      throw new Error("simulated board constraint failure");
    });

    const out = await saveWebAsset(scope, {
      url: "https://cdn.example/poster.png",
      title: "Poster Asset",
      boardId: board.id,
    });

    expect(out.boardId).toBeUndefined();
    expect(out.boardWarning).toMatch(/simulated board constraint failure/);

    const savedItem = out.item as StashItem;
    expect(store.getItem(savedItem.id)).not.toBeNull();
    expect(savedItem.kind).toBe("image");
    if (savedItem.kind === "image" && savedItem.payload.media.root === "store") {
      // Media file MUST still exist on disk — never a dangling item pointing to deleted media!
      expect(existsSync(workspaceMediaPath(scope, savedItem.payload.media.path))).toBe(true);
    }
  });
});

describe("SSRF URL guard: IPv6 hex/transition forms & DNS rebinding", () => {
  it.each([
    ["IPv4-mapped loopback (normalized to ::ffff:7f00:1)", "https://[::ffff:127.0.0.1]/"],
    ["IPv4-mapped metadata (normalized to ::ffff:a9fe:a9fe)", "https://[::ffff:169.254.169.254]/"],
    ["IPv4-mapped RFC1918 10.0.0.1", "https://[::ffff:10.0.0.1]/"],
    ["IPv4-mapped hex 0.0.0.1", "https://[::ffff:0:1]/"],
    ["NAT64 well-known 64:ff9b::/96", "https://[64:ff9b::127.0.0.1]/"],
    ["NAT64 local-use 64:ff9b:1::/48", "https://[64:ff9b:1::127.0.0.1]/"],
    ["6to4 2002::/16", "https://[2002:7f00:0001::]/"],
    ["Teredo 2001:0::/32", "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/"],
    ["Teredo shortened 2001::", "https://[2001::1]/"],
    ["IPv4-compatible ::127.0.0.1", "https://[::127.0.0.1]/"],
  ])("rejects %s (%s)", async (_label, url) => {
    await expect(assertSafePublicUrl(url)).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/private/i),
    });
  });

  it("rejects hostnames whose DNS records resolve to IPv4-mapped or transition private IPv6", async () => {
    for (const address of ["::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::"]) {
      mocks.lookup.mockResolvedValueOnce([{ address, family: 6 }]);
      await expect(assertSafePublicUrl("https://rebind.example/secret")).rejects.toMatchObject({
        status: 403,
        message: expect.stringMatching(/private address/i),
      });
    }
  });

  it("allows public IPv6 literals", async () => {
    const cf = await assertSafePublicUrl("https://[2606:4700:4700::1111]/");
    expect(cf.hostname).toBe("[2606:4700:4700::1111]");
    const google = await assertSafePublicUrl("https://[2001:4860:4860::8888]/");
    expect(google.hostname).toBe("[2001:4860:4860::8888]");
  });

  it("blocks redirects targeting IPv4-mapped private IPv6 addresses", async () => {
    mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const fetchMock = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://[::ffff:127.0.0.1]/secret" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const out = await researchWeb(scope, { url: "https://example.com/start", mode: "fetch" });
    expect(out.results).toEqual([]);
    expect(out.warnings[0]).toMatch(/private IP addresses are blocked/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("pins validated DNS addresses in https.request lookup to prevent DNS rebinding and destroys agent", async () => {
    // First DNS call returns public IP; a second (rebound) call would return loopback
    mocks.lookup
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);

    let capturedLookupResult: unknown = null;
    let destroySpy: ReturnType<typeof vi.spyOn> | null = null;

    vi.spyOn(https, "request").mockImplementation(((options: https.RequestOptions, cb?: (res: IncomingMessage) => void) => {
      expect(typeof options.lookup).toBe("function");
      expect(options.servername).toBe("rebind.example");
      expect(options.rejectUnauthorized).toBe(true);
      expect(options.agent).toBeInstanceOf(https.Agent);
      destroySpy = vi.spyOn(options.agent as https.Agent, "destroy");

      // Invoke the pinned lookup hook — must return the pre-validated IP without re-querying DNS
      options.lookup!("rebind.example", { all: true }, (err, addrs) => {
        expect(err).toBeNull();
        capturedLookupResult = addrs;
      });

      const req = Object.assign(new EventEmitter(), {
        destroy: vi.fn(),
        end: () => {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
            socket: { remoteAddress: "93.184.216.34" },
            destroy: vi.fn(),
          }) as unknown as IncomingMessage;
          cb?.(res);
          res.emit("data", Buffer.from("<html><head><title>Pinned Safe</title></head></html>"));
          res.emit("end");
        },
      });
      return req as unknown as ClientRequest;
    }) as typeof https.request);

    const out = await researchWeb(scope, { url: "https://rebind.example/page", mode: "fetch" });
    expect(out.warnings).toEqual([]);
    expect(out.results[0]?.title).toBe("Pinned Safe");
    expect(capturedLookupResult).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("refuses pinned https response if connected socket remoteAddress is private", async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);

    vi.spyOn(https, "request").mockImplementation(((_options: https.RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = Object.assign(new EventEmitter(), {
        destroy: vi.fn(),
        end: () => {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 200,
            headers: { "content-type": "text/html" },
            socket: { remoteAddress: "::ffff:127.0.0.1" },
            destroy: vi.fn(),
          }) as unknown as IncomingMessage;
          cb?.(res);
        },
      });
      return req as unknown as ClientRequest;
    }) as typeof https.request);

    const out = await researchWeb(scope, { url: "https://rebind.example/page", mode: "fetch" });
    expect(out.results).toEqual([]);
    expect(out.warnings[0]).toMatch(/private address/i);
  });
});
