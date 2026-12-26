import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExportBusyError, ExportLimitError, ExportUnavailableError, chromiumCandidates, chromiumEnv, guardRoute, type GuardRoute, isAllowedExportUrl, renderPage, resolveChromium, type BrowserLike, type Launch, type RouteLike } from "../src/export";

function fakeLaunch(opts: { requests?: string[]; hangMs?: number; bytes?: number } = {}) {
  const seen = { aborted: [] as string[], continued: [] as string[], closed: 0, shots: 0 };
  const launch: Launch = async () => ({
    async newPage() {
      let handler: ((r: RouteLike) => Promise<void> | void) | undefined;
      return {
        async route(_p, h) { handler = h; },
        async goto(url) {
          for (const u of [url, ...(opts.requests ?? [])]) await handler!({ request: () => ({ url: () => u }), abort: async () => void seen.aborted.push(u), continue: async () => void seen.continued.push(u) });
          if (opts.hangMs) await new Promise((r) => setTimeout(r, opts.hangMs));
        },
        async evaluate<T>(fn: (arg: T) => void, arg: T) { return fn(arg); },
        async screenshot() { seen.shots++; return Buffer.alloc(opts.bytes ?? 8, seen.shots); },
        async pdf() { return Buffer.from("%PDF"); },
      };
    },
    async close() { seen.closed++; },
  } as BrowserLike);
  return { launch, seen };
}

describe("export guard & resolveChromium", () => {
  it("allows loopback, data and blob only, and checks origin", () => {
    for (const u of ["http://127.0.0.1:5330/x", "http://localhost:3/x", "http://[::1]/", "data:image/png;base64,AA", "about:blank"]) expect(isAllowedExportUrl(u)).toBe(true);
    for (const u of ["https://example.com/a.png", "http://10.0.0.1/", "file:///etc/passwd", "ws://127.0.0.1/", "nonsense"]) expect(isAllowedExportUrl(u)).toBe(false);
    expect(isAllowedExportUrl("http://127.0.0.1:5330/media/a.png", "http://127.0.0.1:5330")).toBe(true);
    expect(isAllowedExportUrl("http://127.0.0.1:11455/v1", "http://127.0.0.1:5330")).toBe(false);
  });
  it("prefers existing STASH_CHROMIUM_PATH, returns null when missing, filters env", () => {
    expect(resolveChromium({ STASH_CHROMIUM_PATH: "/x/chrome" }, (p) => p === "/x/chrome")).toBe("/x/chrome");
    expect(resolveChromium({}, () => false)).toBeNull();
    expect(chromiumCandidates({}, "/h")[0]).toContain("chromium_headless_shell-1255");
    // Playwright's cache folder on macOS and on Linux, the revision that the installed Playwright downloads, and a folder someone set.
    const linux = "chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell";
    expect(chromiumCandidates({}, "/h")).toEqual(expect.arrayContaining(["/h/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell", `/h/.cache/ms-playwright/${linux}`]));
    expect(chromiumCandidates({}, "/h")).toContain(`/h/.cache/ms-playwright/${linux.replace("linux64", "linux-arm64")}`);
    expect(chromiumCandidates({ XDG_CACHE_HOME: "/c" }, "/h")).toContain(`/c/ms-playwright/${linux}`);
    expect(chromiumCandidates({ PLAYWRIGHT_BROWSERS_PATH: "/p" }, "/h").every((p) => p.startsWith("/p/chromium_headless_shell-1255/"))).toBe(true);
    const playwright = dirname(createRequire(import.meta.url).resolve("playwright-core/package.json"));
    const { browsers } = JSON.parse(readFileSync(join(playwright, "browsers.json"), "utf8")) as { browsers: { name: string; revision: string }[] };
    expect(browsers.find((b) => b.name === "chromium-headless-shell")?.revision).toBe("1255");
    expect(chromiumEnv({ PATH: "/bin", HOME: "/h", SOME_TOKEN: "secret", STASH_X: "1" })).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});

describe("renderPage", () => {
  const base = { url: "http://127.0.0.1:5330/export/frame/c/f", width: 100, height: 100, format: "png" as const };
  afterEach(() => vi.unstubAllGlobals());

  it.each(["image", "font", "video", "ready"])("checks required frame assets before capture (%s)", async (state) => {
    const { launch } = fakeLaunch();
    vi.stubGlobal("document", {
      fonts: Object.assign([{ status: state === "font" ? "error" : "loaded" }], { ready: Promise.resolve() }),
      images: [{ complete: true, naturalWidth: state === "image" ? 0 : 100 }],
      querySelectorAll: () => [{ readyState: state === "video" ? 0 : 2, videoWidth: 100, error: null }],
    });
    const res = renderPage({ ...base, requireLoadedAssets: true }, { launch, executablePath: "/fake" });
    if (state === "ready") await expect(res).resolves.toMatchObject({ contentType: "image/png" });
    else await expect(res).rejects.toThrow(/asset/);
  });

  it("handles settleVideo, blocks remote requests, renders pdf, closes browser", async () => {
    for (const [settleVideo, shots] of [[true, 2], [undefined, 1]] as const) {
      const { launch, seen } = fakeLaunch();
      const out = await renderPage({ ...base, settleVideo }, { launch, executablePath: "/fake" });
      expect([seen.shots, out.bytes[0]]).toEqual([shots, shots]);
    }
    const { launch, seen } = fakeLaunch({ requests: ["https://fonts.example.com/a.woff2", "http://127.0.0.1:5330/media/a.png"] });
    const out = await renderPage(base, { launch, executablePath: "/fake" });
    expect(out).toMatchObject({ contentType: "image/png", blocked: ["https://fonts.example.com/a.woff2"] });
    expect([seen.aborted, seen.closed]).toEqual([["https://fonts.example.com/a.woff2"], 1]);
    expect((await renderPage({ ...base, format: "pdf" }, { launch, executablePath: "/fake" })).contentType).toBe("application/pdf");
  });

  it("refuses remote urls, big edges, missing browser, overruns, oversize output and concurrency", async () => {
    const { launch, seen } = fakeLaunch(), fake = { launch, executablePath: "/fake" };
    for (const patch of [{ url: "https://example.com" }, { url: "data:text/html,hi" }, { width: 9000 }, { scale: Number.NaN }]) {
      await expect(renderPage({ ...base, ...patch }, fake)).rejects.toBeInstanceOf(ExportLimitError);
    }
    await expect(renderPage(base, { launch, executablePath: null })).rejects.toBeInstanceOf(ExportUnavailableError);
    const limits = { timeoutMs: 20, loadTimeoutMs: 20, maxEdgePx: 8192, maxBytes: 4, concurrency: 1 };
    const slow = fakeLaunch({ hangMs: 200 });
    await expect(renderPage(base, { launch: slow.launch, executablePath: "/fake", limits })).rejects.toThrow(/longer than/);
    await expect(renderPage(base, { ...fake, limits: { ...limits, timeoutMs: 1000 } })).rejects.toBeInstanceOf(ExportBusyError);
    await new Promise((r) => setTimeout(r, 300));
    await expect(renderPage(base, { ...fake, limits: { ...limits, timeoutMs: 1000 } })).rejects.toThrow(/bytes/);
    expect(seen.closed).toBeGreaterThan(0);

    const s2 = fakeLaunch({ hangMs: 50 });
    const deps = { launch: s2.launch, executablePath: "/fake", limits: { timeoutMs: 1000, loadTimeoutMs: 1000, maxEdgePx: 8192, maxBytes: 1e6, concurrency: 2 } };
    const [a, b] = [renderPage(base, deps), renderPage(base, deps)];
    await expect(renderPage(base, deps)).rejects.toBeInstanceOf(ExportBusyError);
    await Promise.all([a, b]);
  });

  it("an abort during page load closes browser and fails immediately", async () => {
    const slow = fakeLaunch({ hangMs: 2_000 }), ac = new AbortController(), t0 = Date.now();
    setTimeout(() => ac.abort(), 30);
    await expect(renderPage(base, { launch: slow.launch, executablePath: "/fake", signal: ac.signal })).rejects.toThrow(/export cancelled/);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(slow.seen.closed).toBeGreaterThan(0);
    await expect(renderPage(base, { launch: slow.launch, executablePath: "/fake", signal: ac.signal })).rejects.toThrow(/export cancelled/);
    await new Promise((r) => setTimeout(r, 2_100));
  });
});

describe("guardRoute", () => {
  const origin = "http://127.0.0.1:5330";
  const mk = (url: string, hops: Record<string, { status: number; location?: string }> = {}) => {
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
  };

  it("fetches allowed urls, follows same-origin redirects, blocks cross-origin/loops, falls back to continue", async () => {
    const a = mk(`${origin}/a`), blocked: string[] = [];
    expect(await guardRoute(a.r, origin, blocked)).toBe(true);
    expect([a.log.fulfilled, a.log.aborted, blocked]).toEqual([1, 0, []]);

    const ok = mk(`${origin}/a`, { [`${origin}/a`]: { status: 308, location: "/b" } });
    expect(await guardRoute(ok.r, origin, [])).toBe(true);
    expect(ok.log.fetched).toEqual([`${origin}/a`, `${origin}/b`]);

    const out = mk(`${origin}/a`, { [`${origin}/a`]: { status: 302, location: "http://127.0.0.1:11455/v1" } });
    expect(await guardRoute(out.r, origin, blocked)).toBe(false);
    expect([out.log.aborted, out.log.fulfilled, out.log.fetched, blocked]).toEqual([1, 0, [`${origin}/a`], ["http://127.0.0.1:11455/v1"]]);

    expect(await guardRoute(mk(`${origin}/a`, { [`${origin}/a`]: { status: 301, location: "https://example.com/x" } }).r, origin, [])).toBe(false);
    expect(await guardRoute(mk(`${origin}/a`, { [`${origin}/a`]: { status: 302, location: "/a" } }).r, origin, [])).toBe(false);
    const bad = mk("https://example.com/x.png");
    expect(await guardRoute(bad.r, origin, [])).toBe(false);
    expect(bad.log.fetched).toEqual([]);
    let continued = 0;
    expect(await guardRoute({ request: () => ({ url: () => `${origin}/a` }), abort: async () => {}, continue: async () => void continued++ }, origin, [])).toBe(true);
    expect(continued).toBe(1);
  });
});
