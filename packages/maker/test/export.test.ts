import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExportBusyError,
  ExportLimitError,
  ExportUnavailableError,
  chromiumCandidates,
  chromiumEnv,
  guardRoute,
  type GuardRoute,
  isAllowedExportUrl,
  renderPage,
  resolveChromium,
  type BrowserLike,
  type Launch,
  type RouteLike,
} from "../src/export";

function fakeLaunch(opts: { requests?: string[]; hangMs?: number; bytes?: number } = {}) {
  const seen = { aborted: [] as string[], continued: [] as string[], closed: 0, shots: 0 };
  const launch: Launch = async () => {
    const browser: BrowserLike = {
      async newPage() {
        let handler: ((r: RouteLike) => Promise<void> | void) | undefined;
        return {
          async route(_p, h) {
            handler = h;
          },
          async goto(url) {
            for (const u of [url, ...(opts.requests ?? [])]) {
              await handler!({
                request: () => ({ url: () => u }),
                abort: async () => void seen.aborted.push(u),
                continue: async () => void seen.continued.push(u),
              });
            }
            if (opts.hangMs) await new Promise((r) => setTimeout(r, opts.hangMs));
          },
          async evaluate<T>(fn: (arg: T) => void, arg: T) {
            return fn(arg);
          },
          async screenshot() {
            seen.shots++;
            return Buffer.alloc(opts.bytes ?? 8, seen.shots);
          },
          async pdf() {
            return Buffer.from("%PDF");
          },
        };
      },
      async close() {
        seen.closed++;
      },
    };
    return browser;
  };
  return { launch, seen };
}

describe("export guard", () => {
  it("allows loopback, data and blob only", () => {
    for (const u of ["http://127.0.0.1:5330/x", "http://localhost:3/x", "http://[::1]/", "data:image/png;base64,AA", "about:blank"]) {
      expect(isAllowedExportUrl(u)).toBe(true);
    }
    for (const u of ["https://example.com/a.png", "http://10.0.0.1/", "file:///etc/passwd", "ws://127.0.0.1/", "nonsense"]) {
      expect(isAllowedExportUrl(u)).toBe(false);
    }
    // audit 2026-12-09: with the page's origin, another loopback port is refused.
    expect(isAllowedExportUrl("http://127.0.0.1:5330/media/a.png", "http://127.0.0.1:5330")).toBe(true);
    expect(isAllowedExportUrl("http://127.0.0.1:11455/v1", "http://127.0.0.1:5330")).toBe(false);
  });
});

describe("resolveChromium", () => {
  it("prefers an existing STASH_CHROMIUM_PATH and returns null when nothing exists", () => {
    expect(resolveChromium({ STASH_CHROMIUM_PATH: "/x/chrome" }, (p) => p === "/x/chrome")).toBe("/x/chrome");
    expect(resolveChromium({}, () => false)).toBeNull();
    expect(chromiumCandidates({}, "/h")[0]).toContain("chromium_headless_shell-1255");
  });
});

describe("renderPage", () => {
  const base = { url: "http://127.0.0.1:5330/export/frame/c/f", width: 100, height: 100, format: "png" as const };

  afterEach(() => vi.unstubAllGlobals());

  it.each(["image", "font", "video", "ready"])("checks required frame assets before capture (%s)", async state => {
    const { launch } = fakeLaunch();
    const fonts = Object.assign([{ status: state === "font" ? "error" : "loaded" }], { ready: Promise.resolve() });
    vi.stubGlobal("document", {
      fonts,
      images: [{ complete: true, naturalWidth: state === "image" ? 0 : 100 }],
      querySelectorAll: () => [{ readyState: state === "video" ? 0 : 2, videoWidth: 100, error: null }],
    });
    const result = renderPage({ ...base, requireLoadedAssets: true }, { launch, executablePath: "/fake" });
    if (state === "ready") await expect(result).resolves.toMatchObject({ contentType: "image/png" });
    else await expect(result).rejects.toThrow(/asset/);
  });

  it("settleVideo takes one throwaway capture first, so a decoded video frame is on screen; without it there is one", async () => {
    for (const [settleVideo, shots] of [[true, 2], [undefined, 1]] as const) {
      const { launch, seen } = fakeLaunch();
      const out = await renderPage({ ...base, settleVideo }, { launch, executablePath: "/fake" });
      expect(seen.shots).toBe(shots);
      expect(out.bytes[0]).toBe(shots); // the kept picture is the last capture, not the throwaway one
    }
  });

  it("renders, blocks remote requests and closes the browser", async () => {
    const { launch, seen } = fakeLaunch({ requests: ["https://fonts.example.com/a.woff2", "http://127.0.0.1:5330/media/a.png"] });
    const out = await renderPage(base, { launch, executablePath: "/fake" });
    expect(out.contentType).toBe("image/png");
    expect(out.blocked).toEqual(["https://fonts.example.com/a.woff2"]);
    expect(seen.aborted).toEqual(["https://fonts.example.com/a.woff2"]);
    expect(seen.closed).toBe(1);
    expect((await renderPage({ ...base, format: "pdf" }, { launch, executablePath: "/fake" })).contentType).toBe("application/pdf");
  });

  it("refuses remote urls, big edges, a missing browser, overruns and oversize output", async () => {
    const { launch, seen } = fakeLaunch();
    const fake = { launch, executablePath: "/fake" };
    await expect(renderPage({ ...base, url: "https://example.com" }, fake)).rejects.toBeInstanceOf(ExportLimitError);
    await expect(renderPage({ ...base, url: "data:text/html,hi" }, fake)).rejects.toBeInstanceOf(ExportLimitError);
    await expect(renderPage({ ...base, width: 9000 }, fake)).rejects.toBeInstanceOf(ExportLimitError);
    await expect(renderPage(base, { launch, executablePath: null })).rejects.toBeInstanceOf(ExportUnavailableError);
    const limits = { timeoutMs: 20, loadTimeoutMs: 20, maxEdgePx: 8192, maxBytes: 4, concurrency: 1 };
    const slow = fakeLaunch({ hangMs: 200 });
    await expect(renderPage(base, { launch: slow.launch, executablePath: "/fake", limits })).rejects.toThrow(/longer than/);
    // audit 2026-12-09: the timed-out render keeps its slot until its browser has really closed.
    await expect(renderPage(base, { ...fake, limits: { ...limits, timeoutMs: 1000 } })).rejects.toBeInstanceOf(ExportBusyError);
    await new Promise((r) => setTimeout(r, 300));
    await expect(renderPage(base, { ...fake, limits: { ...limits, timeoutMs: 1000 } })).rejects.toThrow(/bytes/);
    await expect(renderPage({ ...base, scale: Number.NaN }, fake)).rejects.toBeInstanceOf(ExportLimitError);
    expect(seen.closed).toBeGreaterThan(0);
  });

  it("an abort during the page load closes the browser and fails at once (3z W5)", async () => {
    const slow = fakeLaunch({ hangMs: 2_000 });
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 30);
    await expect(renderPage(base, { launch: slow.launch, executablePath: "/fake", signal: ac.signal })).rejects.toThrow(/export cancelled/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(slow.seen.closed).toBeGreaterThan(0);
    await expect(renderPage(base, { launch: slow.launch, executablePath: "/fake", signal: ac.signal })).rejects.toThrow(/export cancelled/);
    await new Promise((r) => setTimeout(r, 2_100));
  });

  it("refuses an export over the concurrency cap", async () => {
    const slow = fakeLaunch({ hangMs: 50 });
    const limits = { timeoutMs: 1000, loadTimeoutMs: 1000, maxEdgePx: 8192, maxBytes: 1e6, concurrency: 2 };
    const deps = { launch: slow.launch, executablePath: "/fake", limits };
    const a = renderPage(base, deps);
    const b = renderPage(base, deps);
    await expect(renderPage(base, deps)).rejects.toBeInstanceOf(ExportBusyError);
    await Promise.all([a, b]);
  });
});

describe("guardRoute (audit 2026-12-09 #19, #24)", () => {
  const origin = "http://127.0.0.1:5330";
  function route(url: string, hops: Record<string, { status: number; location?: string }>) {
    const log = { fetched: [] as string[], fulfilled: 0, aborted: 0, continued: 0 };
    const r: GuardRoute = {
      request: () => ({ url: () => url }),
      abort: async () => void log.aborted++,
      continue: async () => void log.continued++,
      fetch: async ({ url: u }) => {
        log.fetched.push(u!);
        const h = hops[u!] ?? { status: 200 };
        return { status: () => h.status, headers: (): Record<string, string> => (h.location ? { location: h.location } : {}) };
      },
      fulfill: async () => void log.fulfilled++,
    };
    return { r, log };
  }

  it("fetches an allowed url without redirects and fulfils it", async () => {
    const { r, log } = route(`${origin}/a`, {});
    const blocked: string[] = [];
    expect(await guardRoute(r, origin, blocked)).toBe(true);
    expect(log).toMatchObject({ fulfilled: 1, aborted: 0 });
    expect(blocked).toEqual([]);
  });

  it("follows a same-origin redirect and blocks one that leaves the origin or loops", async () => {
    const ok = route(`${origin}/a`, { [`${origin}/a`]: { status: 308, location: "/b" } });
    expect(await guardRoute(ok.r, origin, [])).toBe(true);
    expect(ok.log.fetched).toEqual([`${origin}/a`, `${origin}/b`]);

    const out = route(`${origin}/a`, { [`${origin}/a`]: { status: 302, location: "http://127.0.0.1:11455/v1" } });
    const blocked: string[] = [];
    expect(await guardRoute(out.r, origin, blocked)).toBe(false);
    expect(out.log).toMatchObject({ aborted: 1, fulfilled: 0 });
    expect(blocked).toEqual(["http://127.0.0.1:11455/v1"]);
    expect(out.log.fetched).toEqual([`${origin}/a`]);

    const remote = route(`${origin}/a`, { [`${origin}/a`]: { status: 301, location: "https://example.com/x" } });
    expect(await guardRoute(remote.r, origin, [])).toBe(false);

    const loop = route(`${origin}/a`, { [`${origin}/a`]: { status: 302, location: "/a" } });
    expect(await guardRoute(loop.r, origin, [])).toBe(false);
  });

  it("aborts a first url that is not allowed, and continues when the route cannot fetch", async () => {
    const bad = route("https://example.com/x.png", {});
    expect(await guardRoute(bad.r, origin, [])).toBe(false);
    expect(bad.log.fetched).toEqual([]);
    let continued = 0;
    const plain: GuardRoute = { request: () => ({ url: () => `${origin}/a` }), abort: async () => {}, continue: async () => void continued++ };
    expect(await guardRoute(plain, origin, [])).toBe(true);
    expect(continued).toBe(1);
  });

  it("gives Chromium a small set of variables: no tokens", () => {
    const got = chromiumEnv({ PATH: "/bin", HOME: "/h", SOME_TOKEN: "secret", STASH_X: "1" });
    expect(got).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});
