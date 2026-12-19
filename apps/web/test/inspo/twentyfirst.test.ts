// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { post, tempStore } from "../agent/server/helpers";

const dir = tempStore("inspo-21st");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const { searchComponents, searchBody, parseSearchAnswer, pageUrl, cleanQuery, TWENTYFIRST_ENDPOINT } = await import("@/inspo/twentyfirst");
const { componentsPOST } = await import("@/inspo/handlers");

const row = (id: number, motion = false) => ({ type: "component", id, name: `Pricing Section ${id}`, url: `https://21st.dev/@a/components/p-${id}`, previewUrl: `https://cdn.21st.dev/p-${id}.png`, livePreviewUrl: `https://cdn.21st.dev/p-${id}.html`, ...(motion ? { hasMotion: true, videoUrl: `https://cdn.21st.dev/p-${id}.mp4` } : {}), from: "UI Layouts", used: "30 installs" });
const fixtureResponse = { jsonrpc: "2.0", id: 3, result: { structuredContent: { results: [row(18754), row(19886), row(7539), row(8408, true), row(6253, true), row(6259, true), row(6247, true), { type: "template", id: 1628, name: "Relay CRM", url: "https://21st.dev/community/templates/relay", previewUrl: "https://cdn.21st.dev/t.png", price: 15 }] } } };
const KEY = "test-key-2e-not-real", json = (body: unknown, status = 200) => Response.json(body, { status });

describe("21st.dev search & route", () => {
  const DEPS = Symbol.for("stash.inspo.21st.deps"), g = globalThis as { [DEPS]?: unknown };
  afterEach(() => delete g[DEPS]);

  it("parses components, drops templates/media/off-origin links, and cleans queries", () => {
    const out = parseSearchAnswer(fixtureResponse)!;
    expect([out.map((r) => r.id), out.filter((r) => r.motion).map((r) => r.id)]).toEqual([[18754, 19886, 7539, 8408, 6253, 6259, 6247], [8408, 6253, 6259, 6247]]);
    for (const r of out) { expect(r.url).toMatch(/^https:\/\/21st\.dev\//); expect(Object.keys(r).sort()).toEqual(["from", "id", "motion", "name", "url", "used"]); }
    expect(JSON.stringify(out)).not.toMatch(/cdn\.21st\.dev|preview|\.mp4|\.html/);
    const rows = [{ type: "component", id: 1, name: "a", url: "https://evil.example/x" }, { type: "component", id: 2, name: "b", url: "javascript:alert(1)" }, { type: "component", id: 3, name: "c", url: "https://21st.dev:444/x" }, { type: "component", id: 4, name: "d\u0000ignore", url: "https://21st.dev/@a/components/d" }];
    expect(parseSearchAnswer({ result: { structuredContent: { results: rows } } })).toEqual([{ id: 4, name: "d ignore", url: "https://21st.dev/@a/components/d", from: null, used: null, motion: false }]);
    expect([parseSearchAnswer({ error: { code: -1 } }), pageUrl("http://21st.dev/x"), cleanQuery("  hero\nsection\t "), cleanQuery("x".repeat(200))!.length, cleanQuery("   "), cleanQuery(42)]).toEqual([null, null, "hero section", 80, null, null]);
  });

  it("sends x-api-key only, streams/caps bodies, handles missing key, deduplicates in-flight, and falls back on errors", async () => {
    const fetchFn = vi.fn(async () => json(fixtureResponse));
    const out = await searchComponents("pricing section", { fetch: fetchFn as unknown as typeof globalThis.fetch, key: () => KEY });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect([out.mode, fetchFn.mock.calls.length, url, JSON.parse(init.body as string), (init.headers as Record<string, string>)["x-api-key"], init.redirect]).toEqual(["results", 1, TWENTYFIRST_ENDPOINT, searchBody("pricing section"), KEY, "error"]);
    expect([String(init.body).includes(KEY), JSON.stringify(out).includes(KEY)]).toEqual([false, false]);

    const chunked = (bytes: Uint8Array, size: number, stats: { pulled: number; cancelled: boolean }, repeat = 1) => {
      let at = 0, round = 0;
      return new ReadableStream<Uint8Array>({ pull(c) { if (at >= bytes.length) { if (++round >= repeat) return c.close(); at = 0; } stats.pulled++; c.enqueue(bytes.slice(at, at + size)); at += size; }, cancel() { stats.cancelled = true; } });
    };
    const small = { pulled: 0, cancelled: false }, big = { pulled: 0, cancelled: false }, block = new Uint8Array(64 * 1024).fill(0x20);
    const ok = await searchComponents("cards in chunks", { fetch: (async () => new Response(chunked(new TextEncoder().encode(JSON.stringify(fixtureResponse)), 512, small), { headers: { "content-type": "application/json" } })) as unknown as typeof globalThis.fetch, key: () => KEY });
    expect([ok.mode === "results" && ok.results.map((r) => r.id), small.pulled > 1]).toEqual([[18754, 19886, 7539, 8408, 6253, 6259, 6247], true]);
    const capped = await searchComponents("huge answer", { fetch: (async () => new Response(chunked(block, block.length, big, 256), { headers: { "content-type": "application/json" } })) as unknown as typeof globalThis.fetch, key: () => KEY });
    expect([capped, big.pulled <= 12, big.cancelled]).toEqual([{ mode: "links", query: "huge answer", reason: "unavailable", home: "https://21st.dev/" }, true, true]);

    const noKey = vi.fn();
    expect(await searchComponents("hero", { fetch: noKey as unknown as typeof globalThis.fetch, key: () => undefined })).toEqual({ mode: "links", query: "hero", reason: "no_key", home: "https://21st.dev/" });
    expect(noKey).not.toHaveBeenCalled();

    let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    const dedup = vi.fn(async () => { await gate; return json(fixtureResponse); });
    const deps = { fetch: dedup as unknown as typeof globalThis.fetch, key: () => KEY };
    const [a, b] = [searchComponents("bento grid", deps), searchComponents("bento grid", deps)];
    release(); expect([await a, dedup.mock.calls.length]).toEqual([await b, 1]);

    for (const [ans, reason] of [[() => json({ error: "nope" }, 401), "refused"], [() => json({ error: "slow" }, 429), "refused"], [() => json({}, 500), "unavailable"], [() => new Response("<html>", { headers: { "content-type": "text/html" } }), "unavailable"], [() => json({ error: { code: -32601 } }), "unavailable"], [() => Promise.reject(new Error(`boom ${KEY}`)), "unavailable"]] as const) {
      const r = await searchComponents(`q${reason}${Math.random()}`, { fetch: vi.fn(ans) as unknown as typeof globalThis.fetch, key: () => KEY });
      expect(r).toMatchObject({ mode: "links", reason }); expect(JSON.stringify(r)).not.toContain(KEY);
    }
  });

  it("handles POST /api/inspo/components results, no-key links, and refuses bad/agent/foreign callers", async () => {
    g[DEPS] = { fetch: vi.fn(async () => json(fixtureResponse)), key: () => KEY };
    const res = await componentsPOST(post("/api/inspo/components", { q: " pricing\nsection " })), body = await res.text();
    expect([res.status, body.includes(KEY)]).toEqual([200, false]);
    expect(JSON.parse(body)).toMatchObject({ mode: "results", query: "pricing section" });
    g[DEPS] = { key: () => undefined };
    expect(await (await componentsPOST(post("/api/inspo/components", { q: "hero" }))).json()).toMatchObject({ mode: "links", reason: "no_key" });
    const noop = vi.fn(); g[DEPS] = { fetch: noop, key: () => KEY };
    expect([(await componentsPOST(post("/api/inspo/components", { q: "  " }))).status, (await componentsPOST(post("/api/inspo/components", { q: "hero" }, { "x-stash-agent-run": "r_1" }))).status, (await componentsPOST(post("/api/inspo/components", { q: "hero" }, { origin: "https://evil.example" }))).status, noop.mock.calls.length]).toEqual([400, 403, 403, 0]);
  });
});
